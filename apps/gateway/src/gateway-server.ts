import crypto from "node:crypto";
import http from "node:http";
import { jwtVerify } from "jose";
import type { Redis } from "ioredis";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { WsEnvelopeSchema, type WorkspaceRole } from "@nexushub/shared";
import type { Logger, ServiceMetrics } from "@nexushub/observability";

export interface WsTicketPayload {
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
  sessionId: string;
  tokenExp: number;
}

interface AuthenticatedSocketState {
  ws: WebSocket;
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
  sessionId: string;
  tokenExp: number;
  authenticated: boolean;
  earlyQueue: RawData[];
}

function resolveJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) {
    return new TextEncoder().encode(secret);
  }
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "development" || nodeEnv === "test") {
    return new TextEncoder().encode("nexushub_dev_jwt_secret_minimum_32_bytes_key");
  }
  throw new Error("JWT_SECRET (minimum 32 chars) is required outside development/test");
}

export function createGatewayServer(deps: {
  redis: Redis;
  redisSub: Redis;
  metrics: ServiceMetrics;
  logger: Logger;
  allowedOrigins?: string[];
  expiryGraceSeconds?: number;
}) {
  const secretKey = resolveJwtSecret();
  const graceSeconds = deps.expiryGraceSeconds ?? 60;
  const allowedOrigins =
    deps.allowedOrigins ??
    (process.env.ALLOWED_WS_ORIGINS ?? "http://127.0.0.1:3005,http://localhost:3005")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const server = http.createServer(async (req, res) => {
    const path = req.url ?? "/";
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "nexushub-gateway" }));
      return;
    }
    if (path === "/readyz") {
      try {
        const pong = await deps.redis.ping();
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
      res.end(await deps.metrics.registry.metrics());
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  const connections = new Set<AuthenticatedSocketState>();
  const subscribedCtrlTopics = new Set<string>();

  async function ensureCtrlTopicSubscribed(workspaceId: string): Promise<void> {
    const topic = `ws:${workspaceId}:ctrl`;
    if (subscribedCtrlTopics.has(topic)) return;
    subscribedCtrlTopics.add(topic);
    await deps.redisSub.subscribe(topic);
  }

  deps.redisSub.on("message", (_channel, message) => {
    try {
      const parsed = JSON.parse(message) as {
        type?: string;
        payload?: { reason?: string; workspaceId?: string; userId?: string };
      };
      if (parsed.type === "ctrl:revoke" && parsed.payload?.workspaceId && parsed.payload.userId) {
        for (const conn of connections) {
          if (
            conn.workspaceId === parsed.payload.workspaceId &&
            conn.userId === parsed.payload.userId
          ) {
            if (conn.ws.readyState === conn.ws.OPEN) {
              conn.ws.send(JSON.stringify(parsed));
              conn.ws.close(4001, parsed.payload.reason ?? "USER_REVOKED");
            }
          }
        }
      }
    } catch {
      // Bỏ qua thông điệp điều khiển không hợp lệ
    }
  });

  async function handleFrame(conn: AuthenticatedSocketState, raw: RawData): Promise<void> {
    let jsonObj: unknown;
    try {
      const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
      jsonObj = JSON.parse(text);
    } catch {
      conn.ws.send(
        JSON.stringify({
          v: 1,
          type: "ws.error",
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          payload: { code: "INVALID_JSON" },
        }),
      );
      return;
    }

    const parsed = WsEnvelopeSchema.safeParse(jsonObj);
    if (!parsed.success) {
      conn.ws.send(
        JSON.stringify({
          v: 1,
          type: "ws.error",
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          payload: { code: "INVALID_ENVELOPE" },
        }),
      );
      return;
    }

    const env = parsed.data;
    if (env.type === "auth.refresh") {
      const accessToken = env.payload.accessToken;
      if (typeof accessToken !== "string" || accessToken.length === 0) {
        conn.ws.close(4001, "INVALID_REFRESH_TOKEN");
        return;
      }

      try {
        const { payload } = await jwtVerify(accessToken, secretKey, {
          issuer: "nexushub-api",
          audience: "nexushub-api",
          algorithms: ["HS256"],
        });
        if (
          payload.scope !== "workspace" ||
          payload.sub !== conn.userId ||
          payload.workspaceId !== conn.workspaceId ||
          payload.sid !== conn.sessionId ||
          typeof payload.exp !== "number"
        ) {
          conn.ws.close(4001, "AUTH_REFRESH_MISMATCH");
          return;
        }

        const [sessRevoked, userRevoked] = await Promise.all([
          deps.redis.get(`revoked:session:${conn.sessionId}`),
          deps.redis.get(`revoked:user:${conn.workspaceId}:${conn.userId}`),
        ]);
        if (sessRevoked || userRevoked) {
          conn.ws.close(4001, "USER_REVOKED");
          return;
        }

        conn.tokenExp = payload.exp;
        conn.ws.send(
          JSON.stringify({
            v: 1,
            type: "auth.refreshed",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: { exp: payload.exp },
          }),
        );
      } catch {
        conn.ws.close(4001, "AUTH_REFRESH_FAILED");
      }
      return;
    }

    if (env.type === "ws.ping") {
      conn.ws.send(
        JSON.stringify({
          v: 1,
          type: "ws.pong",
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          payload: {},
        }),
      );
    }
  }

  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins.includes(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const validPath = url.pathname === "/ws/chat" || url.pathname.startsWith("/ws/docs/");
    const ticket = url.searchParams.get("ticket");

    if (!validPath || !ticket || ticket.length < 16) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, ticket);
    });
  });

  wss.on("connection", (ws: WebSocket, _req: http.IncomingMessage, ticket: string) => {
    const state: AuthenticatedSocketState = {
      ws,
      userId: "",
      workspaceId: "",
      role: "MEMBER",
      sessionId: "",
      tokenExp: 0,
      authenticated: false,
      earlyQueue: [],
    };

    // Bắt buộc gắn handler đệm frame sớm TRƯỚC khi chạy await kiểm tra ticket qua Redis (ADR-0004 / SPIKE-02)
    ws.on("message", (data) => {
      if (!state.authenticated) {
        state.earlyQueue.push(data);
        return;
      }
      void handleFrame(state, data);
    });

    ws.on("close", () => {
      if (connections.delete(state)) {
        deps.metrics.wsActiveConnections.dec();
      }
    });

    void (async () => {
      try {
        // Tiêu thụ one-time WS ticket nguyên tử bằng GETDEL (dùng đúng 1 lần, TTL 30s)
        const rawTicket = await deps.redis.getdel(`ws:ticket:${ticket}`);
        if (!rawTicket) {
          ws.close(4001, "INVALID_OR_USED_TICKET");
          return;
        }

        const parsed = JSON.parse(rawTicket) as WsTicketPayload;
        const [sessRevoked, userRevoked] = await Promise.all([
          deps.redis.get(`revoked:session:${parsed.sessionId}`),
          deps.redis.get(`revoked:user:${parsed.workspaceId}:${parsed.userId}`),
        ]);
        if (sessRevoked || userRevoked) {
          ws.close(4001, "USER_REVOKED");
          return;
        }

        if (ws.readyState !== ws.OPEN) return;

        state.userId = parsed.userId;
        state.workspaceId = parsed.workspaceId;
        state.role = parsed.role;
        state.sessionId = parsed.sessionId;
        state.tokenExp = parsed.tokenExp;
        state.authenticated = true;

        connections.add(state);
        deps.metrics.wsActiveConnections.inc();
        await ensureCtrlTopicSubscribed(parsed.workspaceId);

        ws.send(
          JSON.stringify({
            v: 1,
            type: "ws.ready",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: {
              userId: parsed.userId,
              workspaceId: parsed.workspaceId,
              role: parsed.role,
              sessionId: parsed.sessionId,
            },
          }),
        );

        while (state.earlyQueue.length > 0) {
          const queued = state.earlyQueue.shift()!;
          await handleFrame(state, queued);
        }
      } catch (err) {
        deps.logger.error({ err }, "WebSocket authentication failed");
        ws.close(4001, "WS_AUTH_ERROR");
      }
    })();
  });

  const expiryTimer = setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const conn of connections) {
      if (nowSec > conn.tokenExp + graceSeconds) {
        conn.ws.close(4002, "TOKEN_EXPIRED");
      }
    }
  }, 5000);

  return {
    server,
    wss,
    close: async () => {
      clearInterval(expiryTimer);
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) {
          client.send(
            JSON.stringify({
              v: 1,
              type: "ws.reconnect_hint",
              id: crypto.randomUUID(),
              ts: new Date().toISOString(),
              payload: { reason: "GATEWAY_SHUTDOWN" },
            }),
          );
          client.close(1001, "GATEWAY_SHUTDOWN");
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
