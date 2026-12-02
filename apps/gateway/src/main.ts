import { Redis } from "ioredis";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { assertProductionSecurityConfig, LARGE_CHANNEL_THRESHOLD } from "@nexushub/shared";
import { createGatewayServer } from "./gateway-server.js";

assertProductionSecurityConfig("gateway");

const logger = createLogger("nexushub-gateway");
const telemetry = initTelemetry("nexushub-gateway");
const metrics = createServiceMetrics("nexushub-gateway");

const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT ?? 6382);
const redisPassword = process.env.REDIS_PASSWORD || undefined;
const redis = new Redis({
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

const port = Number(process.env.GATEWAY_PORT ?? 3101);
const gateway = createGatewayServer({ redis, redisSub, metrics, logger });

async function start(): Promise<void> {
  await Promise.all([redis.connect(), redisSub.connect()]);
  gateway.server.listen(port, "0.0.0.0", () => {
    logger.info(
      { port, largeChannelThreshold: LARGE_CHANNEL_THRESHOLD },
      "NexusHub Realtime Gateway started",
    );
  });
}

void start();

let isShuttingDown = false;
async function shutdown(): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info("Draining NexusHub Gateway");
  await gateway.close();
  await redisSub.quit().catch(() => undefined);
  await redis.quit().catch(() => undefined);
  await telemetry.shutdown();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
