import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createApiApp } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { LARGE_CHANNEL_THRESHOLD, OUTBOX_BACKUP_POLL_MS } from "@nexushub/shared";
import { startOutboxRelayLoop } from "@nexushub/worker";

function nowMonoMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx]!.toFixed(2));
}

function summarize(values: number[]): { median: number; min: number; max: number } {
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

interface ProcTelemetry {
  rssMiB: number;
  heapMiB: number;
  cpuPercent: number;
  eventLoopP95Ms: number;
  eventLoopMaxMs: number;
  extra?: Record<string, number>;
}

function createProcStatsTracker(extraFn?: () => Record<string, number>) {
  const el = monitorEventLoopDelay({ resolution: 10 });
  el.enable();
  let lastCpu = process.cpuUsage();
  let lastWall = performance.now();
  return {
    snapshot(): ProcTelemetry {
      const nowWall = performance.now();
      const cpuDelta = process.cpuUsage(lastCpu);
      lastCpu = process.cpuUsage();
      const wallMs = Math.max(1, nowWall - lastWall);
      lastWall = nowWall;
      const cpuPercent = Number(
        (((cpuDelta.user + cpuDelta.system) / 1000 / wallMs) * 100).toFixed(1),
      );
      const mem = process.memoryUsage();
      const snap: ProcTelemetry = {
        rssMiB: Number((mem.rss / 1024 / 1024).toFixed(1)),
        heapMiB: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
        cpuPercent,
        eventLoopP95Ms: Number((el.percentile(95) / 1e6).toFixed(2)),
        eventLoopMaxMs: Number((el.max / 1e6).toFixed(2)),
        ...(extraFn ? { extra: extraFn() } : {}),
      };
      el.reset();
      return snap;
    },
    stop() {
      el.disable();
    },
  };
}

async function runApiProcess(): Promise<void> {
  process.env.CHAT_RATE_LIMIT_MAX = process.env.CHAT_RATE_LIMIT_MAX ?? "10";
  process.env.CHAT_RATE_LIMIT_WINDOW_SEC = process.env.CHAT_RATE_LIMIT_WINDOW_SEC ?? "5";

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
    max: 35,
  });
  const authPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 15,
  });
  const apiRedis = new Redis({ host: redisHost, port: redisPort });
  const allowedOrigin = "http://127.0.0.1:3005";

  const apiApp = await createApiApp({
    appPool,
    authPool,
    redis: apiRedis,
    allowedOrigins: [allowedOrigin],
  });
  await apiApp.listen(0, "127.0.0.1");
  const apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

  const tracker = createProcStatsTracker();
  const controlServer = http.createServer(async (req, res) => {
    if (req.url === "/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(tracker.snapshot()));
      return;
    }
    if (req.url?.startsWith("/seed-members?")) {
      const u = new URL(req.url, "http://127.0.0.1");
      await ownerPool.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         SELECT $1::uuid, $2::uuid, (substr(md5(g::text || $2::text), 1, 8) || '-' ||
                         substr(md5(g::text || $2::text), 9, 4) || '-4' ||
                         substr(md5(g::text || $2::text), 14, 3) || '-8' ||
                         substr(md5(g::text || $2::text), 18, 3) || '-' ||
                         substr(md5(g::text || $2::text), 21, 12))::uuid,
                'MEMBER'
         FROM generate_series(1, $3::int) AS g
         ON CONFLICT DO NOTHING`,
        [
          u.searchParams.get("wsId"),
          u.searchParams.get("channelId"),
          Number(u.searchParams.get("count") ?? "4950"),
        ],
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.startsWith("/cleanup-ws?")) {
      const u = new URL(req.url, "http://127.0.0.1");
      await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [u.searchParams.get("wsId")]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
  const controlUrl = `http://127.0.0.1:${(controlServer.address() as AddressInfo).port}`;
  process.stdout.write(JSON.stringify({ ready: true, role: "api", apiBaseUrl, controlUrl }) + "\n");

  const shutdown = async () => {
    tracker.stop();
    controlServer.close();
    await apiApp.close();
    await Promise.allSettled([apiRedis.quit(), appPool.end(), authPool.end(), ownerPool.end()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

async function runWorkerProcess(): Promise<void> {
  const pgHost = process.env.PG_HOST ?? "127.0.0.1";
  const pgPort = Number(process.env.PG_PORT ?? 5436);
  const pgDb = process.env.PG_DB ?? "nexushub";
  const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
  const redisPort = Number(process.env.REDIS_PORT ?? 6382);
  const pollIntervalMs = Number(process.env.LOAD_RELAY_POLL_MS ?? OUTBOX_BACKUP_POLL_MS);
  const batchSize = Number(process.env.LOAD_RELAY_BATCH_SIZE ?? 50);

  const workerPool = new Pool({
    connectionString: `postgres://worker_system_user:worker_sys_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const workerPub = new Redis({ host: redisHost, port: redisPort });
  const workerSub = new Redis({ host: redisHost, port: redisPort });
  const telemetry = initTelemetry("gd3c-load-worker");
  const relay = await startOutboxRelayLoop({
    workerPool,
    redisPub: workerPub,
    redisSub: workerSub,
    tracer: telemetry.tracer,
    logger: createLogger("gd3c-load-worker"),
    pollIntervalMs,
    batchSize,
  });

  const tracker = createProcStatsTracker();
  const controlServer = http.createServer((req, res) => {
    if (req.url === "/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(tracker.snapshot()));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
  const controlUrl = `http://127.0.0.1:${(controlServer.address() as AddressInfo).port}`;
  process.stdout.write(JSON.stringify({ ready: true, role: "worker", controlUrl }) + "\n");

  const shutdown = async () => {
    tracker.stop();
    controlServer.close();
    await relay.stop();
    await Promise.allSettled([workerSub.quit(), workerPub.quit(), workerPool.end()]);
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

async function runGatewayProcess(): Promise<void> {
  const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
  const redisPort = Number(process.env.REDIS_PORT ?? 6382);
  const apiBaseUrl = process.env.LOAD_API_URL!;
  const gwRedis = new Redis({ host: redisHost, port: redisPort });
  const gwRedisSub = new Redis({ host: redisHost, port: redisPort });
  const allowedOrigin = "http://127.0.0.1:3005";

  const gateway = createGatewayServer({
    redis: gwRedis,
    redisSub: gwRedisSub,
    metrics: createServiceMetrics("gd3c-load-gw"),
    logger: createLogger("gd3c-load-gw"),
    allowedOrigins: [allowedOrigin],
    internalApiUrl: apiBaseUrl,
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  const gwUrl = `ws://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;

  const tracker = createProcStatsTracker(() => ({ activeSockets: gateway.wss.clients.size }));
  const controlServer = http.createServer((req, res) => {
    if (req.url === "/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(tracker.snapshot()));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
  const controlUrl = `http://127.0.0.1:${(controlServer.address() as AddressInfo).port}`;
  process.stdout.write(JSON.stringify({ ready: true, role: "gateway", gwUrl, controlUrl }) + "\n");

  const shutdown = async () => {
    tracker.stop();
    controlServer.close();
    await gateway.close();
    await Promise.allSettled([gwRedisSub.quit(), gwRedis.quit()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

async function runShardProcess(): Promise<void> {
  const apiBaseUrl = process.env.LOAD_API_URL!;
  const gwUrl = process.env.LOAD_GW_URL!;
  const channelId = process.env.LOAD_CHANNEL_ID!;
  const shardCount = Number(process.env.LOAD_SHARD_COUNT ?? 4);
  const allowedOrigin = "http://127.0.0.1:3005";
  const tracker = createProcStatsTracker();

  let sockets: WsClient[] = [];
  const receiptTimesByClientMsgId = new Map<string, number[]>();

  const controlServer = http.createServer(async (req, res) => {
    if (req.url === "/connect" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        jwts: string[];
        count: number;
      };
      receiptTimesByClientMsgId.clear();
      tracker.snapshot();
      let failed = 0;
      const connected: WsClient[] = [];
      const batchSize = 50;
      for (let off = 0; off < body.count; off += batchSize) {
        const len = Math.min(batchSize, body.count - off);
        const batch = await Promise.all(
          Array.from({ length: len }, async (_, j) => {
            const jwt = body.jwts[(off + j) % body.jwts.length]!;
            try {
              const tkRes = await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
                method: "POST",
                headers: { Authorization: `Bearer ${jwt}` },
              });
              if (!tkRes.ok) return null;
              const { ticket } = (await tkRes.json()) as { ticket: string };
              const ws = new WsClient(`${gwUrl}/ws/chat?ticket=${encodeURIComponent(ticket)}`, {
                headers: { Origin: allowedOrigin },
              });
              await new Promise<void>((resolve, reject) => {
                const tm = setTimeout(() => reject(new Error("WS subscribe timeout")), 15_000);
                ws.on("error", (err) => {
                  clearTimeout(tm);
                  reject(err);
                });
                ws.on("message", (raw) => {
                  const env = JSON.parse(raw.toString()) as {
                    type: string;
                    payload: Record<string, unknown>;
                  };
                  if (env.type === "ws.ready") {
                    ws.send(
                      JSON.stringify({
                        v: 1,
                        type: "channel.subscribe",
                        id: crypto.randomUUID(),
                        ts: new Date().toISOString(),
                        payload: { channelId },
                      }),
                    );
                    return;
                  }
                  if (env.type === "channel.subscribed") {
                    clearTimeout(tm);
                    resolve();
                    return;
                  }
                  if (env.type === "chat.message") {
                    const cId = String(env.payload.clientMessageId ?? "");
                    if (cId) {
                      const arr = receiptTimesByClientMsgId.get(cId) ?? [];
                      arr.push(nowMonoMs());
                      receiptTimesByClientMsgId.set(cId, arr);
                    }
                  }
                });
              });
              return ws;
            } catch {
              return null;
            }
          }),
        );
        for (const ws of batch) {
          if (ws) connected.push(ws);
          else failed += 1;
        }
      }
      sockets = connected;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ achieved: sockets.length, failed }));
      return;
    }

    if (req.url?.startsWith("/received-count")) {
      let total = 0;
      for (const arr of receiptTimesByClientMsgId.values()) total += arr.length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total }));
      return;
    }

    if (req.url === "/collect") {
      const stats = tracker.snapshot();
      const entries = Array.from(receiptTimesByClientMsgId.entries());
      for (const ws of sockets) ws.close();
      sockets = [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ stats, entries, shardCount }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
  const controlUrl = `http://127.0.0.1:${(controlServer.address() as AddressInfo).port}`;
  process.stdout.write(JSON.stringify({ ready: true, role: "shard", controlUrl }) + "\n");

  const shutdown = () => {
    tracker.stop();
    for (const ws of sockets) ws.close();
    controlServer.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

async function spawnRole<T extends { ready?: boolean }>(
  role: string,
  extraEnv: Record<string, string> = {},
): Promise<{ info: T; kill: () => Promise<void> }> {
  const selfPath = fileURLToPath(import.meta.url);
  const child: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", selfPath], {
    env: { ...process.env, ...extraEnv, LOAD_ROLE: role },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const info = await new Promise<T>((resolve, reject) => {
    let buf = "";
    const tm = setTimeout(() => reject(new Error(`${role} startup timeout`)), 25_000);
    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split("\n")) {
        if (line.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(line) as T;
            if (parsed.ready) {
              clearTimeout(tm);
              resolve(parsed);
              return;
            }
          } catch {
            // ignore
          }
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(tm);
      reject(new Error(`${role} exited early (${code})`));
    });
  });
  return {
    info,
    kill: async () => {
      await new Promise<void>((resolve) => {
        const tm = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 4000);
        child.once("exit", () => {
          clearTimeout(tm);
          resolve();
        });
        child.kill("SIGTERM");
      });
    },
  };
}

async function runCoordinator(): Promise<void> {
  const shardCount = Number(process.env.LOAD_SHARD_COUNT ?? 4);
  const relayPollMs = Number(process.env.LOAD_RELAY_POLL_MS ?? OUTBOX_BACKUP_POLL_MS);
  const relayBatchSize = Number(process.env.LOAD_RELAY_BATCH_SIZE ?? 50);
  const chatRateMax = Number(process.env.CHAT_RATE_LIMIT_MAX ?? 10);
  const chatRateWin = Number(process.env.CHAT_RATE_LIMIT_WINDOW_SEC ?? 5);

  const apiProc = await spawnRole<{ ready: true; apiBaseUrl: string; controlUrl: string }>("api", {
    CHAT_RATE_LIMIT_MAX: String(chatRateMax),
    CHAT_RATE_LIMIT_WINDOW_SEC: String(chatRateWin),
  });
  const workerProc = await spawnRole<{ ready: true; controlUrl: string }>("worker", {
    LOAD_RELAY_POLL_MS: String(relayPollMs),
    LOAD_RELAY_BATCH_SIZE: String(relayBatchSize),
  });
  const gwProc = await spawnRole<{ ready: true; gwUrl: string; controlUrl: string }>("gateway", {
    LOAD_API_URL: apiProc.info.apiBaseUrl,
  });

  const shards: Array<Awaited<ReturnType<typeof spawnRole<{ ready: true; controlUrl: string }>>>> =
    [];
  let wsId = "";

  try {
    const suffix = Date.now().toString(36);
    const regOwner = (await (
      await fetch(`${apiProc.info.apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: `lt-owner-${suffix}@example.com`,
          password: "load test owner secret pass",
          displayName: "Load Owner",
        }),
      })
    ).json()) as { accessToken: string };

    const ws = (await (
      await fetch(`${apiProc.info.apiBaseUrl}/api/v1/workspaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${regOwner.accessToken}`,
        },
        body: JSON.stringify({ name: `GD3c Load Sharded ${suffix}` }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    wsId = ws.workspace.id;
    const ownerJwt = ws.accessToken;

    const ch = (await (
      await fetch(`${apiProc.info.apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: `townhall-load-${suffix}`, type: "PUBLIC" }),
      })
    ).json()) as { id: string };
    const channelId = ch.id;

    // 50 user thật: mỗi người chỉ gửi tối đa ~1-2 tin/lần (dưới ngưỡng rate limit mặc định 10 tin/5s!)
    const userCount = 50;
    const userJwts: string[] = [ownerJwt];
    for (let i = 1; i < userCount; i++) {
      const inv = (await (
        await fetch(`${apiProc.info.apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ role: "MEMBER" }),
        })
      ).json()) as { token: string };
      const uReg = (await (
        await fetch(`${apiProc.info.apiBaseUrl}/api/v1/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: `lt-u${i}-${suffix}@example.com`,
            password: "load test member secret pass",
            displayName: `Load User ${i}`,
          }),
        })
      ).json()) as { accessToken: string };
      await fetch(`${apiProc.info.apiBaseUrl}/api/v1/invites/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${uReg.accessToken}`,
        },
        body: JSON.stringify({ token: inv.token }),
      });
      const sel = (await (
        await fetch(`${apiProc.info.apiBaseUrl}/api/v1/auth/select-workspace`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${uReg.accessToken}`,
          },
          body: JSON.stringify({ workspaceId: wsId }),
        })
      ).json()) as { accessToken: string };
      await fetch(
        `${apiProc.info.apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${channelId}/join`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${sel.accessToken}` },
        },
      );
      userJwts.push(sel.accessToken);
    }

    await fetch(
      `${apiProc.info.controlUrl}/seed-members?wsId=${encodeURIComponent(wsId)}&channelId=${encodeURIComponent(channelId)}&count=4950`,
    );

    for (let s = 0; s < shardCount; s++) {
      shards.push(
        await spawnRole<{ ready: true; controlUrl: string }>("shard", {
          LOAD_API_URL: apiProc.info.apiBaseUrl,
          LOAD_GW_URL: gwProc.info.gwUrl,
          LOAD_CHANNEL_ID: channelId,
          LOAD_SHARD_COUNT: String(shardCount),
        }),
      );
    }

    const scalesRaw = process.env.LOAD_SCALES ?? "100,300,500,800,1000";
    const scales = scalesRaw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    const repeats = Number(process.env.LOAD_REPEATS ?? 3);
    const messagesPerRun = Number(process.env.LOAD_MSGS_PER_RUN ?? 60);

    const scaleReports = [];

    for (const targetWsCount of scales) {
      const runs = [];
      for (let iter = 1; iter <= repeats; iter++) {
        // Reset cửa sổ stats trước từng vòng đo ở cả API, Worker và Gateway
        await Promise.all([
          fetch(`${apiProc.info.controlUrl}/stats`),
          fetch(`${workerProc.info.controlUrl}/stats`),
          fetch(`${gwProc.info.controlUrl}/stats`),
        ]);

        const basePerShard = Math.floor(targetWsCount / shardCount);
        const remainder = targetWsCount % shardCount;
        const connectStart = performance.now();
        const connResults = await Promise.all(
          shards.map(async (sh, idx) => {
            const count = basePerShard + (idx < remainder ? 1 : 0);
            const r = await fetch(`${sh.info.controlUrl}/connect`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jwts: userJwts, count }),
            });
            return (await r.json()) as { achieved: number; failed: number };
          }),
        );
        const connectSubscribeMs = Number((performance.now() - connectStart).toFixed(1));
        const achievedWsCount = connResults.reduce((acc, x) => acc + x.achieved, 0);
        const failedWsCount = connResults.reduce((acc, x) => acc + x.failed, 0);

        const pullLatencies: number[] = [];
        for (let p = 0; p < 10; p++) {
          const t0 = performance.now();
          const pr = await fetch(
            `${apiProc.info.apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${channelId}/presence`,
            { headers: { Authorization: `Bearer ${ownerJwt}` } },
          );
          await pr.arrayBuffer();
          pullLatencies.push(performance.now() - t0);
        }

        const sentAtMonoByClientMsgId = new Map<string, number>();
        const waves = 6;
        const perWave = Math.max(1, Math.floor(messagesPerRun / waves));
        let messagesBroadcasted = 0;

        for (let w = 0; w < waves; w++) {
          await Promise.all(
            Array.from({ length: perWave }, async (_, j) => {
              const jwt = userJwts[(w * perWave + j) % userJwts.length]!;
              const clientMessageId = crypto.randomUUID();
              sentAtMonoByClientMsgId.set(clientMessageId, nowMonoMs());
              const res = await fetch(
                `${apiProc.info.apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${channelId}/messages`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
                  body: JSON.stringify({
                    content: `sharded-s${targetWsCount}-i${iter}-w${w}-m${j}`,
                    clientMessageId,
                  }),
                },
              );
              if (res.ok) {
                await res.arrayBuffer();
                messagesBroadcasted += 1;
              } else {
                sentAtMonoByClientMsgId.delete(clientMessageId);
              }
            }),
          );
          await new Promise((r) => setTimeout(r, 80));
        }

        const expectedDeliveries = messagesBroadcasted * achievedWsCount;
        const dl = Date.now() + 25_000;
        let currentReceived = 0;
        while (Date.now() < dl) {
          const counts = await Promise.all(
            shards.map(async (sh) => {
              const r = (await (await fetch(`${sh.info.controlUrl}/received-count`)).json()) as {
                total: number;
              };
              return r.total;
            }),
          );
          currentReceived = counts.reduce((a, b) => a + b, 0);
          if (currentReceived >= expectedDeliveries) break;
          await new Promise((r) => setTimeout(r, 30));
        }

        const [apiStats, workerStats, gwStats, shardCollections] = await Promise.all([
          fetch(`${apiProc.info.controlUrl}/stats`).then((r) => r.json() as Promise<ProcTelemetry>),
          fetch(`${workerProc.info.controlUrl}/stats`).then(
            (r) => r.json() as Promise<ProcTelemetry>,
          ),
          fetch(`${gwProc.info.controlUrl}/stats`).then((r) => r.json() as Promise<ProcTelemetry>),
          Promise.all(
            shards.map((sh) =>
              fetch(`${sh.info.controlUrl}/collect`).then(
                (r) =>
                  r.json() as Promise<{
                    stats: ProcTelemetry;
                    entries: Array<[string, number[]]>;
                  }>,
              ),
            ),
          ),
        ]);

        const e2eLatencies: number[] = [];
        for (const col of shardCollections) {
          for (const [cId, recvTimes] of col.entries) {
            const sentMono = sentAtMonoByClientMsgId.get(cId);
            if (sentMono !== undefined) {
              for (const rt of recvTimes) {
                e2eLatencies.push(Math.max(0, rt - sentMono));
              }
            }
          }
        }
        const receivedDeliveries = e2eLatencies.length;
        const sortedE2e = [...e2eLatencies].sort((a, b) => a - b);
        const sortedPull = [...pullLatencies].sort((a, b) => a - b);

        const shardCpuMax = Math.max(...shardCollections.map((c) => c.stats.cpuPercent));
        const shardElP95Max = Math.max(...shardCollections.map((c) => c.stats.eventLoopP95Ms));
        const shardRssSum = Number(
          shardCollections.reduce((acc, c) => acc + c.stats.rssMiB, 0).toFixed(1),
        );

        await new Promise((r) => setTimeout(r, 200));

        runs.push({
          iteration: iter,
          targetWsCount,
          achievedWsCount,
          failedWsCount,
          connectSubscribeMs,
          messagesBroadcasted,
          expectedDeliveries,
          receivedDeliveries,
          deliveryRatioPct:
            expectedDeliveries > 0
              ? Number(((receivedDeliveries / expectedDeliveries) * 100).toFixed(2))
              : 0,
          pullPresenceLatencyMs: {
            p50: percentile(sortedPull, 50),
            p95: percentile(sortedPull, 95),
          },
          wsE2eMs: {
            p50: percentile(sortedE2e, 50),
            p95: percentile(sortedE2e, 95),
            p99: percentile(sortedE2e, 99),
          },
          telemetry: {
            gateway: gwStats,
            api: apiStats,
            worker: workerStats,
            driverShards: {
              shardCount,
              maxCpuPercent: shardCpuMax,
              maxEventLoopP95Ms: shardElP95Max,
              totalRssMiB: shardRssSum,
            },
          },
        });
      }

      scaleReports.push({
        targetWsCount,
        runs,
        summary: {
          achievedWsCount: summarize(runs.map((r) => r.achievedWsCount)),
          deliveryRatioPct: summarize(runs.map((r) => r.deliveryRatioPct)),
          wsE2eP50Ms: summarize(runs.map((r) => r.wsE2eMs.p50)),
          wsE2eP95Ms: summarize(runs.map((r) => r.wsE2eMs.p95)),
          wsE2eP99Ms: summarize(runs.map((r) => r.wsE2eMs.p99)),
          pullPresenceP95Ms: summarize(runs.map((r) => r.pullPresenceLatencyMs.p95)),
          gatewayCpuPct: summarize(runs.map((r) => r.telemetry.gateway.cpuPercent)),
          gatewayElP95Ms: summarize(runs.map((r) => r.telemetry.gateway.eventLoopP95Ms)),
          gatewayRssMiB: summarize(runs.map((r) => r.telemetry.gateway.rssMiB)),
          apiCpuPct: summarize(runs.map((r) => r.telemetry.api.cpuPercent)),
          workerCpuPct: summarize(runs.map((r) => r.telemetry.worker.cpuPercent)),
          driverShardMaxCpuPct: summarize(runs.map((r) => r.telemetry.driverShards.maxCpuPercent)),
          driverShardMaxElP95Ms: summarize(
            runs.map((r) => r.telemetry.driverShards.maxEventLoopP95Ms),
          ),
        },
      });
    }

    console.log(
      JSON.stringify(
        {
          machine: {
            os: `${os.type()} ${os.release()} (${os.arch()})`,
            cpu: os.cpus()[0]?.model ?? "unknown",
            cores: os.cpus().length,
            ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
            node: process.version,
          },
          deployedDefaults: {
            relayPollIntervalMs: relayPollMs,
            relayBatchSize,
            hydrateBatchWaitMs: 15,
            chatRateLimitMax: chatRateMax,
            chatRateLimitWindowSec: chatRateWin,
            wsMaxBufferedBytes: Number(process.env.WS_MAX_BUFFERED_BYTES ?? 262144),
            wsMaxPendingFrames: Number(process.env.WS_MAX_PENDING_FRAMES ?? 200),
            wsHeartbeatIntervalMs: 25000,
            wsRevalidateIntervalMs: 30000,
          },
          statisticalCaveat:
            "Each scale runs 3 iterations x 60 messages (trend indicator only; insufficient sample size for long-tail p99 production guarantees).",
          channelMeta: {
            memberCount: 5000,
            largeChannelThreshold: LARGE_CHANNEL_THRESHOLD,
            presenceMode: "pull",
          },
          topology: `Isolated OS processes: 1 API + 1 Worker + 1 Gateway + ${shardCount} Client Driver Shards (max ${Math.ceil((scales[scales.length - 1] ?? 1000) / shardCount)} WS/shard) against PG16 + Redis7.`,
          scaleReports,
        },
        null,
        2,
      ),
    );
  } finally {
    if (wsId) {
      await fetch(`${apiProc.info.controlUrl}/cleanup-ws?wsId=${encodeURIComponent(wsId)}`).catch(
        () => undefined,
      );
    }
    await Promise.allSettled([
      ...shards.map((s) => s.kill()),
      gwProc.kill(),
      workerProc.kill(),
      apiProc.kill(),
    ]);
  }
}

const role = process.env.LOAD_ROLE ?? "coordinator";
if (role === "api") void runApiProcess();
else if (role === "worker") void runWorkerProcess();
else if (role === "gateway") void runGatewayProcess();
else if (role === "shard") void runShardProcess();
else void runCoordinator();
