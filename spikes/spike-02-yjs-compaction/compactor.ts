import http from "node:http";
import { Pool } from "pg";
import * as Y from "yjs";

const PG_URL = process.env.PG_URL ?? "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const COMPACT_INTERVAL_MS = Number(process.env.COMPACT_INTERVAL_MS ?? 200);
const METRICS_PORT = Number(process.env.COMPACT_METRICS_PORT ?? 13102);

const pool = new Pool({ connectionString: PG_URL, max: 5 });

let compactionCount = 0;
let totalMergedRows = 0;
let running = true;
let busy = false;

async function compactAll(): Promise<void> {
  if (!running || busy) return;
  busy = true;
  try {
    const docs = await pool.query<{ workspace_id: string; document_id: string }>(
      `SELECT DISTINCT workspace_id, document_id FROM doc_yjs_updates`,
    );

    for (const d of docs.rows) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Khoá advisory theo từng tài liệu: tuần tự hoá giữa writer và compactor (F-05)
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [d.document_id]);

        const rowsRes = await client.query<{ id: string; update_blob: Buffer }>(
          `SELECT id, update_blob FROM doc_yjs_updates
           WHERE workspace_id = $1 AND document_id = $2
           ORDER BY id ASC`,
          [d.workspace_id, d.document_id],
        );

        if (rowsRes.rows.length === 0) {
          await client.query("COMMIT");
          continue;
        }

        const prevSnap = await client.query<{ snapshot_version: number; state_blob: Buffer }>(
          `SELECT snapshot_version, state_blob FROM doc_snapshots
           WHERE workspace_id = $1 AND document_id = $2
           ORDER BY snapshot_version DESC LIMIT 1`,
          [d.workspace_id, d.document_id],
        );

        const toMerge: Uint8Array[] = [];
        if (prevSnap.rows[0]) {
          toMerge.push(new Uint8Array(prevSnap.rows[0].state_blob));
        }
        const mergedIds: number[] = [];
        for (const r of rowsRes.rows) {
          mergedIds.push(Number(r.id));
          toMerge.push(new Uint8Array(r.update_blob));
        }

        const mergedState = Y.mergeUpdates(toMerge);
        const nextVersion = (prevSnap.rows[0]?.snapshot_version ?? 0) + 1;

        await client.query(
          `INSERT INTO doc_snapshots (workspace_id, document_id, snapshot_version, merged_update_count, state_blob)
           VALUES ($1, $2, $3, $4, $5)`,
          [d.workspace_id, d.document_id, nextVersion, mergedIds.length, Buffer.from(mergedState)],
        );

        // TUYỆT ĐỐI chỉ xoá đúng các dòng đã đọc & gộp vào snapshot (F-05), không xoá theo khoảng <=
        await client.query(
          `DELETE FROM doc_yjs_updates
           WHERE workspace_id = $1 AND document_id = $2 AND id = ANY($3::bigint[])`,
          [d.workspace_id, d.document_id, mergedIds],
        );

        await client.query("COMMIT");
        compactionCount++;
        totalMergedRows += mergedIds.length;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }
  } finally {
    busy = false;
  }
}

const timer = setInterval(() => {
  void compactAll();
}, COMPACT_INTERVAL_MS);

const server = http.createServer((req, res) => {
  if (req.url === "/metrics") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ compactionCount, totalMergedRows }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(METRICS_PORT, "127.0.0.1", () => {
  console.log(`[COMPACTOR] started (interval=${COMPACT_INTERVAL_MS}ms)`);
});

process.on("SIGTERM", async () => {
  running = false;
  clearInterval(timer);
  server.close();
  await pool.end();
  process.exit(0);
});
