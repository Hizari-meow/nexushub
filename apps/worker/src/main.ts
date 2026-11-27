import http from "node:http";
import { Redis } from "ioredis";
import { assertNonBypassRlsConnection } from "@nexushub/db";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { createWorkerPoolFromEnv } from "./worker-pool.js";
import { ensureFuturePartitions } from "./partition-maintenance.js";
import { processOutboxBatch } from "./outbox-relay.js";

const logger = createLogger("nexushub-worker");
const telemetry = initTelemetry("nexushub-worker");
const metrics = createServiceMetrics("nexushub-worker");

const workerPool = createWorkerPoolFromEnv();
const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT ?? 6382);
const redisPub = new Redis({ host: redisHost, port: redisPort, lazyConnect: true });
const redisSub = new Redis({ host: redisHost, port: redisPort, lazyConnect: true });

const port = Number(process.env.WORKER_PORT ?? 3102);
let running = true;

const server = http.createServer(async (req, res) => {
  const path = req.url ?? "/";
  if (path === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "nexushub-worker" }));
    return;
  }
  if (path === "/readyz") {
    try {
      const [pgRes, pong] = await Promise.all([workerPool.query("SELECT 1"), redisPub.ping()]);
      res.writeHead(pgRes.rows.length === 1 && pong === "PONG" ? 200 : 503, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ status: "ready" }));
    } catch (err) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "not_ready",
          error: err instanceof Error ? err.message : "unknown",
        }),
      );
    }
    return;
  }
  if (path === "/metrics") {
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    res.end(await metrics.registry.metrics());
    return;
  }
  res.writeHead(404);
  res.end();
});

async function bootstrap(): Promise<void> {
  await assertNonBypassRlsConnection(
    workerPool,
    process.env.PG_WORKER_USER ?? "worker_system_user",
  );
  const created = await ensureFuturePartitions(workerPool, 3);
  logger.info({ partitions: created }, "Verified monthly message partitions");

  await redisSub.subscribe("outbox:wakeup");
  redisSub.on("message", () => {
    if (running) {
      void processOutboxBatch(workerPool, redisPub, telemetry.tracer).catch((err) => {
        logger.error({ err }, "Outbox wakeup pump failed");
      });
    }
  });

  // Polling dự phòng (ADR-0006) phòng trường hợp tín hiệu outbox:wakeup bị mất
  const pollTimer = setInterval(() => {
    if (running) {
      void processOutboxBatch(workerPool, redisPub, telemetry.tracer).catch((err) => {
        logger.error({ err }, "Outbox fallback poll failed");
      });
    }
  }, 100);

  // Bảo trì partition hàng ngày
  const partTimer = setInterval(
    () => {
      if (running) {
        void ensureFuturePartitions(workerPool, 3).catch((err) => {
          logger.error({ err }, "Partition maintenance failed");
        });
      }
    },
    24 * 60 * 60 * 1000,
  );

  server.listen(port, "0.0.0.0", () => {
    logger.info({ port }, "NexusHub Worker started");
  });

  const shutdown = async () => {
    running = false;
    clearInterval(pollTimer);
    clearInterval(partTimer);
    server.close();
    await redisSub.quit().catch(() => undefined);
    await redisPub.quit().catch(() => undefined);
    await workerPool.end();
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

void bootstrap();
