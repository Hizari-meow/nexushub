import http from "node:http";
import { Redis } from "ioredis";
import { assertNonBypassRlsConnection } from "@nexushub/db";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { assertProductionSecurityConfig } from "@nexushub/shared";
import { MeiliHttpClient, resolveWorkerMeiliIndexerAuth } from "@nexushub/shared/meili-client";
import { createWorkerPoolFromEnv } from "./worker-pool.js";
import { ensureFuturePartitions } from "./partition-maintenance.js";
import { cleanupExpiredIdempotencyKeys } from "./idempotency-cleanup.js";
import { startDocCompactionLoop } from "./doc-compactor.js";
import { startOutboxRelayLoop } from "./outbox-relay.js";
import { startWikiStaleLoop } from "./wiki-stale.js";
import {
  createSearchIndexerPoolFromEnv,
  resolveSearchIndexerShardConfig,
  startSearchIndexerLoop,
} from "./search-indexer.js";

assertProductionSecurityConfig("worker");

const logger = createLogger("nexushub-worker");
const telemetry = initTelemetry("nexushub-worker");
const metrics = createServiceMetrics("nexushub-worker");

const workerPool = createWorkerPoolFromEnv();
const searchIndexerPool = createSearchIndexerPoolFromEnv();
const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT ?? 6382);
const redisPassword = process.env.REDIS_PASSWORD || undefined;
const redisPub = new Redis({
  host: redisHost,
  port: redisPort,
  password: redisPassword,
  lazyConnect: true,
});
const redisSub = new Redis({
  host: redisHost,
  port: redisPort,
  password: redisPassword,
  lazyConnect: true,
});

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
  await assertNonBypassRlsConnection(
    searchIndexerPool,
    process.env.PG_SEARCH_INDEXER_USER ?? "search_indexer_user",
  );
  const created = await ensureFuturePartitions(workerPool, 3);
  logger.info({ partitions: created }, "Verified monthly message partitions");

  const purged = await cleanupExpiredIdempotencyKeys(workerPool, 30, 5000);
  logger.info({ purged }, "Cleaned up expired message idempotency keys");

  await redisPub.connect();
  const relayLoop = await startOutboxRelayLoop({
    workerPool,
    redisPub,
    redisSub,
    tracer: telemetry.tracer,
    logger,
  });
  const docCompactor = startDocCompactionLoop({ workerPool, logger, metrics });
  const wikiStaleLoop = startWikiStaleLoop({ workerPool, logger });

  let searchIndexerLoop: Awaited<ReturnType<typeof startSearchIndexerLoop>> | null = null;
  let searchMeiliClient: MeiliHttpClient | null = null;
  if (process.env.SEARCH_INDEXER_ENABLED !== "false") {
    try {
      const shard = resolveSearchIndexerShardConfig();
      const meiliAuth = await resolveWorkerMeiliIndexerAuth();
      searchMeiliClient = new MeiliHttpClient(meiliAuth.host, meiliAuth.indexerKey);
      searchIndexerLoop = await startSearchIndexerLoop({
        searchIndexerPool,
        meiliClient: searchMeiliClient,
        redisSub,
        logger,
        metrics,
        workerCount: shard.workerCount,
        workerIndex: shard.workerIndex,
      });
      logger.info(
        {
          meiliHost: meiliAuth.host,
          workerCount: shard.workerCount,
          workerIndex: shard.workerIndex,
        },
        "Search indexer loop started",
      );
    } catch (err) {
      logger.error({ err }, "Failed to initialize search indexer loop");
      if (process.env.NODE_ENV === "production") {
        throw err;
      }
    }
  }

  // Bảo trì partition & dọn TTL 30 ngày idempotency keys hàng ngày
  const partTimer = setInterval(
    () => {
      if (running) {
        void ensureFuturePartitions(workerPool, 3).catch((err) => {
          logger.error({ err }, "Partition maintenance failed");
        });
        void cleanupExpiredIdempotencyKeys(workerPool, 30, 5000).catch((err) => {
          logger.error({ err }, "Idempotency TTL cleanup failed");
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
    docCompactor.stop();
    wikiStaleLoop.stop();
    if (searchIndexerLoop) {
      await searchIndexerLoop.stop();
    }
    searchMeiliClient?.close();
    await relayLoop.stop();
    clearInterval(partTimer);
    server.close();
    await redisSub.quit().catch(() => undefined);
    await redisPub.quit().catch(() => undefined);
    await searchIndexerPool.end();
    await workerPool.end();
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

void bootstrap();
