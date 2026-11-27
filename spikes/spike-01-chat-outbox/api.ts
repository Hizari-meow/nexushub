import http from "node:http";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { Redis } from "ioredis";

const PG_URL = process.env.PG_URL ?? "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const PORT = Number(process.env.API_PORT ?? 13001);

export type PublishMode = "relay_only" | "api_fast_path";

interface SendBody {
  workspaceId: string;
  channelId: string;
  clientMessageId: string;
  senderId: string;
  content: string;
  mode?: PublishMode;
  sentAtMs?: number;
}

const pool = new Pool({ connectionString: PG_URL, max: 30 });
const redisPub = new Redis(REDIS_URL);

let sqlQueryCount = 0;
let pubsubFastPathPublishCount = 0;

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

    if (req.method === "POST" && url.pathname === "/internal/v1/metrics/reset") {
      sqlQueryCount = 0;
      pubsubFastPathPublishCount = 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/internal/v1/metrics") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sqlQueryCount, pubsubFastPathPublishCount }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/internal/v1/chat/messages") {
      const body = (await readJson(req)) as SendBody;
      const mode: PublishMode = body.mode ?? "relay_only";
      const client = await pool.connect();

      let messageId = "";
      let seq = 0;
      let status: "PERSISTED" | "DUPLICATE" = "PERSISTED";
      let payloadForPublish: Record<string, unknown> | null = null;

      try {
        await client.query("BEGIN");
        sqlQueryCount++;

        const existing = await client.query<{ message_id: string; seq: string }>(
          `SELECT message_id, seq FROM message_idempotency_keys
           WHERE workspace_id = $1 AND channel_id = $2 AND client_message_id = $3`,
          [body.workspaceId, body.channelId, body.clientMessageId],
        );
        sqlQueryCount++;

        if (existing.rows.length > 0) {
          messageId = existing.rows[0].message_id;
          seq = Number(existing.rows[0].seq);
          status = "DUPLICATE";
          await client.query("COMMIT");
          sqlQueryCount++;
        } else {
          // Chốt seq cuối transaction ngay trước khi insert message để giữ lock ngắn nhất
          const seqRes = await client.query<{ last_seq: string }>(
            `UPDATE channel_sequences SET last_seq = last_seq + 1
             WHERE channel_id = $1 AND workspace_id = $2
             RETURNING last_seq`,
            [body.channelId, body.workspaceId],
          );
          sqlQueryCount++;
          if (seqRes.rows.length === 0) {
            throw new Error(`Channel not found: ${body.channelId}`);
          }
          seq = Number(seqRes.rows[0].last_seq);
          messageId = randomUUID();

          await client.query(
            `INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [messageId, body.workspaceId, body.channelId, seq, body.clientMessageId, body.senderId, body.content],
          );
          sqlQueryCount++;

          await client.query(
            `INSERT INTO message_idempotency_keys (workspace_id, channel_id, client_message_id, message_id, seq)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (workspace_id, channel_id, client_message_id) DO NOTHING`,
            [body.workspaceId, body.channelId, body.clientMessageId, messageId, seq],
          );
          sqlQueryCount++;

          payloadForPublish = {
            type: "chat.message",
            workspaceId: body.workspaceId,
            channelId: body.channelId,
            messageId,
            seq,
            clientMessageId: body.clientMessageId,
            senderId: body.senderId,
            content: body.content,
            sentAtMs: body.sentAtMs ?? Date.now(),
            dbCommittedAtMs: Date.now(),
          };

          await client.query(
            `INSERT INTO outbox_events (workspace_id, channel_id, seq, payload, status)
             VALUES ($1, $2, $3, $4::jsonb, 'PENDING')`,
            [body.workspaceId, body.channelId, seq, JSON.stringify(payloadForPublish)],
          );
          sqlQueryCount++;

          await client.query("COMMIT");
          sqlQueryCount++;
        }
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }

      if (status === "PERSISTED" && payloadForPublish) {
        if (mode === "api_fast_path") {
          // Mode 2: API phát ngay sau commit + Outbox Relay vẫn giữ làm lưới an toàn
          await redisPub.publish(`ch:${body.channelId}`, JSON.stringify(payloadForPublish));
          pubsubFastPathPublishCount++;
        } else {
          // Mode 1: chỉ đánh thức Outbox Relay (không tự phát payload)
          await redisPub.publish("outbox:wakeup", "1");
        }
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ messageId, seq, status }));
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/channels/") && url.pathname.endsWith("/messages")) {
      const parts = url.pathname.split("/");
      const channelId = parts[2];
      const afterSeq = Number(url.searchParams.get("after_seq") ?? "0");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? "200"), 1000);
      const rows = await pool.query<{
        id: string;
        channel_id: string;
        seq: string;
        client_message_id: string;
        sender_id: string;
        content: string;
      }>(
        `SELECT id, channel_id, seq, client_message_id, sender_id, content
         FROM messages
         WHERE channel_id = $1 AND seq > $2
         ORDER BY seq ASC
         LIMIT $3`,
        [channelId, afterSeq, limit],
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          items: rows.rows.map((r) => ({
            messageId: r.id,
            channelId: r.channel_id,
            seq: Number(r.seq),
            clientMessageId: r.client_message_id,
            senderId: r.sender_id,
            content: r.content,
          })),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/channels/") && url.pathname.endsWith("/last-seq")) {
      const channelId = url.pathname.split("/")[2];
      const r = await pool.query<{ last_seq: string }>(
        `SELECT last_seq FROM channel_sequences WHERE channel_id = $1`,
        [channelId],
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ lastSeq: r.rows[0] ? Number(r.rows[0].last_seq) : 0 }));
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[API] listening on 127.0.0.1:${PORT}`);
});

process.on("SIGTERM", async () => {
  server.close();
  await redisPub.quit();
  await pool.end();
  process.exit(0);
});
