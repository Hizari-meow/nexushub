import http from "node:http";
import { WebSocketServer } from "ws";
import { Redis } from "ioredis";
import { LARGE_CHANNEL_THRESHOLD } from "@nexushub/shared";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";

const logger = createLogger("nexushub-gateway");
const telemetry = initTelemetry("nexushub-gateway");
const metrics = createServiceMetrics("nexushub-gateway");

const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
const redisPort = Number(process.env.REDIS_PORT ?? 6382);
const redis = new Redis({ host: redisHost, port: redisPort, lazyConnect: true });

const port = Number(process.env.GATEWAY_PORT ?? 3101);

const server = http.createServer(async (req, res) => {
  const path = req.url ?? "/";
  if (path === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "nexushub-gateway" }));
    return;
  }
  if (path === "/readyz") {
    try {
      const pong = await redis.ping();
      res.writeHead(pong === "PONG" ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: pong === "PONG" ? "ready" : "degraded" }));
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

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/ws/chat" || url.pathname.startsWith("/ws/docs/")) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
    return;
  }
  socket.destroy();
});

wss.on("connection", (ws) => {
  metrics.wsActiveConnections.inc();
  ws.on("close", () => {
    metrics.wsActiveConnections.dec();
  });
  // GĐ2b sẽ gắn kiểm tra One-Time WS Ticket + Origin; GĐ3/GĐ4 gắn Chat & Yjs handlers
  ws.close(1008, "AUTH_NOT_ENABLED_IN_GD2A");
});

server.listen(port, "0.0.0.0", () => {
  logger.info(
    { port, largeChannelThreshold: LARGE_CHANNEL_THRESHOLD },
    "NexusHub Realtime Gateway started",
  );
});

async function shutdown(): Promise<void> {
  logger.info("Draining NexusHub Gateway");
  for (const client of wss.clients) {
    client.close(1001, "GATEWAY_DRAIN");
  }
  wss.close();
  server.close();
  await redis.quit().catch(() => undefined);
  await telemetry.shutdown();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
