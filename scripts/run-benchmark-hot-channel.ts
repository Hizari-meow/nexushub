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

function summarizeSeries(values: number[]): { median: number; min: number; max: number } {
  if (values.length === 0) return { median: 0, min: 0, max: 0 };
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid]! : Number(((s[mid - 1]! + s[mid]!) / 2).toFixed(2));
  return {
    median: Number(median.toFixed(2)),
    min: Number(s[0]!.toFixed(2)),
    max: Number(s[s.length - 1]!.toFixed(2)),
  };
}

interface IterationMetrics {
  iteration: number;
  acceptedCount: number;
  rateLimitedCount: number;
  wsReceivedCount: number;
  sendElapsedMs: number;
  throughputAcceptedPerSec: number;
  ackMs: { p50: number; p95: number; p99: number };
  wsE2eMs: { p50: number; p95: number; p99: number };
  postAckMs: { p50: number; p95: number; p99: number };
  rateLimit429Ms?: { p50: number; p95: number };
}

async function runModeBenchmark(opts: {
  mode: "rate_limit_off" | "rate_limit_on";
  rateLimitMax: number;
  rateLimitWindowSec: number;
  iterations: number;
  senderCount: number;
  attemptsPerSender: number;
}) {
  process.env.CHAT_RATE_LIMIT_MAX = String(opts.rateLimitMax);
  process.env.CHAT_RATE_LIMIT_WINDOW_SEC = String(opts.rateLimitWindowSec);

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

  const telemetry = initTelemetry(`bench-hot-${opts.mode}`);
  const relay = await startOutboxRelayLoop({
    workerPool,
    redisPub: workerPub,
    redisSub: workerSub,
    tracer: telemetry.tracer,
    logger: createLogger(`bench-hot-worker-${opts.mode}`),
    pollIntervalMs: 40,
  });

  const gateway = createGatewayServer({
    redis: gwRedis,
    redisSub: gwRedisSub,
    metrics: createServiceMetrics(`bench-hot-gw-${opts.mode}`),
    logger: createLogger(`bench-hot-gw-${opts.mode}`),
    allowedOrigins: [allowedOrigin],
    internalApiUrl: apiBaseUrl,
    heartbeatIntervalMs: 60_000,
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  const gwUrl = `ws://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;

  const suffix = `${opts.mode}-${Date.now().toString(36)}`;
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
      body: JSON.stringify({ name: `Hot Bench ${suffix}` }),
    })
  ).json()) as { workspace: { id: string }; accessToken: string };
  const wsId = ws.workspace.id;
  const ownerJwt = ws.accessToken;

  const senderJwts: string[] = [ownerJwt];
  for (let i = 1; i < opts.senderCount; i++) {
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

  const runs: IterationMetrics[] = [];

  try {
    for (let iter = 1; iter <= opts.iterations; iter++) {
      // Kênh mới sạch cho từng vòng lặp để tránh hiệu ứng cache/rate-limit dồn từ vòng trước
      const chRes = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ name: `hot-${opts.mode}-${iter}`, type: "PUBLIC" }),
        })
      ).json()) as { id: string };
      const chId = chRes.id;

      await Promise.all(
        senderJwts.slice(1).map(async (jwt) => {
          await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chId}/join`, {
            method: "POST",
            headers: { Authorization: `Bearer ${jwt}` },
          });
        }),
      );

      const tk = (await (
        await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerJwt}` },
        })
      ).json()) as { ticket: string };
      const subscriber = new WsClient(`${gwUrl}/ws/chat?ticket=${encodeURIComponent(tk.ticket)}`, {
        headers: { Origin: allowedOrigin },
      });

      const timingByMsgId = new Map<string, { sentAt: number; ackAt: number }>();
      const e2eLatenciesMs: number[] = [];
      const postAckLatenciesMs: number[] = [];

      await new Promise<void>((resolve, reject) => {
        subscriber.on("error", reject);
        subscriber.on("message", (raw) => {
          const env = JSON.parse(raw.toString()) as {
            type: string;
            payload: Record<string, unknown>;
          };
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
            const now = performance.now();
            const msgId = String(env.payload.id ?? "");
            const rec = timingByMsgId.get(msgId);
            if (rec) {
              e2eLatenciesMs.push(now - rec.sentAt);
              postAckLatenciesMs.push(Math.max(0, now - rec.ackAt));
            }
          }
        });
      });

      const ackLatenciesMs: number[] = [];
      const rateLimit429LatenciesMs: number[] = [];
      let rateLimitedCount = 0;
      const benchStart = performance.now();

      await Promise.all(
        senderJwts.map(async (jwt, senderIdx) => {
          for (let m = 0; m < opts.attemptsPerSender; m++) {
            const t0 = performance.now();
            const res = await fetch(
              `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chId}/messages`,
              {
                method: "POST",
                headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
                body: JSON.stringify({
                  content: `hot-${iter}-${senderIdx}-${m}`,
                  clientMessageId: crypto.randomUUID(),
                }),
              },
            );
            const ackAt = performance.now();
            const dt = ackAt - t0;
            if (res.status === 429 && opts.mode === "rate_limit_on") {
              rateLimitedCount += 1;
              rateLimit429LatenciesMs.push(dt);
              await res.arrayBuffer();
              continue;
            }
            const body = (await res.json()) as { messageId: string };
            if (res.ok && body.messageId) {
              ackLatenciesMs.push(dt);
              timingByMsgId.set(body.messageId, { sentAt: t0, ackAt });
            } else {
              throw new Error(`Hot channel POST failed: ${res.status} ${JSON.stringify(body)}`);
            }
          }
        }),
      );

      const sendElapsedMs = performance.now() - benchStart;
      const expectedWs = ackLatenciesMs.length;
      const e2eDeadline = Date.now() + 20_000;
      while (Date.now() < e2eDeadline && e2eLatenciesMs.length < expectedWs) {
        await new Promise((r) => setTimeout(r, 25));
      }

      subscriber.close();

      const sortedAck = [...ackLatenciesMs].sort((a, b) => a - b);
      const sortedE2e = [...e2eLatenciesMs].sort((a, b) => a - b);
      const sortedPostAck = [...postAckLatenciesMs].sort((a, b) => a - b);
      const sorted429 = [...rateLimit429LatenciesMs].sort((a, b) => a - b);

      runs.push({
        iteration: iter,
        acceptedCount: ackLatenciesMs.length,
        rateLimitedCount,
        wsReceivedCount: e2eLatenciesMs.length,
        sendElapsedMs: Number(sendElapsedMs.toFixed(1)),
        throughputAcceptedPerSec: Number(
          (ackLatenciesMs.length / (sendElapsedMs / 1000)).toFixed(2),
        ),
        ackMs: {
          p50: percentile(sortedAck, 50),
          p95: percentile(sortedAck, 95),
          p99: percentile(sortedAck, 99),
        },
        wsE2eMs: {
          p50: percentile(sortedE2e, 50),
          p95: percentile(sortedE2e, 95),
          p99: percentile(sortedE2e, 99),
        },
        postAckMs: {
          p50: percentile(sortedPostAck, 50),
          p95: percentile(sortedPostAck, 95),
          p99: percentile(sortedPostAck, 99),
        },
        ...(opts.mode === "rate_limit_on"
          ? {
              rateLimit429Ms: {
                p50: percentile(sorted429, 50),
                p95: percentile(sorted429, 95),
              },
            }
          : {}),
      });
    }

    return {
      mode: opts.mode,
      rateLimitConfig: {
        CHAT_RATE_LIMIT_MAX: opts.rateLimitMax,
        CHAT_RATE_LIMIT_WINDOW_SEC: opts.rateLimitWindowSec,
      },
      colocatedTopology:
        "Single host macOS (i9-9880H, 16 GiB RAM): Node process hosts 20 async HTTP fetch senders + NestJS/Fastify API + Outbox Relay Worker (poll=40ms) + WS Gateway (hydrateBatch=15ms); PG16 + Redis7 on local Docker bridge.",
      senderCount: opts.senderCount,
      attemptsPerSender: opts.attemptsPerSender,
      iterations: opts.iterations,
      summary: {
        throughputAcceptedPerSec: summarizeSeries(runs.map((r) => r.throughputAcceptedPerSec)),
        acceptedCount: summarizeSeries(runs.map((r) => r.acceptedCount)),
        rateLimitedCount: summarizeSeries(runs.map((r) => r.rateLimitedCount)),
        ackP50Ms: summarizeSeries(runs.map((r) => r.ackMs.p50)),
        ackP95Ms: summarizeSeries(runs.map((r) => r.ackMs.p95)),
        ackP99Ms: summarizeSeries(runs.map((r) => r.ackMs.p99)),
        wsE2eP50Ms: summarizeSeries(runs.map((r) => r.wsE2eMs.p50)),
        wsE2eP95Ms: summarizeSeries(runs.map((r) => r.wsE2eMs.p95)),
        wsE2eP99Ms: summarizeSeries(runs.map((r) => r.wsE2eMs.p99)),
        postAckP50Ms: summarizeSeries(runs.map((r) => r.postAckMs.p50)),
        postAckP95Ms: summarizeSeries(runs.map((r) => r.postAckMs.p95)),
        ...(opts.mode === "rate_limit_on"
          ? {
              rateLimit429P50Ms: summarizeSeries(runs.map((r) => r.rateLimit429Ms?.p50 ?? 0)),
              rateLimit429P95Ms: summarizeSeries(runs.map((r) => r.rateLimit429Ms?.p95 ?? 0)),
            }
          : {}),
      },
      runs,
    };
  } finally {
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
}

async function main() {
  const iterations = Number(process.env.HOT_BENCH_ITERATIONS ?? 5);
  const offReport = await runModeBenchmark({
    mode: "rate_limit_off",
    rateLimitMax: 100_000,
    rateLimitWindowSec: 5,
    iterations,
    senderCount: 20,
    attemptsPerSender: 100,
  });
  const onReport = await runModeBenchmark({
    mode: "rate_limit_on",
    rateLimitMax: 10,
    rateLimitWindowSec: 5,
    iterations,
    senderCount: 20,
    attemptsPerSender: 25,
  });

  console.log(
    JSON.stringify(
      {
        machine: {
          cpu: os.cpus()[0]?.model ?? "unknown",
          cores: os.cpus().length,
          ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
          node: process.version,
        },
        offReport,
        onReport,
      },
      null,
      2,
    ),
  );
}

void main();
