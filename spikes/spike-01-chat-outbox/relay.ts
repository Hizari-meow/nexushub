import http from "node:http";
import { Pool } from "pg";
import { Redis } from "ioredis";

const PG_URL = process.env.PG_URL ?? "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const RELAY_ID = process.env.RELAY_ID ?? "relay-1";
const METRICS_PORT = Number(process.env.RELAY_METRICS_PORT ?? 0);
const POLL_MS = Number(process.env.RELAY_POLL_MS ?? 10);

const pool = new Pool({ connectionString: PG_URL, max: 10 });
const redisPub = new Redis(REDIS_URL);
const redisSub = new Redis(REDIS_URL);

let publishedCount = 0;
let running = true;
let pumping = false;
let needsAnotherPass = false;

async function pump(): Promise<void> {
  if (!running) return;
  if (pumping) {
    needsAnotherPass = true;
    return;
  }
  pumping = true;

  try {
    do {
      needsAnotherPass = false;
      const client = await pool.connect();
      let rows: Array<{ id: string; channel_id: string; seq: string; payload: Record<string, unknown> }> = [];
      try {
        await client.query("BEGIN");
        const res = await client.query<{
          id: string;
          channel_id: string;
          seq: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT id, channel_id, seq, payload
           FROM outbox_events
           WHERE status = 'PENDING'
           ORDER BY id ASC
           LIMIT 100
           FOR UPDATE SKIP LOCKED`,
        );
        rows = res.rows;
        if (rows.length > 0) {
          const ids = rows.map((r) => Number(r.id));
          await client.query(`UPDATE outbox_events SET status = 'SENT' WHERE id = ANY($1::bigint[])`, [ids]);
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }

      for (const row of rows) {
        const msg = {
          ...row.payload,
          relayedBy: RELAY_ID,
          relayedAtMs: Date.now(),
        };
        await redisPub.publish(`ch:${row.channel_id}`, JSON.stringify(msg));
        publishedCount++;
      }

      if (rows.length === 100) {
        needsAnotherPass = true;
      }
    } while (needsAnotherPass && running);
  } finally {
    pumping = false;
  }
}

await redisSub.subscribe("outbox:wakeup");
redisSub.on("message", () => {
  void pump();
});

const timer = setInterval(() => {
  void pump();
}, POLL_MS);

let metricsServer: http.Server | null = null;
if (METRICS_PORT > 0) {
  metricsServer = http.createServer((req, res) => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ relayId: RELAY_ID, publishedCount }));
      return;
    }
    if (req.method === "POST" && req.url === "/metrics/reset") {
      publishedCount = 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  metricsServer.listen(METRICS_PORT, "127.0.0.1");
}

console.log(`[${RELAY_ID}] started (poll=${POLL_MS}ms)`);

async function shutdown(): Promise<void> {
  running = false;
  clearInterval(timer);
  metricsServer?.close();
  await redisSub.quit();
  await redisPub.quit();
  await pool.end();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
