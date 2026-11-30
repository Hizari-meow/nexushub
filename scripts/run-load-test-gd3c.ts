import { spawn } from "node:child_process";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createApiApp } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { LARGE_CHANNEL_THRESHOLD } from "@nexushub/shared";
import { startOutboxRelayLoop } from "@nexushub/worker";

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

interface ServerTelemetry {
  gwRssMiB: number;
  gwHeapMiB: number;
  gwCpuPercent: number;
  gwEventLoopP95Ms: number;
  gwEventLoopMaxMs: number;
  gwActiveSockets: number;
}

async function runServerProcess(): Promise<void> {
  process.env.CHAT_RATE_LIMIT_MAX = process.env.CHAT_RATE_LIMIT_MAX ?? "100000";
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
  const apiPort = (apiApp.getHttpServer().address() as AddressInfo).port;
  const apiBaseUrl = `http://127.0.0.1:${apiPort}`;

  const telemetry = initTelemetry("gd3c-load-server");
  const relay = await startOutboxRelayLoop({
    workerPool,
    redisPub: workerPub,
    redisSub: workerSub,
    tracer: telemetry.tracer,
    logger: createLogger("gd3c-load-worker"),
    pollIntervalMs: 40,
    batchSize: 100,
  });

  const gateway = createGatewayServer({
    redis: gwRedis,
    redisSub: gwRedisSub,
    metrics: createServiceMetrics("gd3c-load-gw"),
    logger: createLogger("gd3c-load-gw"),
    allowedOrigins: [allowedOrigin],
    internalApiUrl: apiBaseUrl,
    heartbeatIntervalMs: 60_000,
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  const gwPort = (gateway.server.address() as AddressInfo).port;
  const gwUrl = `ws://127.0.0.1:${gwPort}`;

  // Theo dõi độ trễ Event Loop của tiến trình Server (API + Relay + Gateway)
  const elMonitor = monitorEventLoopDelay({ resolution: 10 });
  elMonitor.enable();
  let lastCpu = process.cpuUsage();
  let lastCpuWall = performance.now();

  const statsHttp = (await import("node:http")).createServer(async (req, res) => {
    if (req.url === "/stats") {
      const nowWall = performance.now();
      const cpuDelta = process.cpuUsage(lastCpu);
      lastCpu = process.cpuUsage();
      const wallMs = Math.max(1, nowWall - lastCpuWall);
      lastCpuWall = nowWall;
      const cpuPct = ((cpuDelta.user + cpuDelta.system) / 1000 / wallMs) * 100;
      const mem = process.memoryUsage();
      const payload: ServerTelemetry = {
        gwRssMiB: Number((mem.rss / 1024 / 1024).toFixed(1)),
        gwHeapMiB: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
        gwCpuPercent: Number(cpuPct.toFixed(1)),
        gwEventLoopP95Ms: Number((elMonitor.percentile(95) / 1e6).toFixed(2)),
        gwEventLoopMaxMs: Number((elMonitor.max / 1e6).toFixed(2)),
        gwActiveSockets: gateway.wss.clients.size,
      };
      elMonitor.reset();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.url?.startsWith("/seed-members?")) {
      const u = new URL(req.url, "http://127.0.0.1");
      const wsId = u.searchParams.get("wsId")!;
      const channelId = u.searchParams.get("channelId")!;
      const count = Number(u.searchParams.get("count") ?? "4950");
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
        [wsId, channelId, count],
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.startsWith("/cleanup-ws?")) {
      const u = new URL(req.url, "http://127.0.0.1");
      const wsId = u.searchParams.get("wsId")!;
      await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => statsHttp.listen(0, "127.0.0.1", resolve));
  const statsPort = (statsHttp.address() as AddressInfo).port;
  const controlUrl = `http://127.0.0.1:${statsPort}`;

  process.stdout.write(JSON.stringify({ ready: true, apiBaseUrl, gwUrl, controlUrl }) + "\n");

  const shutdown = async () => {
    elMonitor.disable();
    statsHttp.close();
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
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

async function startServerSubprocess(): Promise<{
  apiBaseUrl: string;
  gwUrl: string;
  controlUrl: string;
  kill: () => Promise<void>;
}> {
  const selfPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, ["--experimental-strip-types", selfPath], {
    env: { ...process.env, LOAD_ROLE: "server" },
    stdio: ["ignore", "pipe", "inherit"],
  });

  const info = await new Promise<{ apiBaseUrl: string; gwUrl: string; controlUrl: string }>(
    (resolve, reject) => {
      let buf = "";
      const timer = setTimeout(
        () => reject(new Error("Server subprocess startup timeout")),
        25_000,
      );
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        for (const line of lines) {
          if (line.trim().startsWith("{")) {
            try {
              const parsed = JSON.parse(line) as {
                ready?: boolean;
                apiBaseUrl: string;
                gwUrl: string;
                controlUrl: string;
              };
              if (parsed.ready) {
                clearTimeout(timer);
                resolve(parsed);
                return;
              }
            } catch {
              // ignore non-json log lines
            }
          }
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server subprocess exited early (${code})`));
      });
    },
  );

  return {
    ...info,
    kill: async () => {
      await new Promise<void>((resolve) => {
        const tm = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5000);
        child.once("exit", () => {
          clearTimeout(tm);
          resolve();
        });
        child.kill("SIGTERM");
      });
    },
  };
}

interface ScaleRunMetrics {
  iteration: number;
  targetWsCount: number;
  achievedWsCount: number;
  failedWsCount: number;
  connectSubscribeMs: number;
  messagesBroadcasted: number;
  expectedDeliveries: number;
  receivedDeliveries: number;
  deliveryRatioPct: number;
  pullPresenceLatencyMs: { p50: number; p95: number };
  wsE2eMs: { p50: number; p95: number; p99: number; max: number };
  serverTelemetry: ServerTelemetry;
}

async function runDriver(): Promise<void> {
  const srv = await startServerSubprocess();
  const allowedOrigin = "http://127.0.0.1:3005";
  const suffix = Date.now().toString(36);
  let wsId = "";

  try {
    // 1. Tạo Workspace + kênh 5.000 thành viên + 50 tài khoản user thật để chia tải WS ticket
    const regOwner = (await (
      await fetch(`${srv.apiBaseUrl}/api/v1/auth/register`, {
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
      await fetch(`${srv.apiBaseUrl}/api/v1/workspaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${regOwner.accessToken}`,
        },
        body: JSON.stringify({ name: `GD3c Load Test ${suffix}` }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    wsId = ws.workspace.id;
    const ownerJwt = ws.accessToken;

    const ch = (await (
      await fetch(`${srv.apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: `townhall-load-${suffix}`, type: "PUBLIC" }),
      })
    ).json()) as { id: string };
    const channelId = ch.id;

    const userCount = 50;
    const userJwts: string[] = [ownerJwt];
    for (let i = 1; i < userCount; i++) {
      const inv = (await (
        await fetch(`${srv.apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ role: "MEMBER" }),
        })
      ).json()) as { token: string };
      const uReg = (await (
        await fetch(`${srv.apiBaseUrl}/api/v1/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: `lt-u${i}-${suffix}@example.com`,
            password: "load test member secret pass",
            displayName: `Load User ${i}`,
          }),
        })
      ).json()) as { accessToken: string };
      await fetch(`${srv.apiBaseUrl}/api/v1/invites/accept`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${uReg.accessToken}`,
        },
        body: JSON.stringify({ token: inv.token }),
      });
      const sel = (await (
        await fetch(`${srv.apiBaseUrl}/api/v1/auth/select-workspace`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${uReg.accessToken}`,
          },
          body: JSON.stringify({ workspaceId: wsId }),
        })
      ).json()) as { accessToken: string };
      await fetch(`${srv.apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${channelId}/join`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sel.accessToken}` },
      });
      userJwts.push(sel.accessToken);
    }

    // Seed thêm 4.950 thành viên -> tổng chính xác 5.000 thành viên trong DB (> LARGE_CHANNEL_THRESHOLD = 300)
    await fetch(
      `${srv.controlUrl}/seed-members?wsId=${encodeURIComponent(wsId)}&channelId=${encodeURIComponent(channelId)}&count=4950`,
    );

    const chCheck = (await (
      await fetch(`${srv.apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })
    ).json()) as { joined: Array<{ id: string; memberCount: number; isLargeChannel: boolean }> };
    const largeMeta = chCheck.joined.find((c) => c.id === channelId)!;

    const scalesRaw = process.env.LOAD_SCALES ?? "100,300,500,800,1000";
    const scales = scalesRaw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    const repeats = Number(process.env.LOAD_REPEATS ?? 3);
    const messagesPerRun = Number(process.env.LOAD_MSGS_PER_RUN ?? 60);

    const scaleReports: Array<{
      targetWsCount: number;
      runs: ScaleRunMetrics[];
      summary: {
        achievedWsCount: { median: number; min: number; max: number };
        deliveryRatioPct: { median: number; min: number; max: number };
        connectSubscribeMs: { median: number; min: number; max: number };
        wsE2eP50Ms: { median: number; min: number; max: number };
        wsE2eP95Ms: { median: number; min: number; max: number };
        wsE2eP99Ms: { median: number; min: number; max: number };
        pullPresenceP95Ms: { median: number; min: number; max: number };
        gwRssMiB: { median: number; min: number; max: number };
        gwCpuPercent: { median: number; min: number; max: number };
        gwEventLoopP95Ms: { median: number; min: number; max: number };
      };
    }> = [];

    for (const targetWsCount of scales) {
      const runs: ScaleRunMetrics[] = [];
      for (let iter = 1; iter <= repeats; iter++) {
        // Reset stats counter trước mỗi vòng đo
        await fetch(`${srv.controlUrl}/stats`);

        const sentAtMap = new Map<string, number>();
        const e2eLatencies: number[] = [];
        let receivedDeliveries = 0;
        let failedWsCount = 0;

        const connectStart = performance.now();
        const sockets: WsClient[] = [];
        const batchSize = 50;
        for (let offset = 0; offset < targetWsCount; offset += batchSize) {
          const countInBatch = Math.min(batchSize, targetWsCount - offset);
          const batchResults = await Promise.all(
            Array.from({ length: countInBatch }, async (_, j) => {
              const jwt = userJwts[(offset + j) % userJwts.length]!;
              try {
                const tkRes = await fetch(`${srv.apiBaseUrl}/api/v1/ws-ticket`, {
                  method: "POST",
                  headers: { Authorization: `Bearer ${jwt}` },
                });
                if (!tkRes.ok) return null;
                const { ticket } = (await tkRes.json()) as { ticket: string };
                const ws = new WsClient(
                  `${srv.gwUrl}/ws/chat?ticket=${encodeURIComponent(ticket)}`,
                  { headers: { Origin: allowedOrigin } },
                );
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
                      const sentAt = sentAtMap.get(cId);
                      if (sentAt !== undefined) {
                        receivedDeliveries += 1;
                        e2eLatencies.push(performance.now() - sentAt);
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
          for (const sock of batchResults) {
            if (sock) sockets.push(sock);
            else failedWsCount += 1;
          }
        }
        const connectSubscribeMs = Number((performance.now() - connectStart).toFixed(1));
        const achievedWsCount = sockets.length;

        // Kéo presence 10 lượt trong lúc đang giữ N kết nối mở (pull mode cho kênh 5.000 TV)
        const pullLatencies: number[] = [];
        for (let p = 0; p < 10; p++) {
          const t0 = performance.now();
          const pr = await fetch(
            `${srv.apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${channelId}/presence`,
            { headers: { Authorization: `Bearer ${ownerJwt}` } },
          );
          await pr.arrayBuffer();
          pullLatencies.push(performance.now() - t0);
        }

        // Phát luồng tin (6 đợt × 10 tin song song = 60 tin -> fan-out N × 60 deliveries)
        const waves = 6;
        const perWave = Math.max(1, Math.floor(messagesPerRun / waves));
        let messagesBroadcasted = 0;
        for (let w = 0; w < waves; w++) {
          await Promise.all(
            Array.from({ length: perWave }, async (_, j) => {
              const jwt = userJwts[(w * perWave + j) % userJwts.length]!;
              const clientMessageId = crypto.randomUUID();
              const t0 = performance.now();
              sentAtMap.set(clientMessageId, t0);
              const res = await fetch(
                `${srv.apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${channelId}/messages`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
                  body: JSON.stringify({
                    content: `load-s${targetWsCount}-i${iter}-w${w}-m${j}`,
                    clientMessageId,
                  }),
                },
              );
              const body = (await res.json()) as { messageId: string };
              if (res.ok && body.messageId) {
                messagesBroadcasted += 1;
              } else {
                sentAtMap.delete(clientMessageId);
              }
            }),
          );
          // Khoảng nghỉ ngắn 80ms giữa các đợt để quan sát cả từng batch lẫn burst
          await new Promise((r) => setTimeout(r, 80));
        }

        const expectedDeliveries = messagesBroadcasted * achievedWsCount;
        const dl = Date.now() + 25_000;
        while (Date.now() < dl && receivedDeliveries < expectedDeliveries) {
          await new Promise((r) => setTimeout(r, 30));
        }

        const serverTelemetry = (await (
          await fetch(`${srv.controlUrl}/stats`)
        ).json()) as ServerTelemetry;

        for (const ws of sockets) {
          ws.close();
        }
        await new Promise((r) => setTimeout(r, 250));

        const sortedE2e = [...e2eLatencies].sort((a, b) => a - b);
        const sortedPull = [...pullLatencies].sort((a, b) => a - b);
        const deliveryRatioPct =
          expectedDeliveries > 0
            ? Number(((receivedDeliveries / expectedDeliveries) * 100).toFixed(2))
            : 0;

        runs.push({
          iteration: iter,
          targetWsCount,
          achievedWsCount,
          failedWsCount,
          connectSubscribeMs,
          messagesBroadcasted,
          expectedDeliveries,
          receivedDeliveries,
          deliveryRatioPct,
          pullPresenceLatencyMs: {
            p50: percentile(sortedPull, 50),
            p95: percentile(sortedPull, 95),
          },
          wsE2eMs: {
            p50: percentile(sortedE2e, 50),
            p95: percentile(sortedE2e, 95),
            p99: percentile(sortedE2e, 99),
            max: sortedE2e.length > 0 ? Number(sortedE2e[sortedE2e.length - 1]!.toFixed(2)) : 0,
          },
          serverTelemetry,
        });
      }

      scaleReports.push({
        targetWsCount,
        runs,
        summary: {
          achievedWsCount: summarize(runs.map((r) => r.achievedWsCount)),
          deliveryRatioPct: summarize(runs.map((r) => r.deliveryRatioPct)),
          connectSubscribeMs: summarize(runs.map((r) => r.connectSubscribeMs)),
          wsE2eP50Ms: summarize(runs.map((r) => r.wsE2eMs.p50)),
          wsE2eP95Ms: summarize(runs.map((r) => r.wsE2eMs.p95)),
          wsE2eP99Ms: summarize(runs.map((r) => r.wsE2eMs.p99)),
          pullPresenceP95Ms: summarize(runs.map((r) => r.pullPresenceLatencyMs.p95)),
          gwRssMiB: summarize(runs.map((r) => r.serverTelemetry.gwRssMiB)),
          gwCpuPercent: summarize(runs.map((r) => r.serverTelemetry.gwCpuPercent)),
          gwEventLoopP95Ms: summarize(runs.map((r) => r.serverTelemetry.gwEventLoopP95Ms)),
        },
      });
    }

    const osLimits = await (
      await import("node:fs/promises")
    )
      .readFile("/dev/null")
      .then(() => process.resourceUsage().maxRSS);
    void osLimits;
    console.log(
      JSON.stringify(
        {
          machine: {
            os: `${os.type()} ${os.release()} (${os.arch()})`,
            cpu: os.cpus()[0]?.model ?? "unknown",
            cores: os.cpus().length,
            ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
            node: process.version,
            driverMaxRssMiB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
          },
          channelMeta: {
            memberCount: largeMeta.memberCount,
            largeChannelThreshold: LARGE_CHANNEL_THRESHOLD,
            isLargeChannel: largeMeta.isLargeChannel,
            presenceMode: "pull",
          },
          topology:
            "2 separate Node.js processes on same macOS host: Server process (API + Outbox Relay Worker poll=40ms + WS Gateway) and Driver process (WebSocket load client pool + HTTP senders), talking to Docker PG16 + Redis7 on loopback.",
          scaleReports,
        },
        null,
        2,
      ),
    );
  } finally {
    if (wsId) {
      await fetch(`${srv.controlUrl}/cleanup-ws?wsId=${encodeURIComponent(wsId)}`).catch(
        () => undefined,
      );
    }
    await srv.kill();
  }
}

if (process.env.LOAD_ROLE === "server") {
  void runServerProcess();
} else {
  void runDriver();
}
