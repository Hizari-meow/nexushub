import { Pool, type PoolClient } from "pg";
import type { Redis } from "ioredis";
import * as Y from "yjs";
import type { Logger, ServiceMetrics } from "@nexushub/observability";
import {
  foldVietnameseSearchText,
  mergeUpdatesInChunks,
  OUTBOX_WAKEUP_CHANNEL,
  resolveRequiredDbPassword,
  type SearchResultKind,
} from "@nexushub/shared";
import {
  MEILI_SEARCH_INDEX_UID,
  type MeiliHttpClient,
  type MeiliIndexedDocument,
} from "@nexushub/shared/meili-client";

export function createSearchIndexerPoolFromEnv(): Pool {
  const host = process.env.PG_HOST ?? "127.0.0.1";
  const port = Number(process.env.PG_PORT ?? 5436);
  const db = process.env.PG_DB ?? "nexushub";
  const user = process.env.PG_SEARCH_INDEXER_USER ?? "search_indexer_user";
  const password = resolveRequiredDbPassword(
    "PG_SEARCH_INDEXER_PASS",
    "search_idx_dev_pass",
    "DATABASE_SEARCH_INDEXER_URL",
  );
  const url =
    process.env.DATABASE_SEARCH_INDEXER_URL ??
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
  return new Pool({ connectionString: url, max: 5 });
}

export function toSearchDocKey(entityType: SearchResultKind, entityId: string): string {
  switch (entityType) {
    case "MESSAGE":
      return `msg_${entityId}`;
    case "WIKI_PAGE":
      return `wiki_${entityId}`;
    case "DOC":
      return `doc_${entityId}`;
    case "CHANNEL":
      return `ch_${entityId}`;
    case "MEMBER":
      return `mem_${entityId}`;
  }
}

function extractYjsPlainText(stateBlobs: Uint8Array[]): string {
  if (stateBlobs.length === 0) return "";
  try {
    const merged = mergeUpdatesInChunks(stateBlobs, Y.mergeUpdates);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, merged);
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

async function extractCurrentDocTextTx(
  client: PoolClient,
  workspaceId: string,
  documentId: string,
): Promise<string> {
  const snapRes = await client.query<{ state_blob: Buffer; plain_text_extract: string }>(
    `SELECT state_blob, plain_text_extract
     FROM doc_snapshots
     WHERE workspace_id = $1 AND document_id = $2
     ORDER BY snapshot_version DESC
     LIMIT 1`,
    [workspaceId, documentId],
  );
  const updRes = await client.query<{ update_blob: Buffer }>(
    `SELECT update_blob
     FROM doc_yjs_updates
     WHERE workspace_id = $1 AND document_id = $2
     ORDER BY id ASC`,
    [workspaceId, documentId],
  );

  if (updRes.rows.length === 0 && snapRes.rows[0]) {
    if (snapRes.rows[0].plain_text_extract) {
      return snapRes.rows[0].plain_text_extract;
    }
    if (snapRes.rows[0].state_blob?.length) {
      return extractYjsPlainText([new Uint8Array(snapRes.rows[0].state_blob)]);
    }
    return "";
  }

  const blobs: Uint8Array[] = [];
  if (snapRes.rows[0]?.state_blob?.length) {
    blobs.push(new Uint8Array(snapRes.rows[0].state_blob));
  }
  for (const r of updRes.rows) {
    if (r.update_blob?.length) {
      blobs.push(new Uint8Array(r.update_blob));
    }
  }
  return extractYjsPlainText(blobs);
}

type LoadedEntityOutcome =
  | { status: "ACTIVE"; doc: MeiliIndexedDocument }
  | { status: "EXCLUDED_LIFECYCLE" } // DRAFT hoặc ARCHIVED: rút khỏi index nhưng không đóng đinh tombstone vĩnh viễn
  | { status: "DELETED_TOMBSTONE" }; // Đã xoá mềm (ADR-0012) / thu hồi vĩnh viễn: đóng đinh tombstone

async function loadLiveEntityForSearchTx(
  client: PoolClient,
  workspaceId: string,
  entityType: SearchResultKind,
  entityId: string,
): Promise<LoadedEntityOutcome> {
  if (entityType === "MESSAGE") {
    const res = await client.query<{
      id: string;
      channel_id: string;
      seq: string;
      content: string;
      deleted_at: Date | null;
      edited_at: Date | null;
      created_at: Date;
      channel_name: string | null;
      channel_type: string | null;
      sender_name: string | null;
    }>(
      `SELECT m.id, m.channel_id, m.seq::text AS seq, m.content, m.deleted_at, m.edited_at, m.created_at,
              c.name AS channel_name, c.type AS channel_type, u.display_name AS sender_name
       FROM messages m
       LEFT JOIN channels c ON c.workspace_id = m.workspace_id AND c.id = m.channel_id
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.workspace_id = $1 AND m.id = $2
       LIMIT 1`,
      [workspaceId, entityId],
    );
    const row = res.rows[0];
    if (!row || row.deleted_at !== null || !row.channel_type) {
      return { status: "DELETED_TOMBSTONE" };
    }
    const aclTokens =
      row.channel_type === "PUBLIC"
        ? [`ws:${workspaceId}:public_channels`, `ch:${row.channel_id}`]
        : [`ch:${row.channel_id}`];
    const title =
      row.channel_type === "DM"
        ? `Tin nhắn trực tiếp (${row.sender_name ?? "Thành viên"})`
        : `#${row.channel_name ?? "channel"} — ${row.sender_name ?? "Thành viên"}`;
    const ts = row.edited_at ?? row.created_at;
    return {
      status: "ACTIVE",
      doc: {
        id: toSearchDocKey("MESSAGE", row.id),
        entity_id: row.id,
        workspace_id: workspaceId,
        kind: "MESSAGE",
        acl_tokens: aclTokens,
        title,
        title_folded: foldVietnameseSearchText(title),
        content: row.content,
        content_folded: foldVietnameseSearchText(row.content),
        channel_id: row.channel_id,
        channel_name: row.channel_type === "DM" ? "DM" : (row.channel_name ?? null),
        space_id: null,
        space_name: null,
        seq: Number(row.seq),
        updated_at: ts.toISOString(),
        updated_at_ms: ts.getTime(),
      },
    };
  }

  if (entityType === "CHANNEL") {
    const res = await client.query<{
      id: string;
      type: string;
      name: string;
      created_at: Date;
    }>(
      `SELECT id, type, name, created_at
       FROM channels
       WHERE workspace_id = $1 AND id = $2
       LIMIT 1`,
      [workspaceId, entityId],
    );
    const row = res.rows[0];
    if (!row) {
      return { status: "DELETED_TOMBSTONE" };
    }
    if (row.type === "DM") {
      // Kênh DM không đưa vào danh mục tìm tên kênh chung để tránh lộ cặp hội thoại
      return { status: "EXCLUDED_LIFECYCLE" };
    }
    const aclTokens =
      row.type === "PUBLIC"
        ? [`ws:${workspaceId}:public_channels`, `ch:${row.id}`]
        : [`ch:${row.id}`];
    const title = `#${row.name}`;
    const desc =
      row.type === "PUBLIC" ? `Kênh công khai #${row.name}` : `Kênh riêng tư #${row.name}`;
    return {
      status: "ACTIVE",
      doc: {
        id: toSearchDocKey("CHANNEL", row.id),
        entity_id: row.id,
        workspace_id: workspaceId,
        kind: "CHANNEL",
        acl_tokens: aclTokens,
        title,
        title_folded: foldVietnameseSearchText(title),
        content: desc,
        content_folded: foldVietnameseSearchText(desc),
        channel_id: row.id,
        channel_name: row.name,
        space_id: null,
        space_name: null,
        seq: null,
        updated_at: row.created_at.toISOString(),
        updated_at_ms: row.created_at.getTime(),
      },
    };
  }

  if (entityType === "DOC") {
    const res = await client.query<{
      id: string;
      title: string;
      type: string;
      owner_id: string;
      acl_mode: string;
      deleted_at: Date | null;
      updated_at: Date;
    }>(
      `SELECT id, title, type, owner_id, acl_mode, deleted_at, updated_at
       FROM documents
       WHERE workspace_id = $1 AND id = $2
       LIMIT 1`,
      [workspaceId, entityId],
    );
    const row = res.rows[0];
    if (!row || row.deleted_at !== null) {
      return { status: "DELETED_TOMBSTONE" };
    }
    if (row.type !== "STANDALONE") {
      return { status: "EXCLUDED_LIFECYCLE" };
    }
    const plainText = await extractCurrentDocTextTx(client, workspaceId, row.id);
    const aclTokens =
      row.acl_mode === "WORKSPACE"
        ? [`ws:${workspaceId}:workspace_docs`, `doc:${row.id}`, `user:${row.owner_id}`]
        : [`doc:${row.id}`, `user:${row.owner_id}`];
    return {
      status: "ACTIVE",
      doc: {
        id: toSearchDocKey("DOC", row.id),
        entity_id: row.id,
        workspace_id: workspaceId,
        kind: "DOC",
        acl_tokens: aclTokens,
        title: row.title,
        title_folded: foldVietnameseSearchText(row.title),
        content: plainText,
        content_folded: foldVietnameseSearchText(plainText),
        channel_id: null,
        channel_name: null,
        space_id: null,
        space_name: null,
        seq: null,
        updated_at: row.updated_at.toISOString(),
        updated_at_ms: row.updated_at.getTime(),
      },
    };
  }

  if (entityType === "WIKI_PAGE") {
    const res = await client.query<{
      id: string;
      title: string;
      owner_id: string;
      doc_acl_mode: string;
      deleted_at: Date | null;
      space_id: string;
      status: string;
      updated_at: Date;
      space_name: string;
      space_acl_mode: string;
    }>(
      `SELECT d.id, d.title, d.owner_id, d.acl_mode AS doc_acl_mode, d.deleted_at,
              wp.space_id, wp.status, GREATEST(d.updated_at, wp.updated_at) AS updated_at,
              ws.name AS space_name, ws.acl_mode AS space_acl_mode
       FROM wiki_pages wp
       JOIN documents d ON d.workspace_id = wp.workspace_id AND d.id = wp.document_id
       JOIN wiki_spaces ws ON ws.workspace_id = wp.workspace_id AND ws.id = wp.space_id
       WHERE wp.workspace_id = $1 AND wp.document_id = $2
       LIMIT 1`,
      [workspaceId, entityId],
    );
    const row = res.rows[0];
    if (!row || row.deleted_at !== null) {
      return { status: "DELETED_TOMBSTONE" };
    }
    // Theo điều kiện #4 & ADR-0012: Trang DRAFT và ARCHIVED bị loại hoàn toàn khỏi chỉ mục Meilisearch!
    if (row.status !== "PUBLISHED") {
      return { status: "EXCLUDED_LIFECYCLE" };
    }
    const plainText = await extractCurrentDocTextTx(client, workspaceId, row.id);
    let aclTokens: string[];
    if (row.doc_acl_mode === "RESTRICTED") {
      aclTokens = [`doc:${row.id}`, `user:${row.owner_id}`];
    } else if (row.space_acl_mode === "RESTRICTED") {
      aclTokens = [`sp:${row.space_id}`, `doc:${row.id}`, `user:${row.owner_id}`];
    } else {
      aclTokens = [
        `ws:${workspaceId}:workspace_spaces`,
        `sp:${row.space_id}`,
        `doc:${row.id}`,
        `user:${row.owner_id}`,
      ];
    }
    return {
      status: "ACTIVE",
      doc: {
        id: toSearchDocKey("WIKI_PAGE", row.id),
        entity_id: row.id,
        workspace_id: workspaceId,
        kind: "WIKI_PAGE",
        acl_tokens: aclTokens,
        title: row.title,
        title_folded: foldVietnameseSearchText(row.title),
        content: plainText,
        content_folded: foldVietnameseSearchText(plainText),
        channel_id: null,
        channel_name: null,
        space_id: row.space_id,
        space_name: row.space_name,
        seq: null,
        updated_at: row.updated_at.toISOString(),
        updated_at_ms: row.updated_at.getTime(),
      },
    };
  }

  // MEMBER
  const memRes = await client.query<{
    id: string;
    user_id: string;
    role: string;
    status: string;
    joined_at: Date;
    display_name: string;
    email: string;
    user_status: string;
  }>(
    `SELECT m.id, m.user_id, m.role, m.status, m.joined_at,
            u.display_name, u.email, u.status AS user_status
     FROM workspace_memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND m.id = $2
     LIMIT 1`,
    [workspaceId, entityId],
  );
  const m = memRes.rows[0];
  if (!m || m.status !== "ACTIVE" || m.user_status !== "ACTIVE") {
    return { status: "DELETED_TOMBSTONE" };
  }
  const content = `${m.display_name} (${m.email}) — ${m.role}`;
  return {
    status: "ACTIVE",
    doc: {
      id: toSearchDocKey("MEMBER", m.id),
      entity_id: m.user_id,
      workspace_id: workspaceId,
      kind: "MEMBER",
      acl_tokens: [`ws:${workspaceId}:members_directory`],
      title: m.display_name,
      title_folded: foldVietnameseSearchText(m.display_name),
      content,
      content_folded: foldVietnameseSearchText(content),
      channel_id: null,
      channel_name: null,
      space_id: null,
      space_name: null,
      seq: null,
      updated_at: m.joined_at.toISOString(),
      updated_at_ms: m.joined_at.getTime(),
    },
  };
}

export type VersionedApplyResult =
  | "indexed"
  | "deleted_tombstone"
  | "removed_lifecycle"
  | "skipped_tombstone"
  | "skipped_stale_version";

/**
 * Áp dụng một sự kiện đồng bộ chỉ mục có phiên bản:
 * - Bất biến 1 ("Xoá luôn thắng"): Một khi `is_deleted = TRUE` (hoặc `op === 'DELETE'`), tài liệu bị xoá khỏi Meilisearch
 *   và đóng đinh tombstone — mọi sự kiện `UPSERT` đến trễ (dù mang bất kỳ version nào) đều bị chặn, KHÔNG BAO GIỜ hồi sinh dữ liệu đã xoá.
 * - Bất biến 2 ("Chống lùi phiên bản"): Sự kiện `UPSERT` có `entityVersion <= last_version` bị bỏ qua.
 * - Bất biến 3 ("Đọc trạng thái hiện tại từ PostgreSQL"): Không tin dữ liệu cũ trong sự kiện; đọc trực tiếp từ PostgreSQL dưới `search_indexer_user`.
 */
export interface MeiliBatchCollector {
  upserts: Map<string, MeiliIndexedDocument>;
  deletes: Set<string>;
}

export async function applyVersionedSearchEvent(params: {
  searchIndexerPool: Pool;
  existingTxClient?: PoolClient;
  meiliClient: MeiliHttpClient;
  batchCollector?: MeiliBatchCollector;
  workspaceId: string;
  entityType: SearchResultKind;
  entityId: string;
  op: "UPSERT" | "DELETE";
  entityVersion: number;
  indexUid?: string;
  waitForMeiliTask?: boolean;
}): Promise<VersionedApplyResult> {
  const docKey = toSearchDocKey(params.entityType, params.entityId);
  const indexUid = params.indexUid ?? MEILI_SEARCH_INDEX_UID;
  const waitTask = params.waitForMeiliTask ?? true;

  const ownsClient = !params.existingTxClient;
  const client = params.existingTxClient ?? (await params.searchIndexerPool.connect());
  const finishOk = async () => {
    if (ownsClient) {
      await client.query("COMMIT");
    } else {
      await client.query("RELEASE SAVEPOINT sp_search_evt");
    }
  };
  try {
    if (ownsClient) {
      await client.query("BEGIN");
    } else {
      await client.query("SAVEPOINT sp_search_evt");
    }
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [params.workspaceId]);

    const stateRes = await client.query<{ last_version: string; is_deleted: boolean }>(
      `SELECT last_version::text AS last_version, is_deleted
       FROM search_index_state
       WHERE workspace_id = $1 AND doc_key = $2
       FOR UPDATE`,
      [params.workspaceId, docKey],
    );
    const prev = stateRes.rows[0];
    const prevVersion = prev ? Number(prev.last_version) : 0;
    const prevDeleted = prev?.is_deleted ?? false;

    // XOÁ LUÔN THẮNG: op = DELETE luôn thắng mọi trạng thái trước đó
    if (params.op === "DELETE") {
      const nextVer = Math.max(prevVersion, params.entityVersion);
      await client.query(
        `INSERT INTO search_index_state (workspace_id, doc_key, entity_type, entity_id, last_version, is_deleted, updated_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, now())
         ON CONFLICT (workspace_id, doc_key)
         DO UPDATE SET last_version = GREATEST(search_index_state.last_version, EXCLUDED.last_version),
                       is_deleted = TRUE,
                       updated_at = now()`,
        [params.workspaceId, docKey, params.entityType, params.entityId, nextVer],
      );
      if (params.batchCollector) {
        params.batchCollector.upserts.delete(docKey);
        params.batchCollector.deletes.add(docKey);
      } else {
        const taskUid = await params.meiliClient.deleteDocument(docKey, indexUid);
        if (waitTask) {
          await params.meiliClient.waitForTask(taskUid);
        }
      }
      await finishOk();
      return "deleted_tombstone";
    }

    // Nếu đã mang dấu tombstone xoá -> cấm tuyệt đối UPSERT hồi sinh!
    if (prevDeleted) {
      await finishOk();
      return "skipped_tombstone";
    }

    // Chặn sự kiện UPSERT đến trễ có phiên bản cũ/trùng
    if (prev && params.entityVersion <= prevVersion) {
      await finishOk();
      return "skipped_stale_version";
    }

    const live = await loadLiveEntityForSearchTx(
      client,
      params.workspaceId,
      params.entityType,
      params.entityId,
    );

    if (live.status === "DELETED_TOMBSTONE") {
      await client.query(
        `INSERT INTO search_index_state (workspace_id, doc_key, entity_type, entity_id, last_version, is_deleted, updated_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, now())
         ON CONFLICT (workspace_id, doc_key)
         DO UPDATE SET last_version = EXCLUDED.last_version,
                       is_deleted = TRUE,
                       updated_at = now()`,
        [params.workspaceId, docKey, params.entityType, params.entityId, params.entityVersion],
      );
      if (params.batchCollector) {
        params.batchCollector.upserts.delete(docKey);
        params.batchCollector.deletes.add(docKey);
      } else {
        const taskUid = await params.meiliClient.deleteDocument(docKey, indexUid);
        if (waitTask) {
          await params.meiliClient.waitForTask(taskUid);
        }
      }
      await finishOk();
      return "deleted_tombstone";
    }

    if (live.status === "EXCLUDED_LIFECYCLE") {
      await client.query(
        `INSERT INTO search_index_state (workspace_id, doc_key, entity_type, entity_id, last_version, is_deleted, updated_at)
         VALUES ($1, $2, $3, $4, $5, FALSE, now())
         ON CONFLICT (workspace_id, doc_key)
         DO UPDATE SET last_version = EXCLUDED.last_version,
                       is_deleted = FALSE,
                       updated_at = now()`,
        [params.workspaceId, docKey, params.entityType, params.entityId, params.entityVersion],
      );
      if (params.batchCollector) {
        params.batchCollector.upserts.delete(docKey);
        params.batchCollector.deletes.add(docKey);
      } else {
        const taskUid = await params.meiliClient.deleteDocument(docKey, indexUid);
        if (waitTask) {
          await params.meiliClient.waitForTask(taskUid);
        }
      }
      await finishOk();
      return "removed_lifecycle";
    }

    await client.query(
      `INSERT INTO search_index_state (workspace_id, doc_key, entity_type, entity_id, last_version, is_deleted, updated_at)
       VALUES ($1, $2, $3, $4, $5, FALSE, now())
       ON CONFLICT (workspace_id, doc_key)
       DO UPDATE SET last_version = EXCLUDED.last_version,
                     is_deleted = FALSE,
                     updated_at = now()`,
      [params.workspaceId, docKey, params.entityType, params.entityId, params.entityVersion],
    );
    if (params.batchCollector) {
      params.batchCollector.deletes.delete(docKey);
      params.batchCollector.upserts.set(docKey, live.doc);
    } else {
      const taskUid = await params.meiliClient.addDocuments([live.doc], indexUid);
      if (waitTask && taskUid !== null) {
        await params.meiliClient.waitForTask(taskUid);
      }
    }
    await finishOk();
    return "indexed";
  } catch (err) {
    if (ownsClient) {
      await client.query("ROLLBACK");
    } else {
      await client.query("ROLLBACK TO SAVEPOINT sp_search_evt");
    }
    throw err;
  } finally {
    if (ownsClient) {
      client.release();
    }
  }
}

interface SearchOutboxRow {
  id: string;
  workspace_id: string;
  entity_type: SearchResultKind;
  entity_id: string;
  op: "UPSERT" | "DELETE";
  entity_version: string;
  retry_count: number;
}

export function resolveSearchIndexerShardConfig(
  env: Record<string, string | undefined> = process.env,
): {
  workerCount: number;
  workerIndex: number;
} {
  const rawCount = Number(env.SEARCH_INDEX_WORKER_COUNT ?? 1);
  const rawIndex = Number(env.SEARCH_INDEX_WORKER_INDEX ?? 0);
  if (!Number.isInteger(rawCount) || rawCount < 1) {
    throw new Error(`Invalid SEARCH_INDEX_WORKER_COUNT: ${env.SEARCH_INDEX_WORKER_COUNT}`);
  }
  if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= rawCount) {
    throw new Error(
      `Invalid SEARCH_INDEX_WORKER_INDEX=${env.SEARCH_INDEX_WORKER_INDEX} for workerCount=${rawCount}`,
    );
  }
  return { workerCount: rawCount, workerIndex: rawIndex };
}

export async function processSearchOutboxBatch(params: {
  searchIndexerPool: Pool;
  meiliClient: MeiliHttpClient;
  batchSize?: number;
  workerCount?: number;
  workerIndex?: number;
  ignoreDebounce?: boolean;
  indexUid?: string;
  waitForMeiliTasks?: boolean;
  useBatchMeili?: boolean;
  onClaimed?: (claimedCount: number) => void;
}): Promise<number> {
  const batchSize = params.batchSize ?? 100;
  const workerCount = params.workerCount ?? 1;
  const workerIndex = params.workerIndex ?? 0;
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new Error(`Invalid workerCount: ${workerCount}`);
  }
  if (!Number.isInteger(workerIndex) || workerIndex < 0 || workerIndex >= workerCount) {
    throw new Error(`Invalid workerIndex=${workerIndex} for workerCount=${workerCount}`);
  }
  const indexUid = params.indexUid ?? MEILI_SEARCH_INDEX_UID;
  const waitTasks = params.waitForMeiliTasks ?? true;
  const useBatch = params.useBatchMeili ?? true;

  const claimClient = await params.searchIndexerPool.connect();
  let rollbackAttempted = false;
  try {
    await claimClient.query("BEGIN");
    const whereAvail = params.ignoreDebounce ? "" : "AND available_at <= now()";
    const res = await claimClient.query<SearchOutboxRow>(
      `SELECT id::text AS id, workspace_id, entity_type, entity_id, op, entity_version::text AS entity_version, retry_count
       FROM search_outbox_events
       WHERE status = 'PENDING' ${whereAvail}
         AND (
           $2::int <= 1
           OR ((hashtext(entity_type || ':' || entity_id::text) & 2147483647) % $2::int) = $3::int
         )
       ORDER BY id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize, workerCount, workerIndex],
    );
    const rows = res.rows;
    params.onClaimed?.(rows.length);
    if (rows.length === 0) {
      await claimClient.query("COMMIT");
      return 0;
    }

    // Gom toàn bộ thao tác Meilisearch của lô vào tối đa 1 batch delete + 1 batch upsert
    // thay vì gọi HTTP + waitForTask từng bản ghi (tăng thông lượng indexer >10× ở kênh nóng).
    const collector: MeiliBatchCollector | undefined = useBatch
      ? { upserts: new Map(), deletes: new Set() }
      : undefined;
    const doneIds: string[] = [];
    for (const row of rows) {
      try {
        await applyVersionedSearchEvent({
          searchIndexerPool: params.searchIndexerPool,
          existingTxClient: claimClient,
          meiliClient: params.meiliClient,
          batchCollector: collector,
          workspaceId: row.workspace_id,
          entityType: row.entity_type,
          entityId: row.entity_id,
          op: row.op,
          entityVersion: Number(row.entity_version),
          indexUid,
          waitForMeiliTask: useBatch ? false : waitTasks,
        });
        doneIds.push(row.id);
      } catch {
        const nextRetry = row.retry_count + 1;
        if (nextRetry >= 10) {
          await claimClient.query(
            `UPDATE search_outbox_events
             SET status = 'DLQ', retry_count = $2, processed_at = now()
             WHERE id = $1::bigint`,
            [row.id, nextRetry],
          );
        } else {
          await claimClient.query(
            `UPDATE search_outbox_events
             SET retry_count = $2, available_at = now() + interval '500 milliseconds'
             WHERE id = $1::bigint`,
            [row.id, nextRetry],
          );
        }
      }
    }

    if (collector && (collector.deletes.size > 0 || collector.upserts.size > 0)) {
      try {
        const meiliTasks: number[] = [];
        if (collector.deletes.size > 0) {
          const delUid = await params.meiliClient.deleteDocumentsBatch(
            Array.from(collector.deletes),
            indexUid,
          );
          if (delUid !== null) meiliTasks.push(delUid);
        }
        if (collector.upserts.size > 0) {
          const addUid = await params.meiliClient.addDocuments(
            Array.from(collector.upserts.values()),
            indexUid,
          );
          if (addUid !== null) meiliTasks.push(addUid);
        }
        if (waitTasks && meiliTasks.length > 0) {
          await Promise.all(meiliTasks.map((uid) => params.meiliClient.waitForTask(uid)));
        }
      } catch {
        // Nếu batch Meilisearch thất bại (hoặc chứa 1 tài liệu lỗi/poison-pill), rollback sạch lô này
        // rồi chạy lại đúng 1 lần theo chế độ từng dòng để cô lập riêng sự kiện lỗi vào retry_count / DLQ!
        await claimClient.query("ROLLBACK");
        rollbackAttempted = true;
        return await processSearchOutboxBatch({
          ...params,
          useBatchMeili: false,
        });
      }
    }

    if (doneIds.length > 0) {
      await claimClient.query(
        `UPDATE search_outbox_events
         SET status = 'DONE', processed_at = now()
         WHERE id = ANY($1::bigint[])`,
        [doneIds],
      );
    }

    await claimClient.query("COMMIT");
    return doneIds.length;
  } catch (err) {
    if (!rollbackAttempted) {
      await claimClient.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  } finally {
    claimClient.release();
  }
}

export interface SearchOutboxBacklogSnapshot {
  pendingCount: number;
  dlqCount: number;
  oldestPendingAgeSec: number;
}

/**
 * Đo độ dài hàng đợi `search_outbox_events` đang chờ lập chỉ mục, số bản ghi DLQ và tuổi bản ghi cũ nhất.
 */
export async function inspectSearchOutboxBacklog(
  searchIndexerPool: Pool,
): Promise<SearchOutboxBacklogSnapshot> {
  const res = await searchIndexerPool.query<{
    pending_count: string;
    dlq_count: string;
    oldest_age_sec: string | null;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'PENDING')::text AS pending_count,
       COUNT(*) FILTER (WHERE status = 'DLQ')::text AS dlq_count,
       COALESCE(
         EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'PENDING'))),
         0
       )::text AS oldest_age_sec
     FROM search_outbox_events`,
  );
  const row = res.rows[0];
  return {
    pendingCount: Number(row?.pending_count ?? 0),
    dlqCount: Number(row?.dlq_count ?? 0),
    oldestPendingAgeSec: Number(Number(row?.oldest_age_sec ?? 0).toFixed(2)),
  };
}

export async function startSearchIndexerLoop(deps: {
  searchIndexerPool: Pool;
  meiliClient: MeiliHttpClient;
  redisSub?: Redis;
  logger: Logger;
  metrics?: ServiceMetrics;
  pollIntervalMs?: number;
  batchSize?: number;
  workerCount?: number;
  workerIndex?: number;
  lagWarnPendingThreshold?: number;
  lagWarnAgeSecThreshold?: number;
  indexUid?: string;
}): Promise<{
  triggerDrain: () => Promise<void>;
  waitForIdle: () => Promise<void>;
  setPaused: (paused: boolean) => void;
  stop: () => Promise<void>;
}> {
  const envPoll = Number(process.env.SEARCH_INDEX_POLL_MS ?? 120);
  const pollMs = deps.pollIntervalMs ?? (Number.isFinite(envPoll) && envPoll > 0 ? envPoll : 120);
  const batchSize = deps.batchSize ?? 100;
  const shard =
    deps.workerCount !== undefined || deps.workerIndex !== undefined
      ? {
          workerCount: deps.workerCount ?? 1,
          workerIndex: deps.workerIndex ?? 0,
        }
      : resolveSearchIndexerShardConfig();
  if (!Number.isInteger(shard.workerCount) || shard.workerCount < 1) {
    throw new Error(`Invalid workerCount: ${shard.workerCount}`);
  }
  if (
    !Number.isInteger(shard.workerIndex) ||
    shard.workerIndex < 0 ||
    shard.workerIndex >= shard.workerCount
  ) {
    throw new Error(
      `Invalid workerIndex=${shard.workerIndex} for workerCount=${shard.workerCount}`,
    );
  }
  const lagWarnPending = deps.lagWarnPendingThreshold ?? 500;
  const lagWarnAgeSec = deps.lagWarnAgeSecThreshold ?? 30;
  const indexUid = deps.indexUid ?? MEILI_SEARCH_INDEX_UID;

  await deps.meiliClient.ensureIndexSettings(indexUid);

  let stopped = false;
  let paused = false;
  let draining = false;
  let dirty = false;
  let activeDrainPromise: Promise<void> | null = null;
  let lastBacklogWarnAt = 0;
  let lastBacklogInspectAt = 0;

  const updateBacklogMetrics = async (): Promise<void> => {
    if (!deps.metrics) return;
    try {
      const snap = await inspectSearchOutboxBacklog(deps.searchIndexerPool);
      lastBacklogInspectAt = Date.now();
      deps.metrics.searchOutboxPendingGauge.set(snap.pendingCount);
      deps.metrics.searchOutboxDlqGauge.set(snap.dlqCount);
      deps.metrics.searchOutboxOldestAgeSec.set(snap.oldestPendingAgeSec);
      if (snap.pendingCount >= lagWarnPending || snap.oldestPendingAgeSec >= lagWarnAgeSec) {
        const now = Date.now();
        if (now - lastBacklogWarnAt >= 15_000) {
          lastBacklogWarnAt = now;
          deps.metrics.searchOutboxLagWarningsTotal.inc();
          deps.logger.warn(
            {
              pendingCount: snap.pendingCount,
              dlqCount: snap.dlqCount,
              oldestPendingAgeSec: snap.oldestPendingAgeSec,
            },
            "Search outbox backlog exceeded warning threshold",
          );
        }
      }
    } catch {
      // Không chặn vòng drain nếu lỗi tạm thời lúc đọc metric backlog
    }
  };

  const drain = async (): Promise<void> => {
    if (stopped || paused) return;
    if (draining) {
      dirty = true;
      if (activeDrainPromise) await activeDrainPromise;
      return;
    }
    draining = true;
    const run = (async () => {
      try {
        do {
          let totalProcessed = 0;
          let batchFailed = false;
          try {
            do {
              dirty = false;
              let claimedCount = 0;
              const count = await processSearchOutboxBatch({
                searchIndexerPool: deps.searchIndexerPool,
                meiliClient: deps.meiliClient,
                batchSize,
                workerCount: shard.workerCount,
                workerIndex: shard.workerIndex,
                indexUid,
                waitForMeiliTasks: true,
                onClaimed: (n) => {
                  claimedCount = n;
                },
              });
              totalProcessed += count;
              if (count > 0) {
                deps.metrics?.searchOutboxIndexedTotal.inc(count);
              }
              if (claimedCount === batchSize) {
                dirty = true;
              }
            } while (dirty && !stopped && !paused);
          } catch (err) {
            batchFailed = true;
            deps.logger.error({ err }, "Search indexer drain error");
          }
          // Cập nhật backlog metrics KỂ CẢ KHI Meilisearch lỗi/ngắt kết nối để cảnh báo tồn đọng hoạt động thật;
          // khi hoàn toàn rảnh rỗi chỉ làm mới tối đa mỗi 5s tránh quét bảng mỗi 120ms.
          if (
            deps.metrics &&
            (totalProcessed > 0 || batchFailed || Date.now() - lastBacklogInspectAt >= 5_000)
          ) {
            await updateBacklogMetrics();
          }
        } while (dirty && !stopped && !paused);
      } finally {
        draining = false;
        activeDrainPromise = null;
      }
    })();
    activeDrainPromise = run;
    await run;
  };

  const onMessage = (channel: string) => {
    if (channel === OUTBOX_WAKEUP_CHANNEL && !stopped && !paused) {
      void drain();
    }
  };

  if (deps.redisSub) {
    deps.redisSub.on("message", onMessage);
    await deps.redisSub.subscribe(OUTBOX_WAKEUP_CHANNEL).catch(() => undefined);
  }

  void drain();

  const timer = setInterval(() => {
    if (!stopped && !paused) {
      void drain();
    }
  }, pollMs);

  return {
    triggerDrain: async () => {
      await drain();
    },
    waitForIdle: async () => {
      if (activeDrainPromise) {
        await activeDrainPromise;
      }
    },
    setPaused: (next: boolean) => {
      paused = next;
      if (!paused && !stopped) {
        void drain();
      }
    },
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (deps.redisSub) {
        deps.redisSub.off("message", onMessage);
      }
      if (activeDrainPromise) {
        await activeDrainPromise.catch(() => undefined);
      }
    },
  };
}

/**
 * Đọc toàn bộ tập tài liệu hợp lệ (active, không xoá, không DRAFT, không ARCHIVED) của một workspace từ PostgreSQL
 * bằng role quyền tối thiểu `search_indexer_user` dưới `SET LOCAL app.workspace_id` với số câu SQL hằng số (không N+1).
 */
export async function collectCanonicalWorkspaceSearchDocs(
  searchIndexerPool: Pool,
  workspaceId: string,
): Promise<MeiliIndexedDocument[]> {
  const client = await searchIndexerPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId]);

    const docs: MeiliIndexedDocument[] = [];

    // 1. Messages (1 câu SQL bulk cho toàn bộ tin nhắn chưa xoá)
    const msgRes = await client.query<{
      id: string;
      channel_id: string;
      seq: string;
      content: string;
      edited_at: Date | null;
      created_at: Date;
      channel_name: string | null;
      channel_type: string | null;
      sender_name: string | null;
    }>(
      `SELECT m.id, m.channel_id, m.seq::text AS seq, m.content, m.edited_at, m.created_at,
              c.name AS channel_name, c.type AS channel_type, u.display_name AS sender_name
       FROM messages m
       JOIN channels c ON c.workspace_id = m.workspace_id AND c.id = m.channel_id
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
       ORDER BY m.created_at ASC`,
      [workspaceId],
    );
    for (const row of msgRes.rows) {
      if (!row.channel_type) continue;
      const aclTokens =
        row.channel_type === "PUBLIC"
          ? [`ws:${workspaceId}:public_channels`, `ch:${row.channel_id}`]
          : [`ch:${row.channel_id}`];
      const title =
        row.channel_type === "DM"
          ? `Tin nhắn trực tiếp (${row.sender_name ?? "Thành viên"})`
          : `#${row.channel_name ?? "channel"} — ${row.sender_name ?? "Thành viên"}`;
      const ts = row.edited_at ?? row.created_at;
      docs.push({
        id: toSearchDocKey("MESSAGE", row.id),
        entity_id: row.id,
        workspace_id: workspaceId,
        kind: "MESSAGE",
        acl_tokens: aclTokens,
        title,
        title_folded: foldVietnameseSearchText(title),
        content: row.content,
        content_folded: foldVietnameseSearchText(row.content),
        channel_id: row.channel_id,
        channel_name: row.channel_type === "DM" ? "DM" : (row.channel_name ?? null),
        space_id: null,
        space_name: null,
        seq: Number(row.seq),
        updated_at: ts.toISOString(),
        updated_at_ms: ts.getTime(),
      });
    }

    // 2. Channels (không gồm DM — 1 câu SQL bulk)
    const chRes = await client.query<{
      id: string;
      type: string;
      name: string;
      created_at: Date;
    }>(
      `SELECT id, type, name, created_at
       FROM channels
       WHERE workspace_id = $1 AND type <> 'DM'
       ORDER BY created_at ASC`,
      [workspaceId],
    );
    for (const row of chRes.rows) {
      const aclTokens =
        row.type === "PUBLIC"
          ? [`ws:${workspaceId}:public_channels`, `ch:${row.id}`]
          : [`ch:${row.id}`];
      const title = `#${row.name}`;
      const desc =
        row.type === "PUBLIC" ? `Kênh công khai #${row.name}` : `Kênh riêng tư #${row.name}`;
      docs.push({
        id: toSearchDocKey("CHANNEL", row.id),
        entity_id: row.id,
        workspace_id: workspaceId,
        kind: "CHANNEL",
        acl_tokens: aclTokens,
        title,
        title_folded: foldVietnameseSearchText(title),
        content: desc,
        content_folded: foldVietnameseSearchText(desc),
        channel_id: row.id,
        channel_name: row.name,
        space_id: null,
        space_name: null,
        seq: null,
        updated_at: row.created_at.toISOString(),
        updated_at_ms: row.created_at.getTime(),
      });
    }

    // 3 & 4. Standalone Docs + Published Wiki Pages (kèm nạp bulk snapshots & yjs updates — không N+1)
    const docRowsRes = await client.query<{
      id: string;
      title: string;
      type: string;
      owner_id: string;
      acl_mode: string;
      updated_at: Date;
      space_id: string | null;
      wiki_status: string | null;
      space_name: string | null;
      space_acl_mode: string | null;
    }>(
      `SELECT d.id, d.title, d.type, d.owner_id, d.acl_mode,
              GREATEST(d.updated_at, COALESCE(wp.updated_at, d.updated_at)) AS updated_at,
              wp.space_id, wp.status AS wiki_status,
              ws.name AS space_name, ws.acl_mode AS space_acl_mode
       FROM documents d
       LEFT JOIN wiki_pages wp ON wp.workspace_id = d.workspace_id AND wp.document_id = d.id
       LEFT JOIN wiki_spaces ws ON ws.workspace_id = wp.workspace_id AND ws.id = wp.space_id
       WHERE d.workspace_id = $1
         AND d.deleted_at IS NULL
         AND (d.type = 'STANDALONE' OR (d.type = 'WIKI_PAGE' AND wp.status = 'PUBLISHED'))
       ORDER BY d.created_at ASC`,
      [workspaceId],
    );

    if (docRowsRes.rows.length > 0) {
      const targetDocIds = docRowsRes.rows.map((r) => r.id);
      const [snapBulk, updBulk] = await Promise.all([
        client.query<{
          document_id: string;
          state_blob: Buffer;
          plain_text_extract: string;
        }>(
          `SELECT DISTINCT ON (document_id) document_id, state_blob, plain_text_extract
           FROM doc_snapshots
           WHERE workspace_id = $1 AND document_id = ANY($2::uuid[])
           ORDER BY document_id, snapshot_version DESC`,
          [workspaceId, targetDocIds],
        ),
        client.query<{ document_id: string; update_blob: Buffer }>(
          `SELECT document_id, update_blob
           FROM doc_yjs_updates
           WHERE workspace_id = $1 AND document_id = ANY($2::uuid[])
           ORDER BY id ASC`,
          [workspaceId, targetDocIds],
        ),
      ]);

      const snapMap = new Map<string, { state_blob: Buffer; plain_text_extract: string }>();
      for (const s of snapBulk.rows) {
        snapMap.set(s.document_id, s);
      }
      const updMap = new Map<string, Uint8Array[]>();
      for (const u of updBulk.rows) {
        if (!u.update_blob?.length) continue;
        let list = updMap.get(u.document_id);
        if (!list) {
          list = [];
          updMap.set(u.document_id, list);
        }
        list.push(new Uint8Array(u.update_blob));
      }

      const resolveText = (docId: string): string => {
        const snap = snapMap.get(docId);
        const upds = updMap.get(docId);
        if (!upds || upds.length === 0) {
          if (!snap) return "";
          if (snap.plain_text_extract) return snap.plain_text_extract;
          if (snap.state_blob?.length)
            return extractYjsPlainText([new Uint8Array(snap.state_blob)]);
          return "";
        }
        const blobs: Uint8Array[] = [];
        if (snap?.state_blob?.length) blobs.push(new Uint8Array(snap.state_blob));
        blobs.push(...upds);
        return extractYjsPlainText(blobs);
      };

      for (const row of docRowsRes.rows) {
        const plainText = resolveText(row.id);
        if (row.type === "STANDALONE") {
          const aclTokens =
            row.acl_mode === "WORKSPACE"
              ? [`ws:${workspaceId}:workspace_docs`, `doc:${row.id}`, `user:${row.owner_id}`]
              : [`doc:${row.id}`, `user:${row.owner_id}`];
          docs.push({
            id: toSearchDocKey("DOC", row.id),
            entity_id: row.id,
            workspace_id: workspaceId,
            kind: "DOC",
            acl_tokens: aclTokens,
            title: row.title,
            title_folded: foldVietnameseSearchText(row.title),
            content: plainText,
            content_folded: foldVietnameseSearchText(plainText),
            channel_id: null,
            channel_name: null,
            space_id: null,
            space_name: null,
            seq: null,
            updated_at: row.updated_at.toISOString(),
            updated_at_ms: row.updated_at.getTime(),
          });
        } else if (row.space_id) {
          let aclTokens: string[];
          if (row.acl_mode === "RESTRICTED") {
            aclTokens = [`doc:${row.id}`, `user:${row.owner_id}`];
          } else if (row.space_acl_mode === "RESTRICTED") {
            aclTokens = [`sp:${row.space_id}`, `doc:${row.id}`, `user:${row.owner_id}`];
          } else {
            aclTokens = [
              `ws:${workspaceId}:workspace_spaces`,
              `sp:${row.space_id}`,
              `doc:${row.id}`,
              `user:${row.owner_id}`,
            ];
          }
          docs.push({
            id: toSearchDocKey("WIKI_PAGE", row.id),
            entity_id: row.id,
            workspace_id: workspaceId,
            kind: "WIKI_PAGE",
            acl_tokens: aclTokens,
            title: row.title,
            title_folded: foldVietnameseSearchText(row.title),
            content: plainText,
            content_folded: foldVietnameseSearchText(plainText),
            channel_id: null,
            channel_name: null,
            space_id: row.space_id,
            space_name: row.space_name,
            seq: null,
            updated_at: row.updated_at.toISOString(),
            updated_at_ms: row.updated_at.getTime(),
          });
        }
      }
    }

    // 5. Active Workspace Members (1 câu SQL bulk)
    const memRes = await client.query<{
      id: string;
      user_id: string;
      role: string;
      joined_at: Date;
      display_name: string;
      email: string;
    }>(
      `SELECT m.id, m.user_id, m.role, m.joined_at, u.display_name, u.email
       FROM workspace_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = $1 AND m.status = 'ACTIVE' AND u.status = 'ACTIVE'
       ORDER BY m.joined_at ASC`,
      [workspaceId],
    );
    for (const m of memRes.rows) {
      const content = `${m.display_name} (${m.email}) — ${m.role}`;
      docs.push({
        id: toSearchDocKey("MEMBER", m.id),
        entity_id: m.user_id,
        workspace_id: workspaceId,
        kind: "MEMBER",
        acl_tokens: [`ws:${workspaceId}:members_directory`],
        title: m.display_name,
        title_folded: foldVietnameseSearchText(m.display_name),
        content,
        content_folded: foldVietnameseSearchText(content),
        channel_id: null,
        channel_name: null,
        space_id: null,
        space_name: null,
        seq: null,
        updated_at: m.joined_at.toISOString(),
        updated_at_ms: m.joined_at.getTime(),
      });
    }

    await client.query("COMMIT");
    return docs;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Lệnh Reindex Idempotent: xây dựng lại chỉ mục Meilisearch từ nguồn sự thật PostgreSQL
 * và dọn sạch mọi bản ghi mồ côi/đã xoá/DRAFT/ARCHIVED còn sót trong Meilisearch.
 */
export async function reindexSearchFromPostgres(params: {
  searchIndexerPool: Pool;
  meiliClient: MeiliHttpClient;
  workspaceId?: string;
  indexUid?: string;
}): Promise<{ indexedCount: number; purgedOrphansCount: number; workspacesCount: number }> {
  const indexUid = params.indexUid ?? MEILI_SEARCH_INDEX_UID;
  await params.meiliClient.ensureIndexSettings(indexUid);

  const wsRes = params.workspaceId
    ? await params.searchIndexerPool.query<{ id: string }>(
        `SELECT id FROM workspaces WHERE id = $1`,
        [params.workspaceId],
      )
    : await params.searchIndexerPool.query<{ id: string }>(
        `SELECT id FROM workspaces ORDER BY id ASC`,
      );

  const expectedDocs: MeiliIndexedDocument[] = [];
  for (const ws of wsRes.rows) {
    const wsDocs = await collectCanonicalWorkspaceSearchDocs(params.searchIndexerPool, ws.id);
    expectedDocs.push(...wsDocs);
  }

  const expectedIdSet = new Set(expectedDocs.map((d) => d.id));
  const existingMeiliDocs = await params.meiliClient.listDocumentIdsAndMeta(indexUid);
  const scopedExisting = params.workspaceId
    ? existingMeiliDocs.filter((d) => d.workspace_id === params.workspaceId)
    : existingMeiliDocs;

  const orphanIds = scopedExisting.filter((d) => !expectedIdSet.has(d.id)).map((d) => d.id);

  if (orphanIds.length > 0) {
    const delTaskUids: number[] = [];
    for (let i = 0; i < orphanIds.length; i += 5000) {
      const taskUid = await params.meiliClient.deleteDocumentsBatch(
        orphanIds.slice(i, i + 5000),
        indexUid,
      );
      if (taskUid !== null) delTaskUids.push(taskUid);
    }
    for (const uid of delTaskUids) {
      await params.meiliClient.waitForTask(uid, 120_000);
    }
  }

  const addTaskUids: number[] = [];
  for (let i = 0; i < expectedDocs.length; i += 5000) {
    const taskUid = await params.meiliClient.addDocuments(
      expectedDocs.slice(i, i + 5000),
      indexUid,
    );
    if (taskUid !== null) addTaskUids.push(taskUid);
  }
  for (const uid of addTaskUids) {
    await params.meiliClient.waitForTask(uid, 180_000);
  }

  return {
    indexedCount: expectedDocs.length,
    purgedOrphansCount: orphanIds.length,
    workspacesCount: wsRes.rows.length,
  };
}

export interface SearchConsistencyReport {
  ok: boolean;
  workspacesChecked: number;
  expectedPgCount: number;
  actualMeiliCount: number;
  missingInMeiliIds: string[];
  unexpectedInMeiliIds: string[];
}

/**
 * Công cụ kiểm tra nhất quán giữa PostgreSQL (nguồn sự thật) và chỉ mục Meilisearch:
 * Phát hiện cả tài liệu active bị thiếu trong Meilisearch lẫn tài liệu đã xoá/DRAFT/ARCHIVED/mồ côi còn sót trong Meilisearch.
 */
export async function checkSearchIndexConsistency(params: {
  searchIndexerPool: Pool;
  meiliClient: MeiliHttpClient;
  workspaceId?: string;
  indexUid?: string;
}): Promise<SearchConsistencyReport> {
  const indexUid = params.indexUid ?? MEILI_SEARCH_INDEX_UID;
  await params.meiliClient.ensureIndexSettings(indexUid);

  const wsRes = params.workspaceId
    ? await params.searchIndexerPool.query<{ id: string }>(
        `SELECT id FROM workspaces WHERE id = $1`,
        [params.workspaceId],
      )
    : await params.searchIndexerPool.query<{ id: string }>(
        `SELECT id FROM workspaces ORDER BY id ASC`,
      );

  const expectedIds = new Set<string>();
  for (const ws of wsRes.rows) {
    const wsDocs = await collectCanonicalWorkspaceSearchDocs(params.searchIndexerPool, ws.id);
    for (const d of wsDocs) {
      expectedIds.add(d.id);
    }
  }

  const existingMeili = await params.meiliClient.listDocumentIdsAndMeta(indexUid);
  const scopedMeili = params.workspaceId
    ? existingMeili.filter((d) => d.workspace_id === params.workspaceId)
    : existingMeili;
  const actualIds = new Set(scopedMeili.map((d) => d.id));

  const missingInMeiliIds: string[] = [];
  for (const id of expectedIds) {
    if (!actualIds.has(id)) {
      missingInMeiliIds.push(id);
    }
  }

  const unexpectedInMeiliIds: string[] = [];
  for (const id of actualIds) {
    if (!expectedIds.has(id)) {
      unexpectedInMeiliIds.push(id);
    }
  }

  return {
    ok: missingInMeiliIds.length === 0 && unexpectedInMeiliIds.length === 0,
    workspacesChecked: wsRes.rows.length,
    expectedPgCount: expectedIds.size,
    actualMeiliCount: actualIds.size,
    missingInMeiliIds,
    unexpectedInMeiliIds,
  };
}
