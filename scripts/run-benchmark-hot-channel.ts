import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createApiApp } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { startOutboxRelayLoop } from "@nexushub/worker";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx]!.toFixed(2));
}

async function main() {
  // Cho phép kịch bản stress test gửi >10 msg/5s mỗi user trong benchmark kênh nóng
  process.env.CHAT_RATE_LIMIT_MAX = process.env.CHAT_RATE_LIMIT_MAX ?? "10000";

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
    max: 30,
  });
  const authPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 10,
  });
  const workerPool = new Pool({
    connectionString: `postgres://worker_system_user:worker_sys_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });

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

  const telemetry = initTelemetry("bench-hot-channel");
  const relay = await startOutboxRelayLoop({
    workerPool,
    redisPub: workerPub,
    redisSub: workerSub,
    tracer: telemetry.tracer,
    logger: createLogger("bench-hot-channel-worker"),
    pollIntervalMs: 40,
  });

  const gateway = createGatewayServer({
    redis: gwRedis,
    redisSub: gwRedisSub,
    metrics: createServiceMetrics("bench-hot-gw"),
    logger: createLogger("bench-hot-gw"),
    allowedOrigins: [allowedOrigin],
    internalApiUrl: apiBaseUrl,
    heartbeatIntervalMs: 60_000,
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  const gwUrl = `ws://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;

  const suffix = Date.now().toString(36);
  const regOwner = (await (
    await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `hot-owner-${suffix}@example.com`,
        password: "hot channel benchmark secret",
        displayName: "Hot Owner",
      }),
    })
  ).json()) as { accessToken: string };

  const ws = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${regOwner.accessToken}`,
      },
      body: JSON.stringify({ name: `Hot Benchmark ${suffix}` }),
    })
  ).json()) as { workspace: { id: string }; accessToken: string };
  const wsId = ws.workspace.id;
  const ownerJwt = ws.accessToken;

  const chList = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    })
  ).json()) as { joined: Array<{ id: string }> };
  const chId = chList.joined[0]!.id;

  const senderCount = 20;
  const msgsPerSender = 100;
  const totalMessages = senderCount * msgsPerSender;

  const senderJwts: string[] = [ownerJwt];
  for (let i = 1; i < senderCount; i++) {
    const inv = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ role: "MEMBER" }),
      })
    ).json()) as { token: string };
    const uReg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: `hot-u${i}-${suffix}@example.com`,
          password: "hot channel benchmark secret",
          displayName: `Sender ${i}`,
        }),
      })
    ).json()) as { accessToken: string };
    const accRes = await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${uReg.accessToken}`,
      },
      body: JSON.stringify({ token: inv.token }),
    });
    if (!accRes.ok) {
      throw new Error(`accept invite failed: ${accRes.status} ${await accRes.text()}`);
    }
    const selRes = await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${uReg.accessToken}`,
      },
      body: JSON.stringify({ workspaceId: wsId }),
    });
    if (!selRes.ok) {
      throw new Error(`select-workspace failed: ${selRes.status} ${await selRes.text()}`);
    }
    const sel = (await selRes.json()) as { accessToken: string };
    senderJwts.push(sel.accessToken);
  }

  // Người nhận WS đo E2E send -> receive
  const tk = (await (
    await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerJwt}` },
    })
  ).json()) as { ticket: string };
  const subscriber = new WsClient(`${gwUrl}/ws/chat?ticket=${encodeURIComponent(tk.ticket)}`, {
    headers: { Origin: allowedOrigin },
  });
  const sentAtByMsgId = new Map<string, number>();
  const e2eLatenciesMs: number[] = [];

  await new Promise<void>((resolve, reject) => {
    subscriber.on("error", reject);
    subscriber.on("message", (raw) => {
      const env = JSON.parse(raw.toString()) as { type: string; payload: Record<string, unknown> };
      if (env.type === "ws.ready") {
        subscriber.send(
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
        const msgId = String(env.payload.id ?? "");
        const started = sentAtByMsgId.get(msgId);
        if (started !== undefined) {
          e2eLatenciesMs.push(performance.now() - started);
        }
      }
    });
  });

  const ackLatenciesMs: number[] = [];
  const benchStart = performance.now();

  await Promise.all(
    senderJwts.map(async (jwt, senderIdx) => {
      for (let m = 0; m < msgsPerSender; m++) {
        const t0 = performance.now();
        const res = await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chId}/messages`,
          {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
            body: JSON.stringify({
              content: `hot-${senderIdx}-${m}`,
              clientMessageId: crypto.randomUUID(),
            }),
          },
        );
        const dt = performance.now() - t0;
        const body = (await res.json()) as { messageId: string };
        if (res.ok && body.messageId) {
          ackLatenciesMs.push(dt);
          sentAtByMsgId.set(body.messageId, t0);
        } else {
          throw new Error(`Hot channel POST failed: ${res.status} ${JSON.stringify(body)}`);
        }
      }
    }),
  );

  const sendElapsedMs = performance.now() - benchStart;

  const e2eDeadline = Date.now() + 20_000;
  while (Date.now() < e2eDeadline && e2eLatenciesMs.length < totalMessages) {
    await new Promise((r) => setTimeout(r, 30));
  }

  const sortedAck = [...ackLatenciesMs].sort((a, b) => a - b);
  const sortedE2e = [...e2eLatenciesMs].sort((a, b) => a - b);

  console.log(
    JSON.stringify(
      {
        machine: {
          cpu: os.cpus()[0]?.model ?? "unknown",
          cores: os.cpus().length,
          ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
          node: process.version,
        },
        senderCount,
        msgsPerSender,
        totalMessages,
        ackCount: ackLatenciesMs.length,
        wsReceivedCount: e2eLatenciesMs.length,
        sendElapsedMs: Number(sendElapsedMs.toFixed(1)),
        throughputMsgPerSec: Number((totalMessages / (sendElapsedMs / 1000)).toFixed(2)),
        ackLatencyMs: {
          p50: percentile(sortedAck, 50),
          p95: percentile(sortedAck, 95),
          p99: percentile(sortedAck, 99),
        },
        wsE2eLatencyMs: {
          p50: percentile(sortedE2e, 50),
          p95: percentile(sortedE2e, 95),
          p99: percentile(sortedE2e, 99),
        },
      },
      null,
      2,
    ),
  );

  subscriber.close();
  await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);
  await relay.stop();
  await gateway.close();
  await apiApp.close();
  await Promise.allSettled([
    gwRedisSub.quit(),
    gwRedis.quit(),
    workerSub.quit(),
    workerPub.quit(),
    apiRedis.quit(),
    appPool.end(),
    authPool.end(),
    workerPool.end(),
    ownerPool.end(),
  ]);
  await telemetry.shutdown();
}

void main();
