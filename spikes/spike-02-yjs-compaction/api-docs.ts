import http from "node:http";
import { Pool } from "pg";
import * as Y from "yjs";
import { Redis } from "ioredis";

const PG_URL = process.env.PG_URL ?? "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const PORT = Number(process.env.DOC_API_PORT ?? 13002);

const pool = new Pool({ connectionString: PG_URL, max: 20 });
const redisPub = new Redis(REDIS_URL);

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
    const parts = url.pathname.split("/").filter(Boolean);

    // POST /internal/v1/docs/:id/yjs-updates
    if (req.method === "POST" && parts[0] === "internal" && parts[2] === "docs" && parts[4] === "yjs-updates") {
      const docId = parts[3];
      const body = (await readJson(req)) as { workspaceId: string; userId?: string; updateBase64: string };
      const buf = Buffer.from(body.updateBase64, "base64");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Tuần tự hoá ghi và compaction theo tài liệu bằng advisory lock (F-05)
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [docId]);

        if (body.userId) {
          const acl = await client.query<{ role: string }>(
            `SELECT role FROM doc_acls WHERE workspace_id = $1 AND document_id = $2 AND user_id = $3`,
            [body.workspaceId, docId, body.userId],
          );
          if (acl.rows[0]?.role !== "EDITOR") {
            await client.query("ROLLBACK");
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "FORBIDDEN" }));
            return;
          }
        }

        await client.query(
          `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob) VALUES ($1, $2, $3)`,
          [body.workspaceId, docId, buf],
        );
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // GET /internal/v1/docs/:id/state?workspaceId=...
    if (req.method === "GET" && parts[0] === "internal" && parts[2] === "docs" && parts[4] === "state") {
      const docId = parts[3];
      const workspaceId = url.searchParams.get("workspaceId") ?? "";
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [docId]);
        const snap = await client.query<{ state_blob: Buffer; snapshot_version: number }>(
          `SELECT state_blob, snapshot_version FROM doc_snapshots
           WHERE workspace_id = $1 AND document_id = $2
           ORDER BY snapshot_version DESC LIMIT 1`,
          [workspaceId, docId],
        );
        const updates = await client.query<{ update_blob: Buffer }>(
          `SELECT update_blob FROM doc_yjs_updates
           WHERE workspace_id = $1 AND document_id = $2
           ORDER BY id ASC`,
          [workspaceId, docId],
        );
        await client.query("COMMIT");

        const toMerge: Uint8Array[] = [];
        if (snap.rows[0]) toMerge.push(new Uint8Array(snap.rows[0].state_blob));
        for (const u of updates.rows) toMerge.push(new Uint8Array(u.update_blob));
        const merged = toMerge.length > 0 ? Y.mergeUpdates(toMerge) : Y.encodeStateAsUpdate(new Y.Doc());

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            stateBase64: Buffer.from(merged).toString("base64"),
            snapshotVersion: snap.rows[0]?.snapshot_version ?? 0,
            tailCount: updates.rows.length,
          }),
        );
      } finally {
        client.release();
      }
      return;
    }

    // POST /internal/v1/docs/:id/acl (change role + publish ctrl:revoke)
    if (req.method === "POST" && parts[0] === "internal" && parts[2] === "docs" && parts[4] === "acl") {
      const docId = parts[3];
      const body = (await readJson(req)) as { workspaceId: string; userId: string; role: string };
      await pool.query(
        `INSERT INTO doc_acls (workspace_id, document_id, user_id, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, document_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [body.workspaceId, docId, body.userId, body.role],
      );
      await redisPub.publish(
        "ctrl:revoke",
        JSON.stringify({
          kind: "DOC_ROLE_CHANGED",
          workspaceId: body.workspaceId,
          docId,
          userId: body.userId,
          newRole: body.role,
          revokedAtMs: Date.now(),
        }),
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // GET /internal/v1/acl/check
    if (req.method === "GET" && url.pathname === "/internal/v1/acl/check") {
      const workspaceId = url.searchParams.get("workspaceId") ?? "";
      const docId = url.searchParams.get("docId") ?? "";
      const userId = url.searchParams.get("userId") ?? "";
      const r = await pool.query<{ role: string }>(
        `SELECT role FROM doc_acls WHERE workspace_id = $1 AND document_id = $2 AND user_id = $3`,
        [workspaceId, docId, userId],
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ role: r.rows[0]?.role ?? "NONE" }));
      return;
    }

    res.writeHead(404);
    res.end();
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[DOC-API] listening on 127.0.0.1:${PORT}`);
});

process.on("SIGTERM", async () => {
  server.close();
  await redisPub.quit();
  await pool.end();
  process.exit(0);
});
