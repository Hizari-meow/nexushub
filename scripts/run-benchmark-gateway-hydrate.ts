import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createApiApp } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { startOutboxRelayLoop } from "@nexushub/worker";

async function measureForGateways(gatewayCount: number, messageCount: number) {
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

  const apiRedis = new Redis({ host: redisHost, port: redisPort });
  const workerPub = new Redis({ host: redisHost, port: redisPort });
  const workerSub = new Redis({ host: redisHost, port: redisPort });
  const allowedOrigin = "http://127.0.0.1:3005";

  let internalHydrateCalls = 0;
  const apiApp = await createApiApp({
    appPool,
    authPool,
    redis: apiRedis,
    allowedOrigins: [allowedOrigin],
  });
  const expressApp = apiApp.getHttpAdapter().getInstance();
  expressApp.use((req: { url: string }, _res: unknown, next: () => void) => {
    if (req.url.startsWith("/internal/v1/chat/messages")) {
      internalHydrateCalls++;
    }
    next();
  });
  await apiApp.listen(0, "127.0.0.1");
  const apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

  const telemetry = initTelemetry(`bench-hydrate-${gatewayCount}`);
  const relay = await startOutboxRelayLoop({
    workerPool,
    redisPub: workerPub,
    redisSub: workerSub,
    tracer: telemetry.tracer,
    logger: createLogger(`bench-hydrate-worker-${gatewayCount}`),
    pollIntervalMs: 50,
  });

  const gwResources: Array<{
    gw: ReturnType<typeof createGatewayServer>;
    redis: Redis;
    sub: Redis;
    url: string;
  }> = [];

  for (let g = 0; g < gatewayCount; g++) {
    const r = new Redis({ host: redisHost, port: redisPort });
    const sub = new Redis({ host: redisHost, port: redisPort });
    const gw = createGatewayServer({
      redis: r,
      redisSub: sub,
      metrics: createServiceMetrics(`bench-gw-${g}`),
      logger: createLogger(`bench-gw-${g}`),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
    });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const url = `ws://127.0.0.1:${(gw.server.address() as AddressInfo).port}`;
    gwResources.push({ gw, redis: r, sub, url });
  }

  const suffix = `${gatewayCount}-${Date.now().toString(36)}`;
  const reg = (await (
    await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `hyd-${suffix}@example.com`,
        password: "hydrate secure passphrase",
        displayName: "Hydrate Tester",
      }),
    })
  ).json()) as { accessToken: string };
  const ws = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
      body: JSON.stringify({ name: `Hydrate WS ${suffix}` }),
    })
  ).json()) as { workspace: { id: string }; accessToken: string };
  const wsId = ws.workspace.id;
  const jwt = ws.accessToken;

  const chList = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      headers: { Authorization: `Bearer ${jwt}` },
    })
  ).json()) as { joined: Array<{ id: string }> };
  const chId = chList.joined[0]!.id;

  const clientBuckets: Array<{ ws: WsClient; received: Set<number> }> = [];
  for (const res of gwResources) {
    const tk = (await (
      await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}` },
      })
    ).json()) as { ticket: string };
    const client = new WsClient(`${res.url}/ws/chat?ticket=${encodeURIComponent(tk.ticket)}`, {
      headers: { Origin: allowedOrigin },
    });
    const received = new Set<number>();
    await new Promise<void>((resolve, reject) => {
      client.on("error", reject);
      client.on("message", (raw) => {
        const env = JSON.parse(raw.toString()) as {
          type: string;
          payload: Record<string, unknown>;
        };
        if (env.type === "ws.ready") {
          client.send(
            JSON.stringify({
              v: 1,
              type: "channel.subscribe",
              id: crypto.randomUUID(),
              ts: new Date().toISOString(),
              payload: { channelId: chId },
            }),
          );
          return;
        }
        if (env.type === "channel.subscribed") {
          resolve();
          return;
        }
        if (env.type === "chat.message") {
          received.add(Number(env.payload.seq));
        }
      });
    });
    clientBuckets.push({ ws: client, received });
  }

  // Đặt lại bộ đếm ngay trước burst N tin
  internalHydrateCalls = 0;

  await Promise.all(
    Array.from({ length: messageCount }, (_, idx) =>
      fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chId}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
        body: JSON.stringify({
          content: `hydrate-burst-${idx + 1}`,
          clientMessageId: crypto.randomUUID(),
        }),
      }),
    ),
  );

  // Chờ tất cả G gateways nhận đủ N tin
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (clientBuckets.every((b) => b.received.size >= messageCount)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const allReceived = clientBuckets.every((b) => b.received.size === messageCount);

  for (const b of clientBuckets) b.ws.close();
  await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);
  await relay.stop();
  for (const g of gwResources) {
    await g.gw.close();
    await Promise.allSettled([g.sub.quit(), g.redis.quit()]);
  }
  await apiApp.close();
  await Promise.allSettled([
    workerSub.quit(),
    workerPub.quit(),
    apiRedis.quit(),
    appPool.end(),
    authPool.end(),
    workerPool.end(),
    ownerPool.end(),
  ]);
  await telemetry.shutdown();

  return {
    gatewayCount,
    messageCount,
    allReceived,
    internalApiHydrateCalls: internalHydrateCalls,
    callsPerMessage: Number((internalHydrateCalls / messageCount).toFixed(3)),
  };
}

async function main() {
  const res2 = await measureForGateways(2, 50);
  const res4 = await measureForGateways(4, 50);
  console.log(JSON.stringify({ results: [res2, res4] }, null, 2));
}

void main();
