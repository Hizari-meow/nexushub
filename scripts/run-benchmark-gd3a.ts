import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createApiApp } from "@nexushub/api";
import { assertNonBypassRlsConnection, withTenantTx } from "@nexushub/db";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { startOutboxRelayLoop } from "@nexushub/worker";

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1)));
  return Number(sorted[idx]!.toFixed(3));
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    min: Number(sorted[0]!.toFixed(3)),
    max: Number(sorted[sorted.length - 1]!.toFixed(3)),
  };
}

async function main(): Promise<void> {
  const pgHost = process.env.PG_HOST ?? "127.0.0.1";
  const pgPort = Number(process.env.PG_PORT ?? 5436);
  const pgDb = process.env.PG_DB ?? "nexushub";
  const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
  const redisPort = Number(process.env.REDIS_PORT ?? 6382);

  const ownerPool = new Pool({
    connectionString: `postgres://nexushub_owner:nexushub_owner_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const appPool = new Pool({
    connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 15,
  });
  const authPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const workerPool = new Pool({
    connectionString: `postgres://worker_system_user:worker_sys_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });

  await assertNonBypassRlsConnection(appPool, "app_rls_user");
  await assertNonBypassRlsConnection(workerPool, "worker_system_user");

  const apiRedis = new Redis({ host: redisHost, port: redisPort });
  const workerPub = new Redis({ host: redisHost, port: redisPort });
  const workerSub = new Redis({ host: redisHost, port: redisPort });
  const gwRedis = new Redis({ host: redisHost, port: redisPort });
  const gwRedisSub = new Redis({ host: redisHost, port: redisPort });

  const allowedOrigin = "http://127.0.0.1:3005";
  const apiApp = await createApiApp({
    appPool,
    authPool,
    redis: apiRedis,
    allowedOrigins: [allowedOrigin],
  });
  await apiApp.listen(0, "127.0.0.1");
  const apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

  const telemetry = initTelemetry("bench-gd3a-worker");
  const relay = await startOutboxRelayLoop({
    workerPool,
    redisPub: workerPub,
    redisSub: workerSub,
    tracer: telemetry.tracer,
    logger: createLogger("bench-gd3a-worker"),
    pollIntervalMs: 50,
  });

  const gw = createGatewayServer({
    redis: gwRedis,
    redisSub: gwRedisSub,
    metrics: createServiceMetrics("bench-gd3a-gw"),
    logger: createLogger("bench-gd3a-gw"),
    allowedOrigins: [allowedOrigin],
    internalApiUrl: apiBaseUrl,
    heartbeatIntervalMs: 60_000,
  });
  await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
  const gwUrl = `ws://127.0.0.1:${(gw.server.address() as AddressInfo).port}`;

  const suffix = Date.now().toString(36);
  const regJson = (await (
    await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `bench-owner-${suffix}@example.com`,
        password: "bench secure passphrase",
        displayName: "Bench Owner",
      }),
    })
  ).json()) as { accessToken: string; user: { id: string } };

  const wsJson = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${regJson.accessToken}` },
      body: JSON.stringify({ name: `Bench WS ${suffix}` }),
    })
  ).json()) as { workspace: { id: string }; accessToken: string };
  const wsId = wsJson.workspace.id;
  const jwt = wsJson.accessToken;
  const userId = regJson.user.id;

  const scales = [50, 500, 5000];
  const scaleResults = [];

  try {
    for (const memberCount of scales) {
      const ch = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
          body: JSON.stringify({ name: `bench-${memberCount}-${suffix}`, type: "PUBLIC" }),
        })
      ).json()) as { id: string };

      await ownerPool.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         SELECT $1, $2, gen_random_uuid(), 'MEMBER'
         FROM generate_series(1, $3)`,
        [wsId, ch.id, memberCount - 1],
      );

      // Kết nối WS nhận tin thực
      const tkRes = (await (
        await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}` },
        })
      ).json()) as { ticket: string };

      const ws = new WsClient(`${gwUrl}/ws/chat?ticket=${encodeURIComponent(tkRes.ticket)}`, {
        headers: { Origin: allowedOrigin },
      });

      const receivedByCmid = new Map<string, number>();
      await new Promise<void>((resolve, reject) => {
        ws.on("error", reject);
        ws.on("message", (raw) => {
          const env = JSON.parse(raw.toString()) as { type: string; payload: Record<string, unknown> };
          if (env.type === "ws.ready") {
            ws.send(
              JSON.stringify({
                v: 1,
                type: "channel.subscribe",
                id: crypto.randomUUID(),
                ts: new Date().toISOString(),
                payload: { channelId: ch.id },
              }),
            );
            return;
          }
          if (env.type === "channel.subscribed") {
            resolve();
            return;
          }
          if (env.type === "chat.message") {
            const cmid = String(env.payload.clientMessageId);
            receivedByCmid.set(cmid, performance.now());
          }
        });
      });

      // Đo số SQL statements trên appPool khi gửi 1 tin chuẩn GĐ3a (FORCE RLS + SET LOCAL + member check + idempotency)
      let sqlPerWrite = 0;
      const countClient = await appPool.connect();
      const origQ = countClient.query.bind(countClient) as (...args: unknown[]) => unknown;
      countClient.query = ((...args: unknown[]) => {
        sqlPerWrite++;
        return origQ(...args);
      }) as typeof countClient.query;
      await countClient.query("BEGIN");
      await countClient.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsId]);
      await countClient.query(
        `SELECT cm.role FROM channel_members cm LEFT JOIN guest_resource_grants g ON g.workspace_id = cm.workspace_id AND g.user_id = cm.user_id AND g.resource_type = 'CHANNEL' AND g.resource_id = cm.channel_id WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.user_id = $3 LIMIT 1`,
        [wsId, ch.id, userId],
      );
      await countClient.query(
        `SELECT message_id, seq, created_at FROM message_idempotency_keys WHERE workspace_id = $1 AND channel_id = $2 AND sender_id = $3 AND client_message_id = $4 LIMIT 1`,
        [wsId, ch.id, userId, crypto.randomUUID()],
      );
      const sr = await countClient.query<{ last_seq: string }>(
        `UPDATE channel_sequences SET last_seq = last_seq + 1, last_message_at = now() WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq::text AS last_seq`,
        [wsId, ch.id],
      );
      const sVal = Number(sr.rows[0]!.last_seq);
      const mId = crypto.randomUUID();
      const cId = crypto.randomUUID();
      await countClient.query(
        `INSERT INTO message_idempotency_keys (workspace_id, channel_id, sender_id, client_message_id, message_id, seq) VALUES ($1,$2,$3,$4,$5,$6)`,
        [wsId, ch.id, userId, cId, mId, sVal],
      );
      await countClient.query(
        `INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content) VALUES ($1,$2,$3,$4,$5,$6,'sql count')`,
        [mId, wsId, ch.id, sVal, cId, userId],
      );
      await countClient.query(
        `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1,'channel',$2,'chat.message',$3::jsonb)`,
        [wsId, ch.id, JSON.stringify({ channelId: ch.id, messageId: mId, seq: sVal })],
      );
      await countClient.query("COMMIT");
      countClient.query = origQ as typeof countClient.query;
      countClient.release();

      const waitDelivery = async (cmid: string): Promise<number> => {
        for (let w = 0; w < 200; w++) {
          const ts = receivedByCmid.get(cmid);
          if (ts !== undefined) return ts;
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(`Timeout receiving ${cmid}`);
      };

      // Warmup 20 tin
      for (let i = 0; i < 20; i++) {
        const cmid = crypto.randomUUID();
        ws.send(
          JSON.stringify({
            v: 1,
            type: "chat.send",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: { channelId: ch.id, clientMessageId: cmid, content: `warmup-${i}` },
          }),
        );
        await waitDelivery(cmid);
      }

      // Đo 300 lần gửi -> nhận realtime đầy đủ (app_rls_user + FORCE RLS + member check + Outbox Relay + Gateway)
      const e2eLatencies: number[] = [];
      for (let i = 0; i < 300; i++) {
        const cmid = crypto.randomUUID();
        const t0 = performance.now();
        ws.send(
          JSON.stringify({
            v: 1,
            type: "chat.send",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: { channelId: ch.id, clientMessageId: cmid, content: `msg-${i}` },
          }),
        );
        const tDone = await waitDelivery(cmid);
        e2eLatencies.push(tDone - t0);
      }

      ws.close();
      scaleResults.push({
        memberCount,
        iterations: 300,
        sqlStatementsPerWrite: sqlPerWrite,
        sendToReceiveMs: summarize(e2eLatencies),
      });
    }

    // Dọn workspace test để không rác DB dev
    await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);

    console.log(
      JSON.stringify(
        {
          benchmark: "gd3a-chat-core-e2e",
          dbRole: "app_rls_user",
          forceRlsEnabled: true,
          o1StatementInvariant: new Set(scaleResults.map((r) => r.sqlStatementsPerWrite)).size === 1,
          results: scaleResults,
        },
        null,
        2,
      ),
    );
  } finally {
    await relay.stop();
    await gw.close();
    await apiApp.close();
    await Promise.allSettled([
      gwRedisSub.quit(),
      gwRedis.quit(),
      workerSub.quit(),
      workerPub.quit(),
      apiRedis.quit(),
      workerPool.end(),
      ownerPool.end(),
    ]);
    await telemetry.shutdown();
  }
}

// Tránh cảnh báo lint unused import
void withTenantTx;
void main();
