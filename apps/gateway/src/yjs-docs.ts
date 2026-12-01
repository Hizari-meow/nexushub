import crypto from "node:crypto";
import type { RawData, WebSocket } from "ws";
import type { Redis } from "ioredis";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import {
  AWARENESS_RATE_LIMIT_MAX,
  AWARENESS_RATE_LIMIT_WINDOW_SEC,
  DOC_RATE_LIMIT_MAX,
  DOC_RATE_LIMIT_WINDOW_SEC,
  DOC_ROOM_IDLE_TTL_MS,
  findUnsafeYjsUpdateReason,
  MAX_AWARENESS_FRAME_BYTES,
  MAX_DOC_ROOMS_PER_GATEWAY,
  MAX_DOC_STATE_BYTES,
  MAX_YJS_FRAME_BYTES,
  YJS_BATCH_DEBOUNCE_MS,
  type DocRole,
  type WorkspaceRole,
} from "@nexushub/shared";
import type { Logger } from "@nexushub/observability";

export const DOC_MSG_SYNC = 0;
export const DOC_MSG_AWARENESS = 1;
export const DOC_MSG_ACK = 2;
export const DOC_MSG_FLUSH = 3;
export const DOC_MSG_CTRL = 99;

export interface DocPeerConn {
  ws: WebSocket;
  userId: string;
  displayName: string;
  workspaceId: string;
  wsRole: WorkspaceRole;
  docId: string;
  role: DocRole;
  pendingSendCount: number;
  slowClosed: boolean;
  awarenessClientIds: Set<number>;
}

interface DocRoomState {
  key: string;
  workspaceId: string;
  docId: string;
  ydoc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  peers: Set<DocPeerConn>;
  pendingUpdates: Uint8Array[];
  pendingBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
  redisTopic: string;
  idleEvictTimer: ReturnType<typeof setTimeout> | null;
}

export function createYjsDocsManager(deps: {
  gwId?: string;
  redis: Redis;
  redisSub: Redis;
  logger: Logger;
  internalApiUrl: string;
  internalSecret: string;
  debounceMs?: number;
  maxBufferedBytes: number;
  maxPendingFrames: number;
  maxFrameBytes?: number;
  maxDocStateBytes?: number;
  maxRooms?: number;
  idleEvictTtlMs?: number;
  maxAwarenessBytes?: number;
  rateLimitMax?: number;
  rateLimitWindowSec?: number;
  awarenessRateLimitMax?: number;
  awarenessRateLimitWindowSec?: number;
}) {
  const gwId = deps.gwId ?? `gw-${crypto.randomUUID().slice(0, 8)}`;
  const debounceMs =
    deps.debounceMs ?? Number(process.env.YJS_BATCH_DEBOUNCE_MS ?? YJS_BATCH_DEBOUNCE_MS);
  const maxFrameBytes =
    deps.maxFrameBytes ?? Number(process.env.YJS_MAX_FRAME_BYTES ?? MAX_YJS_FRAME_BYTES);
  const maxDocStateBytes =
    deps.maxDocStateBytes ?? Number(process.env.YJS_MAX_DOC_BYTES ?? MAX_DOC_STATE_BYTES);
  const maxRooms =
    deps.maxRooms ?? Number(process.env.YJS_MAX_ROOMS_PER_GATEWAY ?? MAX_DOC_ROOMS_PER_GATEWAY);
  const idleEvictTtlMs =
    deps.idleEvictTtlMs ?? Number(process.env.YJS_ROOM_IDLE_TTL_MS ?? DOC_ROOM_IDLE_TTL_MS);
  const maxAwarenessBytes =
    deps.maxAwarenessBytes ??
    Number(process.env.YJS_MAX_AWARENESS_BYTES ?? MAX_AWARENESS_FRAME_BYTES);
  const rooms = new Map<string, DocRoomState>();
  const loadingRooms = new Map<string, Promise<DocRoomState>>();
  const subscribedDocTopics = new Set<string>();
  const localRateFallback = new Map<string, { count: number; expiresAtMs: number }>();
  let crashed = false;

  function roomKeyFor(workspaceId: string, docId: string): string {
    return `${workspaceId}:${docId}`;
  }

  function docTopicFor(workspaceId: string, docId: string): string {
    return `ws:${workspaceId}:doc:${docId}`;
  }

  function sendBinaryWithBackpressure(
    peer: DocPeerConn,
    room: DocRoomState,
    data: Uint8Array,
  ): boolean {
    if (peer.slowClosed || peer.ws.readyState !== peer.ws.OPEN) return false;
    const buffered = peer.ws.bufferedAmount;
    if (
      buffered > deps.maxBufferedBytes ||
      (buffered > 0 && peer.pendingSendCount >= deps.maxPendingFrames)
    ) {
      peer.slowClosed = true;
      room.peers.delete(peer);
      deps.logger.warn(
        { docId: room.docId, userId: peer.userId, bufferedAmount: buffered },
        "Closing slow Yjs WebSocket consumer due to backpressure",
      );
      peer.ws.close(4008, "SLOW_CONSUMER");
      setTimeout(() => {
        if (peer.ws.readyState !== peer.ws.CLOSED) peer.ws.terminate();
      }, 100).unref();
      return false;
    }
    peer.pendingSendCount += 1;
    peer.ws.send(data, () => {
      peer.pendingSendCount = Math.max(0, peer.pendingSendCount - 1);
    });
    return true;
  }

  function buildCtrlFrame(payload: Record<string, unknown>): Uint8Array {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, DOC_MSG_CTRL);
    encoding.writeVarString(enc, JSON.stringify(payload));
    return encoding.toUint8Array(enc);
  }

  async function consumeYjsRateLimit(
    kind: "upd" | "awr",
    docId: string,
    userId: string,
    max: number,
    windowSec: number,
  ): Promise<boolean> {
    const key = `rl:yjs:${kind}:${docId}:${userId}`;
    try {
      const n = await deps.redis.incr(key);
      if (n === 1) await deps.redis.expire(key, windowSec);
      return n <= max;
    } catch {
      const now = Date.now();
      const existing = localRateFallback.get(key);
      if (!existing || existing.expiresAtMs <= now) {
        if (localRateFallback.size >= 5000) {
          const oldest = localRateFallback.keys().next().value;
          if (oldest !== undefined) localRateFallback.delete(oldest);
        }
        localRateFallback.set(key, { count: 1, expiresAtMs: now + windowSec * 1000 });
        return true;
      }
      existing.count += 1;
      return existing.count <= Math.max(5, Math.floor(max / 2));
    }
  }

  async function flushRoom(room: DocRoomState): Promise<void> {
    if (room.flushTimer) {
      clearTimeout(room.flushTimer);
      room.flushTimer = null;
    }
    if (room.flushing) {
      await room.flushing;
      if (room.pendingUpdates.length === 0) return;
    }
    if (room.pendingUpdates.length === 0) return;

    const batch = room.pendingUpdates.splice(0, room.pendingUpdates.length);
    room.pendingBytes = 0;
    const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);

    const run = (async () => {
      const res = await fetch(
        `${deps.internalApiUrl}/internal/v1/docs/${encodeURIComponent(room.docId)}/yjs-updates`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": deps.internalSecret,
          },
          body: JSON.stringify({
            workspaceId: room.workspaceId,
            updateBase64: Buffer.from(merged).toString("base64"),
          }),
        },
      );
      if (!res.ok) {
        // Phục hồi batch vào đầu hàng đợi để không mất update nếu API tạm lỗi
        room.pendingUpdates.unshift(merged);
        room.pendingBytes += merged.byteLength;
        throw new Error(`Persist yjs batch failed: ${res.status}`);
      }
    })();

    room.flushing = run;
    try {
      await run;
    } finally {
      room.flushing = null;
    }
  }

  function scheduleFlush(room: DocRoomState): void {
    if (room.pendingUpdates.length >= 50 || room.pendingBytes >= 256 * 1024) {
      void flushRoom(room).catch((err) => {
        deps.logger.error({ err, docId: room.docId }, "Immediate doc room flush failed");
      });
      return;
    }
    if (room.flushTimer) clearTimeout(room.flushTimer);
    room.flushTimer = setTimeout(() => {
      void flushRoom(room).catch((err) => {
        deps.logger.error({ err, docId: room.docId }, "Debounced doc room flush failed");
      });
    }, debounceMs);
  }

  function scheduleRoomEvictionIfEmpty(room: DocRoomState): void {
    if (room.peers.size > 0) return;
    if (room.idleEvictTimer) clearTimeout(room.idleEvictTimer);
    room.idleEvictTimer = setTimeout(() => {
      if (room.peers.size > 0) return;
      void (async () => {
        try {
          await flushRoom(room);
        } catch (err) {
          deps.logger.error(
            { err, docId: room.docId },
            "Flush failed before idle room eviction; keeping room",
          );
          return;
        }
        if (room.peers.size > 0 || room.pendingUpdates.length > 0) return;
        rooms.delete(room.key);
        if (subscribedDocTopics.delete(room.redisTopic)) {
          await deps.redisSub.unsubscribe(room.redisTopic).catch(() => undefined);
        }
        room.awareness.destroy();
        room.ydoc.destroy();
      })();
    }, idleEvictTtlMs);
    room.idleEvictTimer.unref();
  }

  async function getOrLoadRoom(workspaceId: string, docId: string): Promise<DocRoomState> {
    const key = roomKeyFor(workspaceId, docId);
    const existing = rooms.get(key);
    if (existing) {
      if (existing.idleEvictTimer) {
        clearTimeout(existing.idleEvictTimer);
        existing.idleEvictTimer = null;
      }
      return existing;
    }

    const inflight = loadingRooms.get(key);
    if (inflight) return inflight;

    if (rooms.size + loadingRooms.size >= maxRooms) {
      throw new Error("ROOM_LIMIT_EXCEEDED");
    }

    const loadPromise = (async (): Promise<DocRoomState> => {
      const ydoc = new Y.Doc();
      const awareness = new awarenessProtocol.Awareness(ydoc);
      const redisTopic = docTopicFor(workspaceId, docId);

      // Bắt buộc subscribe Redis TRƯỚC khi đọc snapshot/updates từ PostgreSQL (SPIKE-02 / ADR-0004)
      if (!subscribedDocTopics.has(redisTopic)) {
        subscribedDocTopics.add(redisTopic);
        await deps.redisSub.subscribe(redisTopic);
      }

      const stateRes = await fetch(
        `${deps.internalApiUrl}/internal/v1/docs/${encodeURIComponent(docId)}/state?workspaceId=${encodeURIComponent(workspaceId)}`,
        { headers: { "x-internal-secret": deps.internalSecret } },
      );
      if (!stateRes.ok) {
        if (subscribedDocTopics.delete(redisTopic)) {
          await deps.redisSub.unsubscribe(redisTopic).catch(() => undefined);
        }
        throw new Error(`Failed loading doc state (${stateRes.status})`);
      }
      const stateData = (await stateRes.json()) as { stateBase64?: string };
      if (stateData.stateBase64) {
        const buf = new Uint8Array(Buffer.from(stateData.stateBase64, "base64"));
        if (buf.length > 0) {
          Y.applyUpdate(ydoc, buf, "db_init");
        }
      }

      const room: DocRoomState = {
        key,
        workspaceId,
        docId,
        ydoc,
        awareness,
        peers: new Set(),
        pendingUpdates: [],
        pendingBytes: 0,
        flushTimer: null,
        flushing: null,
        redisTopic,
        idleEvictTimer: null,
      };
      rooms.set(key, room);

      // Phát gw_sync_step1 qua Redis để các Gateway khác đang giữ update trong buffer 400ms đẩy bù
      const sv = Y.encodeStateVector(ydoc);
      await deps.redis
        .publish(
          redisTopic,
          JSON.stringify({
            originGw: gwId,
            kind: "gw_sync_step1",
            svBase64: Buffer.from(sv).toString("base64"),
          }),
        )
        .catch(() => undefined);

      ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === "redis_relay" || origin === "db_init") return;
        const r = rooms.get(key);
        if (!r) return;

        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, DOC_MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        const frame = encoding.toUint8Array(enc);
        for (const p of r.peers) {
          if (p !== origin) {
            sendBinaryWithBackpressure(p, r, frame);
          }
        }

        void deps.redis
          .publish(
            redisTopic,
            JSON.stringify({
              originGw: gwId,
              kind: "update",
              updateBase64: Buffer.from(update).toString("base64"),
            }),
          )
          .catch(() => undefined);

        r.pendingUpdates.push(update);
        r.pendingBytes += update.byteLength;
        scheduleFlush(r);
      });

      return room;
    })();

    loadingRooms.set(key, loadPromise);
    try {
      return await loadPromise;
    } finally {
      loadingRooms.delete(key);
    }
  }

  function handleRedisDocMessage(redisChannel: string, rawMessage: string): void {
    // topic format: ws:{wsId}:doc:{docId}
    const parts = redisChannel.split(":");
    const wsId = parts[1];
    const docId = parts[3];
    if (!wsId || !docId) return;
    const room = rooms.get(roomKeyFor(wsId, docId));
    if (!room) return;

    let msg: {
      originGw: string;
      kind?: string;
      svBase64?: string;
      updateBase64?: string;
      payloadBase64?: string;
    };
    try {
      msg = JSON.parse(rawMessage);
    } catch {
      return;
    }
    if (msg.originGw === gwId) return;

    if (msg.kind === "gw_sync_step1" && msg.svBase64) {
      const sv = new Uint8Array(Buffer.from(msg.svBase64, "base64"));
      const diff = Y.encodeStateAsUpdate(room.ydoc, sv);
      if (diff.byteLength > 2) {
        void deps.redis
          .publish(
            room.redisTopic,
            JSON.stringify({
              originGw: gwId,
              kind: "update",
              updateBase64: Buffer.from(diff).toString("base64"),
            }),
          )
          .catch(() => undefined);
      }
      return;
    }

    if (msg.kind === "awareness" && msg.payloadBase64) {
      const awarenessUpdate = new Uint8Array(Buffer.from(msg.payloadBase64, "base64"));
      awarenessProtocol.applyAwarenessUpdate(room.awareness, awarenessUpdate, "redis_relay");
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, DOC_MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, awarenessUpdate);
      const frame = encoding.toUint8Array(enc);
      for (const p of room.peers) {
        sendBinaryWithBackpressure(p, room, frame);
      }
      return;
    }

    if (msg.kind === "update" && msg.updateBase64) {
      const update = new Uint8Array(Buffer.from(msg.updateBase64, "base64"));
      if (update.byteLength === 0) return;
      Y.applyUpdate(room.ydoc, update, "redis_relay");

      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, DOC_MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      const frame = encoding.toUint8Array(enc);
      for (const p of room.peers) {
        sendBinaryWithBackpressure(p, room, frame);
      }
    }
  }

  function applyRoleChangeToRoom(
    room: DocRoomState,
    userId: string,
    newRole: DocRole,
    reason: string,
  ): void {
    const revokedAtMs = Date.now();
    for (const p of Array.from(room.peers)) {
      if (p.userId !== userId) continue;
      p.role = newRole;
      const ctrlFrame = buildCtrlFrame({
        kind: reason,
        docId: room.docId,
        newRole,
        revokedAtMs,
      });
      if (p.ws.readyState === p.ws.OPEN) {
        p.ws.send(ctrlFrame);
        if (newRole === "NONE") {
          room.peers.delete(p);
          p.ws.close(4003, "DOC_ACCESS_REVOKED");
          scheduleRoomEvictionIfEmpty(room);
        }
      }
    }
  }

  function handleControlRevoke(payload: {
    reason?: string;
    kind?: string;
    workspaceId?: string;
    docId?: string;
    userId?: string;
    newRole?: DocRole;
  }): void {
    if (!payload.workspaceId || !payload.userId) return;
    if (
      payload.kind === "DOC_ROLE_CHANGED" ||
      payload.kind === "DOC_ACCESS_REVOKED" ||
      payload.reason === "DOC_ROLE_CHANGED" ||
      payload.reason === "DOC_ACCESS_REVOKED"
    ) {
      if (!payload.docId) return;
      const room = rooms.get(roomKeyFor(payload.workspaceId, payload.docId));
      if (!room) return;
      applyRoleChangeToRoom(
        room,
        payload.userId,
        payload.newRole ?? "NONE",
        payload.kind ?? payload.reason ?? "DOC_ROLE_CHANGED",
      );
      return;
    }

    if (payload.reason === "USER_REVOKED" || payload.reason === "WORKSPACE_ACCESS_REVOKED") {
      for (const room of rooms.values()) {
        if (room.workspaceId === payload.workspaceId) {
          applyRoleChangeToRoom(room, payload.userId, "NONE", "DOC_ACCESS_REVOKED");
        }
      }
    }
  }

  async function revalidateAllPeers(): Promise<void> {
    const byWs = new Map<string, Map<string, Set<string>>>();
    for (const room of rooms.values()) {
      for (const p of room.peers) {
        if (p.ws.readyState !== p.ws.OPEN) continue;
        let users = byWs.get(room.workspaceId);
        if (!users) {
          users = new Map();
          byWs.set(room.workspaceId, users);
        }
        let docs = users.get(p.userId);
        if (!docs) {
          docs = new Set();
          users.set(p.userId, docs);
        }
        docs.add(room.docId);
      }
    }

    for (const [wsId, usersMap] of byWs.entries()) {
      try {
        const checks = Array.from(usersMap.entries()).map(([userId, docSet]) => ({
          userId,
          docIds: Array.from(docSet),
        }));
        const res = await fetch(
          `${deps.internalApiUrl}/internal/v1/docs/subscriptions/revalidate`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-internal-secret": deps.internalSecret,
            },
            body: JSON.stringify({ workspaceId: wsId, checks }),
          },
        );
        if (!res.ok) continue;
        const data = (await res.json()) as {
          rolesByUserDoc?: Record<string, Record<string, DocRole>>;
        };
        const rolesByUserDoc = data.rolesByUserDoc ?? {};
        for (const room of rooms.values()) {
          if (room.workspaceId !== wsId) continue;
          for (const p of Array.from(room.peers)) {
            const latestRole = rolesByUserDoc[p.userId]?.[room.docId];
            if (!latestRole) continue;
            if (latestRole !== p.role) {
              applyRoleChangeToRoom(
                room,
                p.userId,
                latestRole,
                latestRole === "NONE" ? "DOC_ACCESS_REVOKED" : "DOC_ROLE_CHANGED",
              );
            }
          }
        }
      } catch (err) {
        deps.logger.warn({ err, workspaceId: wsId }, "Failed periodic doc ACL revalidation");
      }
    }
  }

  async function handleAuthenticatedConnection(opts: {
    ws: WebSocket;
    docId: string;
    userId: string;
    workspaceId: string;
    wsRole: WorkspaceRole;
    earlyQueue: RawData[];
    bindLiveHandler: (handler: (data: RawData) => void) => void;
  }): Promise<void> {
    const aclRes = await fetch(
      `${deps.internalApiUrl}/internal/v1/docs/${encodeURIComponent(opts.docId)}/acl?workspaceId=${encodeURIComponent(opts.workspaceId)}&userId=${encodeURIComponent(opts.userId)}&wsRole=${encodeURIComponent(opts.wsRole)}`,
      { headers: { "x-internal-secret": deps.internalSecret } },
    );
    if (!aclRes.ok) {
      opts.ws.close(4003, "FORBIDDEN");
      return;
    }
    const acl = (await aclRes.json()) as { role: DocRole; displayName?: string };
    if (acl.role === "NONE") {
      opts.ws.close(4003, "FORBIDDEN");
      return;
    }

    let room: DocRoomState;
    try {
      room = await getOrLoadRoom(opts.workspaceId, opts.docId);
    } catch (err) {
      if (err instanceof Error && err.message === "ROOM_LIMIT_EXCEEDED") {
        deps.logger.warn(
          { docId: opts.docId, userId: opts.userId, maxRooms },
          "Rejected Yjs connection: Gateway active doc room limit exceeded",
        );
        if (opts.ws.readyState === opts.ws.OPEN) {
          opts.ws.send(
            buildCtrlFrame({ kind: "ROOM_LIMIT_EXCEEDED", docId: opts.docId, maxRooms }),
          );
          opts.ws.close(4013, "ROOM_LIMIT_EXCEEDED");
        }
        return;
      }
      throw err;
    }
    if (opts.ws.readyState !== opts.ws.OPEN) {
      scheduleRoomEvictionIfEmpty(room);
      return;
    }

    const peer: DocPeerConn = {
      ws: opts.ws,
      userId: opts.userId,
      displayName: acl.displayName && acl.displayName.length > 0 ? acl.displayName : "Người dùng",
      workspaceId: opts.workspaceId,
      wsRole: opts.wsRole,
      docId: opts.docId,
      role: acl.role,
      pendingSendCount: 0,
      slowClosed: false,
      awarenessClientIds: new Set(),
    };
    room.peers.add(peer);

    const handleBinaryData = async (raw: RawData) => {
      if (peer.slowClosed || peer.ws.readyState !== peer.ws.OPEN) return;
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw as ArrayBuffer);
      if (buf.byteLength > maxFrameBytes) {
        deps.logger.warn(
          { docId: opts.docId, userId: peer.userId, bytes: buf.byteLength },
          "Rejected oversized Yjs frame",
        );
        peer.ws.send(buildCtrlFrame({ kind: "FRAME_TOO_LARGE", docId: opts.docId }));
        peer.ws.close(4009, "FRAME_TOO_LARGE");
        return;
      }

      try {
        const dec = decoding.createDecoder(new Uint8Array(buf));
        const msgType = decoding.readVarUint(dec);

        if (msgType === DOC_MSG_SYNC) {
          const updMax =
            deps.rateLimitMax ?? Number(process.env.YJS_RATE_LIMIT_MAX ?? DOC_RATE_LIMIT_MAX);
          const updWin =
            deps.rateLimitWindowSec ??
            Number(process.env.YJS_RATE_LIMIT_WINDOW_SEC ?? DOC_RATE_LIMIT_WINDOW_SEC);
          if (!(await consumeYjsRateLimit("upd", opts.docId, peer.userId, updMax, updWin))) {
            peer.ws.send(buildCtrlFrame({ kind: "RATE_LIMITED", docId: opts.docId }));
            return;
          }
          const syncSubType = decoding.peekVarUint(dec);
          let isWriteFrame = syncSubType === syncProtocol.messageYjsUpdate;
          if (syncSubType === syncProtocol.messageYjsSyncStep2) {
            const probe = decoding.createDecoder(new Uint8Array(buf.subarray(dec.pos)));
            decoding.readVarUint(probe); // syncSubType
            const payload = decoding.readVarUint8Array(probe);
            if (
              payload.byteLength === 0 ||
              (payload.byteLength === 2 && payload[0] === 0 && payload[1] === 0)
            ) {
              isWriteFrame = false;
            } else {
              // Kiểm tra thực tế xem SyncStep2 có thêm struct mới hoặc xoá mới so với room.ydoc không (tránh chặn nhầm VIEWER gửi lại DeleteSet sẵn có)
              const decoded = Y.decodeUpdate(payload);
              const serverSv = Y.decodeStateVector(Y.encodeStateVector(room.ydoc));
              const hasNewStructs = decoded.structs.some((s) => {
                const sId = (s as { id?: { client: number; clock: number }; length?: number }).id;
                const sLen = (s as { length?: number }).length ?? 0;
                if (!sId) return false;
                return sId.clock + sLen > (serverSv.get(sId.client) ?? 0);
              });
              const serverSnapshot = Y.decodeUpdate(Y.encodeStateAsUpdate(room.ydoc));
              const hasNewDeletes = Array.from(decoded.ds.clients.entries()).some(
                ([client, ranges]) => {
                  const existing = serverSnapshot.ds.clients.get(client);
                  if (!existing) return ranges.length > 0;
                  return ranges.some((item) => {
                    const end = item.clock + item.len;
                    return !existing.some(
                      (ex) => ex.clock <= item.clock && ex.clock + ex.len >= end,
                    );
                  });
                },
              );
              isWriteFrame = hasNewStructs || hasNewDeletes;
            }
          }

          if (isWriteFrame) {
            if (peer.role !== "OWNER" && peer.role !== "EDITOR") {
              deps.logger.warn(
                {
                  event: "doc_write_rejected",
                  workspaceId: peer.workspaceId,
                  docId: opts.docId,
                  userId: peer.userId,
                  role: peer.role,
                },
                "Blocked unauthorized Yjs write attempt from non-editor",
              );
              peer.ws.send(
                buildCtrlFrame({
                  kind: "WRITE_REJECTED",
                  code: "FORBIDDEN_WRITE",
                  docId: opts.docId,
                  role: peer.role,
                }),
              );
              peer.ws.close(4003, "FORBIDDEN_WRITE");
              return;
            }

            const currentSize = Y.encodeStateAsUpdate(room.ydoc).byteLength;
            if (currentSize + buf.byteLength > maxDocStateBytes) {
              peer.ws.send(buildCtrlFrame({ kind: "DOC_SIZE_LIMIT_EXCEEDED", docId: opts.docId }));
              peer.ws.close(4009, "DOC_SIZE_LIMIT_EXCEEDED");
              return;
            }

            // Chặn XSS / node-mark ngoài schema ngay cả khi client Yjs thô gửi trực tiếp không qua TipTap
            const probeUnsafe = decoding.createDecoder(new Uint8Array(buf.subarray(dec.pos)));
            decoding.readVarUint(probeUnsafe);
            const updatePayload = decoding.readVarUint8Array(probeUnsafe);
            const unsafeReason = findUnsafeYjsUpdateReason(Y.decodeUpdate, updatePayload);
            if (unsafeReason) {
              deps.logger.warn(
                {
                  event: "doc_unsafe_crdt_rejected",
                  workspaceId: peer.workspaceId,
                  docId: opts.docId,
                  userId: peer.userId,
                  reason: unsafeReason,
                },
                "Blocked unsafe CRDT payload from raw Yjs client",
              );
              peer.ws.send(
                buildCtrlFrame({
                  kind: "WRITE_REJECTED",
                  code: "UNSAFE_CRDT_PAYLOAD",
                  reason: unsafeReason,
                  docId: opts.docId,
                }),
              );
              peer.ws.close(4003, "UNSAFE_CRDT_PAYLOAD");
              return;
            }
          }

          const replyEnc = encoding.createEncoder();
          encoding.writeVarUint(replyEnc, DOC_MSG_SYNC);
          syncProtocol.readSyncMessage(dec, replyEnc, room.ydoc, peer);
          if (encoding.length(replyEnc) > 1) {
            sendBinaryWithBackpressure(peer, room, encoding.toUint8Array(replyEnc));
          }
          if (isWriteFrame) {
            // Trả ACK xác nhận Gateway đã nhận & hợp nhất update vào Y.Doc phòng
            const ackEnc = encoding.createEncoder();
            encoding.writeVarUint(ackEnc, DOC_MSG_ACK);
            encoding.writeVarUint8Array(ackEnc, Y.encodeStateVector(room.ydoc));
            sendBinaryWithBackpressure(peer, room, encoding.toUint8Array(ackEnc));
          }
          return;
        }

        if (msgType === DOC_MSG_FLUSH) {
          if (peer.role === "OWNER" || peer.role === "EDITOR") {
            await flushRoom(room);
          }
          if (peer.ws.readyState === peer.ws.OPEN) {
            peer.ws.send(buildCtrlFrame({ kind: "DOC_FLUSHED", docId: opts.docId }));
          }
          return;
        }

        if (msgType === DOC_MSG_AWARENESS) {
          const update = decoding.readVarUint8Array(dec);
          if (update.byteLength > maxAwarenessBytes) {
            deps.logger.warn(
              { docId: opts.docId, userId: peer.userId, bytes: update.byteLength },
              "Rejected oversized Yjs awareness frame",
            );
            peer.ws.send(buildCtrlFrame({ kind: "AWARENESS_TOO_LARGE", docId: opts.docId }));
            peer.ws.close(4009, "AWARENESS_TOO_LARGE");
            return;
          }
          const awrMax =
            deps.awarenessRateLimitMax ??
            Number(process.env.YJS_AWARENESS_RATE_LIMIT_MAX ?? AWARENESS_RATE_LIMIT_MAX);
          const awrWin =
            deps.awarenessRateLimitWindowSec ??
            Number(
              process.env.YJS_AWARENESS_RATE_LIMIT_WINDOW_SEC ?? AWARENESS_RATE_LIMIT_WINDOW_SEC,
            );
          if (!(await consumeYjsRateLimit("awr", opts.docId, peer.userId, awrMax, awrWin))) {
            peer.ws.send(buildCtrlFrame({ kind: "AWARENESS_RATE_LIMITED", docId: opts.docId }));
            return;
          }

          // Ghi đè bắt buộc danh tính (userId, name) bằng phiên đã xác thực, bỏ qua tên client tự khai báo
          const aDec = decoding.createDecoder(update);
          const count = decoding.readVarUint(aDec);
          const sanitizedEnc = encoding.createEncoder();
          encoding.writeVarUint(sanitizedEnc, count);
          for (let i = 0; i < count; i++) {
            const clientId = decoding.readVarUint(aDec);
            const clock = decoding.readVarUint(aDec);
            const stateStr = decoding.readVarString(aDec);
            peer.awarenessClientIds.add(clientId);
            encoding.writeVarUint(sanitizedEnc, clientId);
            encoding.writeVarUint(sanitizedEnc, clock);

            let parsedState: Record<string, unknown> | null = null;
            try {
              parsedState =
                stateStr === "null" ? null : (JSON.parse(stateStr) as Record<string, unknown>);
            } catch {
              parsedState = {};
            }

            if (parsedState === null) {
              encoding.writeVarString(sanitizedEnc, "null");
            } else {
              const clientUser =
                parsedState.user && typeof parsedState.user === "object"
                  ? (parsedState.user as Record<string, unknown>)
                  : {};
              const safeColor =
                typeof clientUser.color === "string" && /^#[0-9a-fA-F]{6}$/.test(clientUser.color)
                  ? clientUser.color
                  : "#2563eb";
              encoding.writeVarString(
                sanitizedEnc,
                JSON.stringify({
                  ...parsedState,
                  user: {
                    userId: peer.userId,
                    name: peer.displayName,
                    color: safeColor,
                  },
                }),
              );
            }
          }
          const canonicalUpdate = encoding.toUint8Array(sanitizedEnc);
          awarenessProtocol.applyAwarenessUpdate(room.awareness, canonicalUpdate, peer);

          const outEnc = encoding.createEncoder();
          encoding.writeVarUint(outEnc, DOC_MSG_AWARENESS);
          encoding.writeVarUint8Array(outEnc, canonicalUpdate);
          const outFrame = encoding.toUint8Array(outEnc);
          for (const other of room.peers) {
            if (other !== peer) {
              sendBinaryWithBackpressure(other, room, outFrame);
            }
          }
          void deps.redis
            .publish(
              room.redisTopic,
              JSON.stringify({
                originGw: gwId,
                kind: "awareness",
                payloadBase64: Buffer.from(canonicalUpdate).toString("base64"),
              }),
            )
            .catch(() => undefined);
        }
      } catch (err) {
        deps.logger.warn({ err, docId: opts.docId }, "Malformed binary Yjs frame");
      }
    };

    opts.bindLiveHandler((data) => {
      void handleBinaryData(data);
    });
    while (opts.earlyQueue.length > 0) {
      const queued = opts.earlyQueue.shift();
      if (queued) await handleBinaryData(queued);
    }

    // Gửi role metadata + SyncStep1 + awareness states hiện có cho client mới vào
    sendBinaryWithBackpressure(
      peer,
      room,
      buildCtrlFrame({ kind: "DOC_READY", docId: opts.docId, role: peer.role }),
    );
    const syncEnc = encoding.createEncoder();
    encoding.writeVarUint(syncEnc, DOC_MSG_SYNC);
    syncProtocol.writeSyncStep1(syncEnc, room.ydoc);
    sendBinaryWithBackpressure(peer, room, encoding.toUint8Array(syncEnc));

    const existingAwarenessStates = room.awareness.getStates();
    if (existingAwarenessStates.size > 0) {
      const aUpdate = awarenessProtocol.encodeAwarenessUpdate(
        room.awareness,
        Array.from(existingAwarenessStates.keys()),
      );
      const aEnc = encoding.createEncoder();
      encoding.writeVarUint(aEnc, DOC_MSG_AWARENESS);
      encoding.writeVarUint8Array(aEnc, aUpdate);
      sendBinaryWithBackpressure(peer, room, encoding.toUint8Array(aEnc));
    }

    opts.ws.once("close", () => {
      room.peers.delete(peer);
      if (peer.awarenessClientIds.size > 0) {
        awarenessProtocol.removeAwarenessStates(
          room.awareness,
          Array.from(peer.awarenessClientIds),
          "peer_disconnect",
        );
        const remUpdate = awarenessProtocol.encodeAwarenessUpdate(
          room.awareness,
          Array.from(peer.awarenessClientIds),
        );
        const aEnc = encoding.createEncoder();
        encoding.writeVarUint(aEnc, DOC_MSG_AWARENESS);
        encoding.writeVarUint8Array(aEnc, remUpdate);
        const frame = encoding.toUint8Array(aEnc);
        for (const other of room.peers) {
          sendBinaryWithBackpressure(other, room, frame);
        }
        void deps.redis
          .publish(
            room.redisTopic,
            JSON.stringify({
              originGw: gwId,
              kind: "awareness",
              payloadBase64: Buffer.from(remUpdate).toString("base64"),
            }),
          )
          .catch(() => undefined);
      }
      if (crashed) return;
      if (room.peers.size === 0) {
        void flushRoom(room)
          .catch(() => undefined)
          .finally(() => {
            scheduleRoomEvictionIfEmpty(room);
          });
      }
    });
  }

  return {
    gwId,
    handleAuthenticatedConnection,
    handleRedisDocMessage,
    handleControlRevoke,
    revalidateAllPeers,
    getSubscribedDocTopics: () => Array.from(subscribedDocTopics),
    getRoomStats: (workspaceId: string, docId: string) => {
      const r = rooms.get(roomKeyFor(workspaceId, docId));
      if (!r) return null;
      return {
        peerCount: r.peers.size,
        pendingUpdates: r.pendingUpdates.length,
        stateBytes: Y.encodeStateAsUpdate(r.ydoc).byteLength,
      };
    },
    dropAllWithoutFlush: () => {
      crashed = true;
      for (const room of rooms.values()) {
        if (room.flushTimer) clearTimeout(room.flushTimer);
        if (room.idleEvictTimer) clearTimeout(room.idleEvictTimer);
        room.pendingUpdates = [];
        room.pendingBytes = 0;
        for (const p of room.peers) {
          try {
            p.ws.terminate();
          } catch {
            // ignore
          }
        }
        room.peers.clear();
        room.ydoc.destroy();
      }
      rooms.clear();
    },
    flushAllAndClose: async () => {
      for (const room of rooms.values()) {
        if (room.idleEvictTimer) clearTimeout(room.idleEvictTimer);
        await flushRoom(room).catch(() => undefined);
        room.awareness.destroy();
        room.ydoc.destroy();
      }
      rooms.clear();
    },
  };
}
