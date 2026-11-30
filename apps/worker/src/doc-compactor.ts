import type { Pool } from "pg";
import * as Y from "yjs";
import { mergeUpdatesInChunks } from "@nexushub/shared";
import type { Logger } from "@nexushub/observability";

function extractPlainText(stateBlob: Uint8Array): string {
  try {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, stateBlob);
    const frag = ydoc.getXmlFragment("default");
    const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText | Y.XmlHook): string => {
      if (node instanceof Y.XmlHook) return "";
      if (node instanceof Y.XmlText) return String(node.toString());
      return node
        .toArray()
        .map((c) => walk(c))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    };
    return walk(frag).slice(0, 8000);
  } catch {
    return "";
  }
}

export interface CompactionResult {
  compacted: boolean;
  snapshotVersion?: number;
  mergedCount: number;
}

/**
 * Gộp an toàn toàn bộ updates đang chờ của 1 tài liệu vào `doc_snapshots`:
 * - Chạy dưới `SET LOCAL app.workspace_id` + `pg_advisory_xact_lock(hashtext('doc:' || docId))`
 * - Tuyệt đối chỉ xoá đúng `id = ANY($mergedIds)`, cấm xoá theo khoảng `id <= max`.
 */
export async function compactDocumentUpdates(
  workerPool: Pool,
  workspaceId: string,
  documentId: string,
): Promise<CompactionResult> {
  const client = await workerPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceId]);
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [documentId]);

    const rowsRes = await client.query<{ id: string; update_blob: Buffer }>(
      `SELECT id::text AS id, update_blob
       FROM doc_yjs_updates
       WHERE workspace_id = $1 AND document_id = $2
       ORDER BY id ASC`,
      [workspaceId, documentId],
    );

    if (rowsRes.rows.length === 0) {
      await client.query("COMMIT");
      return { compacted: false, mergedCount: 0 };
    }

    const prevSnap = await client.query<{ snapshot_version: number; state_blob: Buffer }>(
      `SELECT snapshot_version, state_blob
       FROM doc_snapshots
       WHERE workspace_id = $1 AND document_id = $2
       ORDER BY snapshot_version DESC
       LIMIT 1`,
      [workspaceId, documentId],
    );

    const toMerge: Uint8Array[] = [];
    if (prevSnap.rows[0]?.state_blob && prevSnap.rows[0].state_blob.length > 0) {
      toMerge.push(new Uint8Array(prevSnap.rows[0].state_blob));
    }
    const mergedIds: string[] = [];
    for (const r of rowsRes.rows) {
      mergedIds.push(r.id);
      if (r.update_blob.length > 0) {
        toMerge.push(new Uint8Array(r.update_blob));
      }
    }

    const mergedState = mergeUpdatesInChunks(toMerge, Y.mergeUpdates);
    const nextVersion = Number(prevSnap.rows[0]?.snapshot_version ?? 0) + 1;
    const plainText = extractPlainText(mergedState);

    await client.query(
      `INSERT INTO doc_snapshots (workspace_id, document_id, snapshot_version, merged_update_count, state_blob, plain_text_extract)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [workspaceId, documentId, nextVersion, mergedIds.length, Buffer.from(mergedState), plainText],
    );

    await client.query(
      `UPDATE documents SET snapshot_version = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, documentId, nextVersion],
    );

    await client.query(
      `DELETE FROM doc_yjs_updates
       WHERE workspace_id = $1 AND document_id = $2 AND id = ANY($3::bigint[])`,
      [workspaceId, documentId, mergedIds],
    );

    await client.query("COMMIT");
    return {
      compacted: true,
      snapshotVersion: nextVersion,
      mergedCount: mergedIds.length,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function compactAllPendingDocs(
  workerPool: Pool,
  minUpdates = 20,
): Promise<{ docsCompacted: number; totalUpdatesMerged: number }> {
  const candidates = await workerPool.query<{ workspace_id: string; document_id: string }>(
    `SELECT workspace_id, document_id FROM list_compaction_candidate_docs($1)`,
    [minUpdates],
  );
  let docsCompacted = 0;
  let totalUpdatesMerged = 0;

  for (const row of candidates.rows) {
    const res = await compactDocumentUpdates(workerPool, row.workspace_id, row.document_id);
    if (res.compacted) {
      docsCompacted += 1;
      totalUpdatesMerged += res.mergedCount;
    }
  }
  return { docsCompacted, totalUpdatesMerged };
}

export function startDocCompactionLoop(deps: {
  workerPool: Pool;
  logger: Logger;
  intervalMs?: number;
  minUpdates?: number;
}): { triggerNow: () => Promise<void>; stop: () => void } {
  const intervalMs = deps.intervalMs ?? Number(process.env.DOC_COMPACT_INTERVAL_MS ?? 30_000);
  const minUpdates = deps.minUpdates ?? Number(process.env.DOC_COMPACT_MIN_UPDATES ?? 20);
  let stopped = false;
  let busy = false;

  const runOnce = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const res = await compactAllPendingDocs(deps.workerPool, minUpdates);
      if (res.docsCompacted > 0) {
        deps.logger.info(res, "Compacted Yjs document updates into snapshots");
      }
    } catch (err) {
      deps.logger.error({ err }, "Doc compaction pass failed");
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);

  return {
    triggerNow: runOnce,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
