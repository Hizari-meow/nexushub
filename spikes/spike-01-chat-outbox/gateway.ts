import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { Redis } from "ioredis";

const GW_ID = process.env.GW_ID ?? "gw-1";
const PORT = Number(process.env.GW_PORT ?? 14001);
const API_URL = process.env.API_URL ?? "http://127.0.0.1:13001";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 150);

const redisSub = new Redis(REDIS_URL);
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

interface ClientState {
  ws: WebSocket;
  channels: Set<string>;
}

const clients = new Set<ClientState>();
const channelSubs = new Map<string, number>();

async function ensureChannelSub(channelId: string): Promise<void> {
  const prev = channelSubs.get(channelId) ?? 0;
  channelSubs.set(channelId, prev + 1);
  if (prev === 0) {
    await redisSub.subscribe(`ch:${channelId}`);
  }
}

async function releaseChannelSub(channelId: string): Promise<void> {
  const prev = channelSubs.get(channelId) ?? 0;
  if (prev <= 1) {
    channelSubs.delete(channelId);
    await redisSub.unsubscribe(`ch:${channelId}`);
  } else {
    channelSubs.set(channelId, prev - 1);
  }
}

redisSub.on("message", (topic, raw) => {
  if (!topic.startsWith("ch:")) return;
  const channelId = topic.slice(3);
  for (const c of clients) {
    if (c.channels.has(channelId) && c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(raw);
    }
  }
});

function callInternalApi(path: string, method: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const u = new URL(path, API_URL);
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method,
        agent: keepAliveAgent,
        headers: payload
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 500, data: text ? JSON.parse(text) : {} });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const server = http.createServer((_req, res) => {
  res.writeHead(200);
  res.end("ok");
});

const wss = new WebSocketServer({ server, path: "/ws/chat" });

wss.on("connection", (ws) => {
  const state: ClientState = { ws, channels: new Set() };
  clients.add(state);

  ws.on("message", async (raw) => {
    try {
      const frame = JSON.parse(raw.toString("utf8")) as {
        type: string;
        payload: Record<string, unknown>;
      };

      if (frame.type === "channel.subscribe") {
        const channelId = String(frame.payload.channelId);
        if (!state.channels.has(channelId)) {
          state.channels.add(channelId);
          await ensureChannelSub(channelId);
        }
        ws.send(JSON.stringify({ type: "channel.subscribed", channelId, gwId: GW_ID }));
        return;
      }

      if (frame.type === "chat.send") {
        const apiRes = await callInternalApi("/internal/v1/chat/messages", "POST", frame.payload);
        const ackData = apiRes.data as { messageId: string; seq: number; status: string };

        // Điểm chèn lỗi có kiểm soát cho Kịch bản B:
        // Giết Gateway NGAY SAU KHI API đã commit DB thành công (trước khi trả chat.ack cho client)!
        if (frame.payload.killAfterCommit === true) {
          console.error(`[${GW_ID}] FAULT_INJECTION: killing self right after API commit (seq=${ackData.seq})`);
          process.kill(process.pid, "SIGKILL");
          return;
        }

        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "chat.ack",
              channelId: frame.payload.channelId,
              clientMessageId: frame.payload.clientMessageId,
              messageId: ackData.messageId,
              seq: ackData.seq,
              status: ackData.status,
              gwId: GW_ID,
            }),
          );
        }
      }
    } catch (err) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "ws.error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
  });

  ws.on("close", () => {
    clients.delete(state);
    for (const ch of state.channels) {
      void releaseChannelSub(ch);
    }
  });
});

// Heartbeat kèm last_seq của từng kênh đang mở để phát hiện mất tin khi kênh im ắng
const hbTimer = setInterval(async () => {
  if (clients.size === 0) return;
  const activeChannels = new Set<string>();
  for (const c of clients) {
    for (const ch of c.channels) activeChannels.add(ch);
  }
  const seqMap: Record<string, number> = {};
  for (const ch of activeChannels) {
    try {
      const r = await callInternalApi(`/channels/${ch}/last-seq`, "GET");
      seqMap[ch] = (r.data as { lastSeq: number }).lastSeq;
    } catch {
      // ignore transient heartbeat lookup failure
    }
  }
  for (const c of clients) {
    if (c.ws.readyState !== WebSocket.OPEN) continue;
    const clientSeqs: Record<string, number> = {};
    for (const ch of c.channels) {
      if (seqMap[ch] !== undefined) clientSeqs[ch] = seqMap[ch];
    }
    c.ws.send(JSON.stringify({ type: "ws.heartbeat", channelSeqs: clientSeqs, gwId: GW_ID }));
  }
}, HEARTBEAT_MS);

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[${GW_ID}] listening on ws://127.0.0.1:${PORT}/ws/chat (hb=${HEARTBEAT_MS}ms)`);
});

process.on("SIGTERM", async () => {
  clearInterval(hbTimer);
  wss.close();
  server.close();
  await redisSub.quit();
  process.exit(0);
});
