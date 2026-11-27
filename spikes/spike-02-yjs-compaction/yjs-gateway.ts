import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { Redis } from "ioredis";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

const GW_ID = process.env.GW_ID ?? "yjs-gw-1";
const PORT = Number(process.env.GW_PORT ?? 14101);
const API_URL = process.env.DOC_API_URL ?? "http://127.0.0.1:13002";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const DEBOUNCE_MS = Number(process.env.DEBOUNCE_MS ?? 400);

const MSG_SYNC = 0;
const MSG_REVOKED = 99;

const redisPub = new Redis(REDIS_URL);
const redisSub = new Redis(REDIS_URL);
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });

interface PeerConn {
  ws: WebSocket;
  userId: string;
  workspaceId: string;
  docId: string;
  role: string;
}

interface RoomState {
  workspaceId: string;
  docId: string;
  ydoc: Y.Doc;
  peers: Set<PeerConn>;
  pendingUpdates: Uint8Array[];
  flushTimer: NodeJS.Timeout | null;
}

const rooms = new Map<string, RoomState>();
const loadingRooms = new Map<string, Promise<RoomState>>();

function callApi(path: string, method: string, body?: unknown): Promise<{ status: number; data: unknown }> {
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

async function flushRoom(room: RoomState): Promise<void> {
  if (room.flushTimer) {
    clearTimeout(room.flushTimer);
    room.flushTimer = null;
  }
  if (room.pendingUpdates.length === 0) return;
  const batch = room.pendingUpdates.splice(0, room.pendingUpdates.length);
  const merged = Y.mergeUpdates(batch);
  await callApi(`/internal/v1/docs/${room.docId}/yjs-updates`, "POST", {
    workspaceId: room.workspaceId,
    updateBase64: Buffer.from(merged).toString("base64"),
  });
}

function scheduleFlush(room: RoomState): void {
  if (room.flushTimer) clearTimeout(room.flushTimer);
  room.flushTimer = setTimeout(() => {
    void flushRoom(room);
  }, DEBOUNCE_MS);
}

async function getOrLoadRoom(workspaceId: string, docId: string): Promise<RoomState> {
  const existing = rooms.get(docId);
  if (existing) return existing;

  const inflight = loadingRooms.get(docId);
  if (inflight) return inflight;

  const p = (async (): Promise<RoomState> => {
    const ydoc = new Y.Doc();
    // Subscribe Redis Pub/Sub TRƯỚC khi đọc DB + gửi SyncStep1 sang các Gateway khác để không bỏ lỡ update in-flight
    await redisSub.subscribe(`doc:${docId}`);

    const stateRes = await callApi(`/internal/v1/docs/${docId}/state?workspaceId=${workspaceId}`, "GET");
    const stateData = stateRes.data as { stateBase64?: string };
    if (stateData.stateBase64) {
      const buf = new Uint8Array(Buffer.from(stateData.stateBase64, "base64"));
      if (buf.length > 0) Y.applyUpdate(ydoc, buf, "db_init");
    }

    const room: RoomState = { workspaceId, docId, ydoc, peers: new Set(), pendingUpdates: [], flushTimer: null };
    rooms.set(docId, room);

    // Yêu cầu các Gateway khác cùng mở docId gửi lại state mới nhất (bù khoảng trễ 400ms chưa flush DB)
    const sv = Y.encodeStateVector(ydoc);
    await redisPub.publish(
      `doc:${docId}`,
      JSON.stringify({ originGw: GW_ID, kind: "gw_sync_step1", svBase64: Buffer.from(sv).toString("base64") }),
    );

    // Khi room nhận update từ client local (không phải từ Redis relay), đẩy sang Redis relay & debounce flush DB
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "redis_relay" || origin === "db_init") return;
      const r = rooms.get(docId);
      if (!r) return;

      // Broadcast to local peers on this gateway
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      const frame = encoding.toUint8Array(enc);
      for (const peer of r.peers) {
        if (peer.ws.readyState === WebSocket.OPEN && peer !== origin) {
          peer.ws.send(frame);
        }
      }

      // Relay to other gateways via Redis Pub/Sub
      void redisPub.publish(
        `doc:${docId}`,
        JSON.stringify({ originGw: GW_ID, kind: "update", updateBase64: Buffer.from(update).toString("base64") }),
      );

      // Debounced batch DB persistence (chỉ gateway nhận gốc từ client flush xuống DB)
      r.pendingUpdates.push(update);
      scheduleFlush(r);
    });

    return room;
  })();

  loadingRooms.set(docId, p);
  try {
    return await p;
  } finally {
    loadingRooms.delete(docId);
  }
}

await redisSub.subscribe("ctrl:revoke");
redisSub.on("message", (channel, raw) => {
  if (channel === "ctrl:revoke") {
    const ev = JSON.parse(raw) as {
      kind: string;
      workspaceId: string;
      docId: string;
      userId: string;
      newRole: string;
      revokedAtMs: number;
    };
    if (ev.kind !== "DOC_ROLE_CHANGED") return;
    const room = rooms.get(ev.docId);
    if (!room) return;
    for (const p of room.peers) {
      if (p.userId === ev.userId && p.workspaceId === ev.workspaceId) {
        p.role = ev.newRole;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_REVOKED);
        encoding.writeVarString(enc, JSON.stringify({ newRole: ev.newRole, revokedAtMs: ev.revokedAtMs }));
        if (p.ws.readyState === WebSocket.OPEN) {
          p.ws.send(encoding.toUint8Array(enc));
          if (ev.newRole === "NONE") p.ws.close(4003, "FORBIDDEN");
        }
      }
    }
    return;
  }

  if (channel.startsWith("doc:")) {
    const docId = channel.slice(4);
    const room = rooms.get(docId);
    if (!room) return;
    const msg = JSON.parse(raw) as { originGw: string; kind?: string; svBase64?: string; updateBase64?: string };
    if (msg.originGw === GW_ID) return; // Tránh tự nhận lại của chính mình

    if (msg.kind === "gw_sync_step1" && msg.svBase64) {
      const sv = new Uint8Array(Buffer.from(msg.svBase64, "base64"));
      const diff = Y.encodeStateAsUpdate(room.ydoc, sv);
      if (diff.length > 2) {
        void redisPub.publish(
          `doc:${docId}`,
          JSON.stringify({ originGw: GW_ID, kind: "update", updateBase64: Buffer.from(diff).toString("base64") }),
        );
      }
      return;
    }

    if (!msg.updateBase64) return;
    const update = new Uint8Array(Buffer.from(msg.updateBase64, "base64"));
    Y.applyUpdate(room.ydoc, update, "redis_relay");

    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    const frame = encoding.toUint8Array(enc);
    for (const p of room.peers) {
      if (p.ws.readyState === WebSocket.OPEN) {
        p.ws.send(frame);
      }
    }
  }
});

const server = http.createServer((_req, res) => {
  res.writeHead(200);
  res.end("ok");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws, req) => {
  // Đệm các frame đến sớm trong lúc chờ await kiểm tra ACL & load room
  const earlyQueue: Buffer[] = [];
  let readyHandler: ((data: Buffer) => void) | null = null;
  ws.on("message", (data: Buffer) => {
    if (readyHandler) {
      readyHandler(data);
    } else {
      earlyQueue.push(data);
    }
  });

  void (async () => {
    try {
      const u = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
      const docId = u.pathname.split("/").pop() ?? "";
      const workspaceId = u.searchParams.get("workspaceId") ?? "";
      const userId = u.searchParams.get("userId") ?? "";

      const acl = await callApi(
        `/internal/v1/acl/check?workspaceId=${workspaceId}&docId=${docId}&userId=${userId}`,
        "GET",
      );
      const role = (acl.data as { role: string }).role;
      if (role === "NONE") {
        ws.close(4003, "FORBIDDEN");
        return;
      }

      const room = await getOrLoadRoom(workspaceId, docId);
      const peer: PeerConn = { ws, userId, workspaceId, docId, role };
      room.peers.add(peer);

      const handleData = (data: Buffer) => {
        const dec = decoding.createDecoder(new Uint8Array(data));
        const msgType = decoding.readVarUint(dec);
        if (msgType !== MSG_SYNC) return;

        const syncSubType = decoding.peekVarUint(dec);
        if (
          (syncSubType === syncProtocol.messageYjsSyncStep2 || syncSubType === syncProtocol.messageYjsUpdate) &&
          peer.role !== "EDITOR"
        ) {
          ws.close(4003, "FORBIDDEN_WRITE");
          return;
        }

        const replyEnc = encoding.createEncoder();
        encoding.writeVarUint(replyEnc, MSG_SYNC);
        syncProtocol.readSyncMessage(dec, replyEnc, room.ydoc, peer);
        if (encoding.length(replyEnc) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(replyEnc));
        }
      };

      readyHandler = handleData;
      while (earlyQueue.length > 0) {
        const queued = earlyQueue.shift();
        if (queued) handleData(queued);
      }

      // Gửi SyncStep1 ngay khi kết nối
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, room.ydoc);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encoding.toUint8Array(enc));
      }

      ws.on("close", () => {
        room.peers.delete(peer);
        if (room.peers.size === 0) {
          void flushRoom(room);
        }
      });
    } catch {
      ws.close(1011, "INTERNAL_ERROR");
    }
  })();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[${GW_ID}] listening on ws://127.0.0.1:${PORT} (debounce=${DEBOUNCE_MS}ms)`);
});

process.on("SIGTERM", async () => {
  for (const r of rooms.values()) {
    await flushRoom(r);
  }
  wss.close();
  server.close();
  await redisSub.quit();
  await redisPub.quit();
  process.exit(0);
});
