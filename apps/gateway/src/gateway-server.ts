import crypto from "node:crypto";
import http from "node:http";
import { jwtVerify } from "jose";
import type { Redis } from "ioredis";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  PRESENCE_DEBOUNCE_MS,
  PRESENCE_TTL_SECONDS,
  UuidSchema,
  WS_HEARTBEAT_INTERVAL_MS,
  WsChannelSubscribeSchema,
  WsChannelUnsubscribeSchema,
  WsChatSendPayloadSchema,
  WsEnvelopeSchema,
  WsPresenceChannelSchema,
  type ChatMessageItem,
  type DocRole,
  type WorkspaceRole,
} from "@nexushub/shared";
import type { Logger, ServiceMetrics } from "@nexushub/observability";
import { createYjsDocsManager } from "./yjs-docs.js";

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
  subscribedChannels: Set<string>;
  pendingSendCount: number;
  slowConsumerClosed: boolean;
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

function resolveInternalApiSecret(): string {
  const secret = process.env.INTERNAL_API_SECRET;
  if (secret && secret.length >= 16) return secret;
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "development" || nodeEnv === "test") {
    return "nexushub_dev_internal_api_secret_key";
  }
  throw new Error("INTERNAL_API_SECRET (minimum 16 chars) is required outside development/test");
}

function sendEnvelope(ws: WebSocket, type: string, payload: Record<string, unknown>): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(
    JSON.stringify({
      v: 1,
      type,
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      payload,
    }),
  );
}

export function createGatewayServer(deps: {
  gwId?: string;
  redis: Redis;
  redisSub: Redis;
  metrics: ServiceMetrics;
  logger: Logger;
  allowedOrigins?: string[];
  expiryGraceSeconds?: number;
  internalApiUrl?: string;
  internalApiSecret?: string;
  heartbeatIntervalMs?: number;
  channelRevalidateIntervalMs?: number;
  maxSocketBufferedBytes?: number;
  maxPendingSendFrames?: number;
  presenceDebounceMs?: number;
  presenceTtlSeconds?: number;
  yjsDebounceMs?: number;
  yjsMaxFrameBytes?: number;
  yjsMaxDocStateBytes?: number;
  yjsMaxRoomsPerGateway?: number;
  yjsRoomIdleTtlMs?: number;
  yjsRateLimitMax?: number;
  yjsMaxAwarenessBytes?: number;
  yjsAwarenessRateLimitMax?: number;
}) {
  const secretKey = resolveJwtSecret();
  const graceSeconds = deps.expiryGraceSeconds ?? 60;
  const internalApiUrl =
    deps.internalApiUrl ?? `http://127.0.0.1:${process.env.API_PORT ?? "3100"}`;
  const internalSecret = deps.internalApiSecret ?? resolveInternalApiSecret();
  const heartbeatMs = deps.heartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS;
  const revalidateMs =
    deps.channelRevalidateIntervalMs ??
    Number(process.env.WS_CHANNEL_REVALIDATE_INTERVAL_MS ?? 30_000);
  const maxBufferedBytes =
    deps.maxSocketBufferedBytes ?? Number(process.env.WS_MAX_BUFFERED_BYTES ?? 256 * 1024);
  const maxPendingFrames =
    deps.maxPendingSendFrames ?? Number(process.env.WS_MAX_PENDING_FRAMES ?? 200);
  const presenceDebounceMs = deps.presenceDebounceMs ?? PRESENCE_DEBOUNCE_MS;
  const presenceTtlSeconds = deps.presenceTtlSeconds ?? PRESENCE_TTL_SECONDS;
  const channelSubscribers = new Map<string, Set<AuthenticatedSocketState>>();
  const channelPresenceMode = new Map<string, "push" | "pull">();
  const presenceDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const workspaceConnCounts = new Map<string, number>();
  let slowConsumerDisconnects = 0;
  const yjsDocs = createYjsDocsManager({
    gwId: deps.gwId,
    redis: deps.redis,
    redisSub: deps.redisSub,
    logger: deps.logger,
    internalApiUrl,
    internalSecret,
    debounceMs: deps.yjsDebounceMs,
    maxBufferedBytes,
    maxPendingFrames,
    maxFrameBytes: deps.yjsMaxFrameBytes,
    maxDocStateBytes: deps.yjsMaxDocStateBytes,
    maxRooms: deps.yjsMaxRoomsPerGateway,
    idleEvictTtlMs: deps.yjsRoomIdleTtlMs,
    rateLimitMax: deps.yjsRateLimitMax,
    maxAwarenessBytes: deps.yjsMaxAwarenessBytes,
    awarenessRateLimitMax: deps.yjsAwarenessRateLimitMax,
  });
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
  const subscribedTopics = new Set<string>();
  const dedupeCache = new Set<string>();
  const localMsgCache = new Map<string, { item: ChatMessageItem; expiresAt: number }>();
  const invalidationEpochs = new Map<string, number>();
  const deletedCacheKeys = new Set<string>();
  const hydrateQueues = new Map<string, Set<number>>();
  const hydrateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const hydrateInFlight = new Map<string, Promise<Map<number, ChatMessageItem>>>();
  let redisSubHadDisconnect = false;

  const LUA_CONDITIONAL_CACHE_PUT = `
    local curInv = redis.call("GET", KEYS[2]) or "0"
    if curInv ~= ARGV[1] then
      return 0
    end
    redis.call("SET", KEYS[1], ARGV[2], "EX", tonumber(ARGV[3]))
    return 1
  `;

  function cacheKeyFor(wsId: string, chId: string, seq: number): string {
    return `cache:msg:${wsId}:${chId}:${seq}`;
  }

  function invKeyFor(wsId: string, chId: string, seq: number): string {
    return `inv:msg:${wsId}:${chId}:${seq}`;
  }

  async function bumpCacheInvalidation(
    wsId: string,
    chId: string,
    seq: number,
    markDeleted: boolean,
  ): Promise<void> {
    const k = cacheKeyFor(wsId, chId, seq);
    invalidationEpochs.set(k, (invalidationEpochs.get(k) ?? 0) + 1);
    if (invalidationEpochs.size > 10_000) {
      const oldest = invalidationEpochs.keys().next().value;
      if (oldest) invalidationEpochs.delete(oldest);
    }
    if (markDeleted) {
      deletedCacheKeys.add(k);
      if (deletedCacheKeys.size > 10_000) {
        const oldest = deletedCacheKeys.values().next().value;
        if (oldest) deletedCacheKeys.delete(oldest);
      }
    }
    localMsgCache.delete(k);
    const pipe = deps.redis.pipeline();
    pipe.incr(invKeyFor(wsId, chId, seq));
    pipe.expire(invKeyFor(wsId, chId, seq), 60);
    pipe.del(k);
    await pipe.exec().catch(() => undefined);
  }

  function putLocalCache(
    wsId: string,
    chId: string,
    item: ChatMessageItem,
    expectedLocalEpoch?: number,
  ): boolean {
    const k = cacheKeyFor(wsId, chId, item.seq);
    // Không bao giờ cache tin đã bị xoá mềm
    if (item.deletedAt || deletedCacheKeys.has(k)) {
      localMsgCache.delete(k);
      return false;
    }
    // Từ chối ghi đè nếu có mutation chen ngang trong lúc hydrate đang bay
    if (
      expectedLocalEpoch !== undefined &&
      (invalidationEpochs.get(k) ?? 0) !== expectedLocalEpoch
    ) {
      return false;
    }
    const existing = localMsgCache.get(k);
    if (existing) {
      if (existing.item.deletedAt) return false;
      if ((existing.item.editVersion ?? 0) > (item.editVersion ?? 0)) return false;
      if ((existing.item.reactionVersion ?? 0) > (item.reactionVersion ?? 0)) return false;
    }
    localMsgCache.set(k, { item, expiresAt: Date.now() + 5_000 });
    if (localMsgCache.size > 5_000) {
      const oldest = localMsgCache.keys().next().value;
      if (oldest) localMsgCache.delete(oldest);
    }
    return true;
  }

  function getLocalCache(wsId: string, chId: string, seq: number): ChatMessageItem | null {
    const k = cacheKeyFor(wsId, chId, seq);
    if (deletedCacheKeys.has(k)) return null;
    const entry = localMsgCache.get(k);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      localMsgCache.delete(k);
      return null;
    }
    if (entry.item.deletedAt) {
      localMsgCache.delete(k);
      return null;
    }
    return entry.item;
  }

  async function fetchBatchAndCacheSafely(
    wsId: string,
    channelId: string,
    targetSeqs: number[],
    fetched: Map<number, ChatMessageItem>,
  ): Promise<void> {
    if (targetSeqs.length === 0) return;
    const localEpochBefore = new Map<number, number>();
    for (const s of targetSeqs) {
      localEpochBefore.set(s, invalidationEpochs.get(cacheKeyFor(wsId, channelId, s)) ?? 0);
    }
    const invKeys = targetSeqs.map((s) => invKeyFor(wsId, channelId, s));
    const redisInvBeforeRaw = await deps.redis
      .mget(...invKeys)
      .catch(() => invKeys.map(() => null));
    const redisInvBefore = new Map<number, string>();
    targetSeqs.forEach((s, idx) => {
      redisInvBefore.set(s, redisInvBeforeRaw[idx] ?? "0");
    });

    const fetchMin = Math.min(...targetSeqs);
    const fetchMax = Math.max(...targetSeqs);
    const res = await fetch(`${internalApiUrl}/internal/v1/chat/messages/batch-range`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": internalSecret,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        channelId,
        minSeq: fetchMin,
        maxSeq: fetchMax,
      }),
    });
    if (!res.ok) return;

    const data = (await res.json()) as { items: ChatMessageItem[] };
    for (const item of data.items) {
      const k = cacheKeyFor(wsId, channelId, item.seq);
      const epochBefore = localEpochBefore.get(item.seq) ?? 0;
      const localChanged = (invalidationEpochs.get(k) ?? 0) !== epochBefore;
      // Luôn trả item về WS để không rớt chat.message gốc;
      // chỉ chặn ghi đè vào cache 5s nếu tin đã bị xoá hoặc có mutation chen ngang trong lúc bay
      fetched.set(item.seq, item);
      if (localChanged || deletedCacheKeys.has(k) || item.deletedAt) {
        if (item.deletedAt) deletedCacheKeys.add(k);
        localMsgCache.delete(k);
        continue;
      }

      putLocalCache(wsId, channelId, item, epochBefore);
      const expectedRedisInv = redisInvBefore.get(item.seq) ?? "0";
      await deps.redis
        .eval(
          LUA_CONDITIONAL_CACHE_PUT,
          2,
          k,
          invKeyFor(wsId, channelId, item.seq),
          expectedRedisInv,
          JSON.stringify(item),
          "5",
        )
        .catch(() => undefined);
    }
  }

  async function hydrateRangeCoalesced(
    wsId: string,
    channelId: string,
    seqs: number[],
  ): Promise<Map<number, ChatMessageItem>> {
    const resolved = new Map<number, ChatMessageItem>();
    const missingFromLocal: number[] = [];

    for (const s of seqs) {
      const cached = getLocalCache(wsId, channelId, s);
      if (cached) resolved.set(s, cached);
      else missingFromLocal.push(s);
    }
    if (missingFromLocal.length === 0) return resolved;

    const minMissing = Math.min(...missingFromLocal);
    const maxMissing = Math.max(...missingFromLocal);
    const flightKey = `${wsId}:${channelId}:${minMissing}:${maxMissing}`;
    const existingFlight = hydrateInFlight.get(flightKey);
    if (existingFlight) {
      const shared = await existingFlight;
      for (const [k, v] of shared.entries()) resolved.set(k, v);
      return resolved;
    }

    const flightPromise = (async () => {
      const fetched = new Map<number, ChatMessageItem>();
      const keys = missingFromLocal.map((s) => cacheKeyFor(wsId, channelId, s));
      const redisVals = await deps.redis.mget(...keys).catch(() => keys.map(() => null));
      const stillMissing: number[] = [];
      redisVals.forEach((raw, idx) => {
        const s = missingFromLocal[idx]!;
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as ChatMessageItem;
            fetched.set(s, parsed);
            putLocalCache(wsId, channelId, parsed);
            return;
          } catch {
            // fallback
          }
        }
        stillMissing.push(s);
      });

      if (stillMissing.length > 0) {
        const lockKey = `lock:hydrate:${wsId}:${channelId}`;
        // Single-flight liên Gateway theo channel: 1 Gateway gọi batch-range, Gateway khác chờ cache Redis
        for (let attempt = 0; attempt < 6 && stillMissing.length > 0; attempt++) {
          const lockAcquired = await deps.redis
            .set(lockKey, "1", "PX", 250, "NX")
            .catch(() => "OK");
          if (lockAcquired === "OK") {
            try {
              // Kiểm tra lại Redis một lần sau khi giữ lock (phòng Gateway vừa xong ngay trước đó)
              const preVals = await deps.redis
                .mget(...stillMissing.map((s) => cacheKeyFor(wsId, channelId, s)))
                .catch(() => []);
              const uncached: number[] = [];
              stillMissing.forEach((s, idx) => {
                const raw = preVals[idx];
                if (raw) {
                  try {
                    const parsed = JSON.parse(raw) as ChatMessageItem;
                    fetched.set(s, parsed);
                    putLocalCache(wsId, channelId, parsed);
                    return;
                  } catch {
                    // fallback
                  }
                }
                uncached.push(s);
              });

              if (uncached.length > 0) {
                await fetchBatchAndCacheSafely(wsId, channelId, uncached, fetched);
              }
              stillMissing.length = 0;
            } finally {
              await deps.redis.del(lockKey).catch(() => undefined);
            }
            break;
          }

          await new Promise((r) => setTimeout(r, 15));
          const retryVals = await deps.redis
            .mget(...stillMissing.map((s) => cacheKeyFor(wsId, channelId, s)))
            .catch(() => []);
          const finalMissing: number[] = [];
          stillMissing.forEach((s, idx) => {
            const raw = retryVals[idx];
            if (raw) {
              try {
                const parsed = JSON.parse(raw) as ChatMessageItem;
                fetched.set(s, parsed);
                putLocalCache(wsId, channelId, parsed);
                return;
              } catch {
                // fallback
              }
            }
            finalMissing.push(s);
          });
          stillMissing.length = 0;
          stillMissing.push(...finalMissing);
        }

        // Fallback cuối cùng nếu giữ lock hết số lần thử mà vẫn còn seq chưa lấy được
        if (stillMissing.length > 0) {
          await fetchBatchAndCacheSafely(wsId, channelId, stillMissing, fetched);
        }
      }
      return fetched;
    })();

    hydrateInFlight.set(flightKey, flightPromise);
    try {
      const resMap = await flightPromise;
      for (const [k, v] of resMap.entries()) resolved.set(k, v);
      return resolved;
    } finally {
      hydrateInFlight.delete(flightKey);
    }
  }

  async function flushHydrateQueue(wsId: string, channelId: string): Promise<void> {
    const qKey = `${wsId}:${channelId}`;
    const timer = hydrateTimers.get(qKey);
    if (timer) {
      clearTimeout(timer);
      hydrateTimers.delete(qKey);
    }
    const seqSet = hydrateQueues.get(qKey);
    if (!seqSet || seqSet.size === 0) return;
    hydrateQueues.delete(qKey);

    const seqs = Array.from(seqSet).sort((a, b) => a - b);
    const chKey = `${wsId}:${channelId}`;
    const targets = Array.from(channelSubscribers.get(chKey) ?? []).filter(
      (c) => c.authenticated && !c.slowConsumerClosed && c.ws.readyState === c.ws.OPEN,
    );
    if (targets.length === 0) return;

    const hydrated = await hydrateRangeCoalesced(wsId, channelId, seqs);
    for (const seq of seqs) {
      const fullMessage = hydrated.get(seq);
      if (!fullMessage) continue;
      for (const target of targets) {
        if (!target.subscribedChannels.has(channelId)) continue;
        sendSocketEnvelope(
          target,
          "chat.message",
          fullMessage as unknown as Record<string, unknown>,
        );
      }
    }
  }

  function channelSubKey(wsId: string, channelId: string): string {
    return `${wsId}:${channelId}`;
  }

  function channelEventsTopic(wsId: string, channelId: string): string {
    return `ws:${wsId}:ch:${channelId}:events`;
  }

  function getChannelTargets(wsId: string, channelId: string): AuthenticatedSocketState[] {
    const subs = channelSubscribers.get(channelSubKey(wsId, channelId));
    if (!subs || subs.size === 0) return [];
    return Array.from(subs).filter(
      (c) => c.authenticated && !c.slowConsumerClosed && c.ws.readyState === c.ws.OPEN,
    );
  }

  function clearPresenceDebounce(chKey: string): void {
    const timer = presenceDebounceTimers.get(chKey);
    if (timer) {
      clearTimeout(timer);
      presenceDebounceTimers.delete(chKey);
    }
  }

  function removeChannelSubscriptionSync(
    conn: AuthenticatedSocketState,
    channelId: string,
  ): boolean {
    if (!conn.subscribedChannels.delete(channelId)) return false;
    const chKey = channelSubKey(conn.workspaceId, channelId);
    const subs = channelSubscribers.get(chKey);
    if (!subs) return false;
    subs.delete(conn);
    if (subs.size === 0) {
      channelSubscribers.delete(chKey);
      clearPresenceDebounce(chKey);
      return true;
    }
    return false;
  }

  function removeAllSubscriptionsSync(conn: AuthenticatedSocketState): string[] {
    const emptyChannels: string[] = [];
    for (const chId of Array.from(conn.subscribedChannels)) {
      if (removeChannelSubscriptionSync(conn, chId)) {
        emptyChannels.push(chId);
      }
    }
    return emptyChannels;
  }

  function sendSocketEnvelope(
    target: AuthenticatedSocketState,
    type: string,
    payload: Record<string, unknown>,
  ): boolean {
    if (target.slowConsumerClosed || target.ws.readyState !== target.ws.OPEN) {
      return false;
    }
    const buffered = target.ws.bufferedAmount;
    if (
      buffered > maxBufferedBytes ||
      (buffered > 0 && target.pendingSendCount >= maxPendingFrames)
    ) {
      target.slowConsumerClosed = true;
      slowConsumerDisconnects += 1;
      deps.logger.warn(
        {
          userId: target.userId,
          workspaceId: target.workspaceId,
          bufferedAmount: target.ws.bufferedAmount,
          pendingSendCount: target.pendingSendCount,
        },
        "Disconnecting slow WebSocket consumer due to backpressure threshold",
      );
      const emptyChannels = removeAllSubscriptionsSync(target);
      void unsubscribeChannelTopics(target.workspaceId, emptyChannels);
      target.ws.close(4008, "SLOW_CONSUMER");
      setTimeout(() => {
        if (target.ws.readyState !== target.ws.CLOSED) {
          target.ws.terminate();
        }
      }, 100).unref();
      return false;
    }

    const frame = JSON.stringify({
      v: 1,
      type,
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      payload,
    });
    target.pendingSendCount += 1;
    target.ws.send(frame, () => {
      target.pendingSendCount = Math.max(0, target.pendingSendCount - 1);
    });
    return true;
  }

  async function unsubscribeChannelTopics(wsId: string, channelIds: string[]): Promise<void> {
    for (const chId of channelIds) {
      const topic = channelEventsTopic(wsId, chId);
      if (subscribedTopics.delete(topic)) {
        await deps.redisSub.unsubscribe(topic).catch(() => undefined);
      }
    }
  }

  function schedulePresencePushBroadcast(wsId: string, channelId: string): void {
    const chKey = channelSubKey(wsId, channelId);
    if (channelPresenceMode.get(chKey) !== "push") return;
    if (presenceDebounceTimers.has(chKey)) return;

    const timer = setTimeout(() => {
      presenceDebounceTimers.delete(chKey);
      void (async () => {
        if (channelPresenceMode.get(chKey) !== "push") return;
        const targets = getChannelTargets(wsId, channelId);
        if (targets.length === 0) return;

        const pKey = `presence:ch:${channelId}`;
        const now = Date.now();
        await deps.redis.zremrangebyscore(pKey, "-inf", now).catch(() => 0);
        const [onlineCount, sampleUserIds] = await Promise.all([
          deps.redis.zcard(pKey).catch(() => 0),
          deps.redis.zrange(pKey, 0, 49).catch(() => []),
        ]);
        for (const t of targets) {
          sendSocketEnvelope(t, "presence.update", {
            channelId,
            mode: "push",
            onlineCount,
            userIds: sampleUserIds,
          });
        }
      })().catch(() => undefined);
    }, presenceDebounceMs);
    presenceDebounceTimers.set(chKey, timer);
  }

  async function touchPresence(
    conn: AuthenticatedSocketState,
    channelId: string,
    mode: "push" | "pull",
  ): Promise<void> {
    const chKey = channelSubKey(conn.workspaceId, channelId);
    channelPresenceMode.set(chKey, mode);
    const pKey = `presence:ch:${channelId}`;
    const expiresAt = Date.now() + presenceTtlSeconds * 1000;
    await deps.redis.zadd(pKey, expiresAt, conn.userId).catch(() => 0);
    await deps.redis.expire(pKey, presenceTtlSeconds + 15).catch(() => 0);
    if (mode === "push") {
      schedulePresencePushBroadcast(conn.workspaceId, channelId);
    }
  }

  async function addChannelSubscription(
    conn: AuthenticatedSocketState,
    channelId: string,
    presenceMode: "push" | "pull",
  ): Promise<void> {
    conn.subscribedChannels.add(channelId);
    const chKey = channelSubKey(conn.workspaceId, channelId);
    let subs = channelSubscribers.get(chKey);
    const wasEmpty = !subs || subs.size === 0;
    if (!subs) {
      subs = new Set();
      channelSubscribers.set(chKey, subs);
    }
    subs.add(conn);

    if (wasEmpty) {
      const topic = channelEventsTopic(conn.workspaceId, channelId);
      if (!subscribedTopics.has(topic)) {
        subscribedTopics.add(topic);
        await deps.redisSub.subscribe(topic);
      }
    }
    await touchPresence(conn, channelId, presenceMode);
  }

  async function removeChannelSubscription(
    conn: AuthenticatedSocketState,
    channelId: string,
  ): Promise<void> {
    const empty = removeChannelSubscriptionSync(conn, channelId);
    if (empty) {
      await unsubscribeChannelTopics(conn.workspaceId, [channelId]);
    }
    const chKey = channelSubKey(conn.workspaceId, channelId);
    const subs = channelSubscribers.get(chKey);
    const userStillHere = subs ? Array.from(subs).some((s) => s.userId === conn.userId) : false;
    if (!userStillHere) {
      await deps.redis.zrem(`presence:ch:${channelId}`, conn.userId).catch(() => 0);
    }
    if (!empty && channelPresenceMode.get(chKey) === "push") {
      schedulePresencePushBroadcast(conn.workspaceId, channelId);
    }
  }

  function markOrCheckDedupe(workspaceId: string, channelId: string, seq: number): boolean {
    const key = `${workspaceId}:${channelId}:${seq}`;
    if (dedupeCache.has(key)) return false;
    dedupeCache.add(key);
    if (dedupeCache.size > 10_000) {
      const oldest = dedupeCache.values().next().value;
      if (oldest) dedupeCache.delete(oldest);
    }
    return true;
  }

  async function ensureWorkspaceSubscribed(workspaceId: string): Promise<void> {
    workspaceConnCounts.set(workspaceId, (workspaceConnCounts.get(workspaceId) ?? 0) + 1);
    const ctrlTopic = `ws:${workspaceId}:ctrl`;
    if (!subscribedTopics.has(ctrlTopic)) {
      subscribedTopics.add(ctrlTopic);
      await deps.redisSub.subscribe(ctrlTopic);
    }
  }

  async function releaseWorkspaceSubscription(workspaceId: string): Promise<void> {
    const next = Math.max(0, (workspaceConnCounts.get(workspaceId) ?? 1) - 1);
    if (next === 0) {
      workspaceConnCounts.delete(workspaceId);
      const ctrlTopic = `ws:${workspaceId}:ctrl`;
      if (subscribedTopics.delete(ctrlTopic)) {
        await deps.redisSub.unsubscribe(ctrlTopic).catch(() => undefined);
      }
    } else {
      workspaceConnCounts.set(workspaceId, next);
    }
  }

  async function broadcastSeqSnapshot(): Promise<void> {
    const byWs = new Map<string, Set<string>>();
    for (const conn of connections) {
      if (!conn.authenticated || conn.subscribedChannels.size === 0) continue;
      const set = byWs.get(conn.workspaceId) ?? new Set<string>();
      for (const ch of conn.subscribedChannels) set.add(ch);
      byWs.set(conn.workspaceId, set);
    }

    for (const [wsId, channelSet] of byWs.entries()) {
      try {
        const res = await fetch(`${internalApiUrl}/internal/v1/chat/seq-snapshot`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": internalSecret,
          },
          body: JSON.stringify({ workspaceId: wsId, channelIds: Array.from(channelSet) }),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as { channelSeqs?: Record<string, number> };
        const fullSeqs = data.channelSeqs ?? {};
        for (const conn of connections) {
          if (conn.workspaceId !== wsId || conn.subscribedChannels.size === 0) continue;
          const scoped: Record<string, number> = {};
          for (const ch of conn.subscribedChannels) {
            if (typeof fullSeqs[ch] === "number") scoped[ch] = fullSeqs[ch];
          }
          if (Object.keys(scoped).length > 0) {
            sendSocketEnvelope(conn, "ws.heartbeat", { channelSeqs: scoped });
          }
        }
      } catch {
        // Thử lại ở kỳ heartbeat tiếp theo
      }
    }
  }

  deps.redisSub.on("close", () => {
    redisSubHadDisconnect = true;
  });

  deps.redisSub.on("reconnecting", () => {
    redisSubHadDisconnect = true;
  });

  deps.redisSub.on("ready", () => {
    if (!redisSubHadDisconnect) return;
    redisSubHadDisconnect = false;
    void (async () => {
      const allTopics = Array.from(
        new Set([...subscribedTopics, ...yjsDocs.getSubscribedDocTopics()]),
      );
      if (allTopics.length > 0) {
        await deps.redisSub.subscribe(...allTopics).catch(() => undefined);
      }
      // Gateway tự động rà lại quyền thành viên chat + tài liệu và gửi last_seq xuống client ngay khi kết nối lại Redis
      await revalidateSubscribedChannels();
      await yjsDocs.revalidateAllPeers();
      await broadcastSeqSnapshot();
    })();
  });

  deps.redisSub.on("message", (redisChannel, message) => {
    void (async () => {
      try {
        if (redisChannel.includes(":doc:")) {
          yjsDocs.handleRedisDocMessage(redisChannel, message);
          return;
        }

        if (redisChannel.endsWith(":ctrl")) {
          const parsed = JSON.parse(message) as {
            type?: string;
            payload?: {
              reason?: string;
              kind?: string;
              workspaceId?: string;
              userId?: string;
              channelId?: string;
              docId?: string;
              newRole?: DocRole;
            };
          };
          if (
            parsed.type === "ctrl:revoke" &&
            parsed.payload?.workspaceId &&
            parsed.payload.userId
          ) {
            yjsDocs.handleControlRevoke(parsed.payload);
            for (const conn of connections) {
              if (
                conn.workspaceId !== parsed.payload.workspaceId ||
                conn.userId !== parsed.payload.userId
              ) {
                continue;
              }
              if (parsed.payload.reason === "CHANNEL_ACCESS_REVOKED" && parsed.payload.channelId) {
                await removeChannelSubscription(conn, parsed.payload.channelId);
                if (conn.ws.readyState === conn.ws.OPEN && !conn.slowConsumerClosed) {
                  conn.ws.send(JSON.stringify(parsed));
                }
                continue;
              }
              if (conn.ws.readyState === conn.ws.OPEN) {
                conn.ws.send(JSON.stringify(parsed));
                conn.ws.close(4001, parsed.payload.reason ?? "USER_REVOKED");
              }
            }
          }
          return;
        }

        if (redisChannel.endsWith(":events")) {
          const wsId = redisChannel.split(":")[1];
          if (!wsId) return;
          const evt = JSON.parse(message) as {
            id?: number;
            eventType?: string;
            payload?: {
              channelId?: string;
              messageId?: string;
              seq?: number;
              editedAt?: string;
              deletedAt?: string;
              emoji?: string;
              userId?: string;
            };
          };
          if (!evt.eventType || !evt.payload?.channelId || !evt.payload.messageId) {
            return;
          }

          const { channelId, messageId, seq } = evt.payload;
          if (typeof seq !== "number") return;

          if (evt.eventType === "chat.message" || evt.eventType === "chat.thread_reply") {
            // Khử trùng tại Gateway theo (workspaceId, channelId, seq)
            if (!markOrCheckDedupe(wsId, channelId, seq)) {
              return;
            }

            const targetsExist = getChannelTargets(wsId, channelId).length > 0;
            if (!targetsExist) return;

            const qKey = `${wsId}:${channelId}`;
            let q = hydrateQueues.get(qKey);
            if (!q) {
              q = new Set<number>();
              hydrateQueues.set(qKey, q);
            }
            q.add(seq);
            if (q.size >= 50) {
              await flushHydrateQueue(wsId, channelId);
            } else if (!hydrateTimers.has(qKey)) {
              hydrateTimers.set(
                qKey,
                setTimeout(() => {
                  void flushHydrateQueue(wsId, channelId).catch((err) => {
                    deps.logger.error({ err }, "Failed flushing hydrate batch");
                  });
                }, 15),
              );
            }
            return;
          }

          // Các sự kiện đột biến trên tin đã có (edit/delete/reaction): khử trùng theo outbox id
          if (typeof evt.id === "number") {
            const evtDedupeKey = `evt:${evt.id}`;
            if (dedupeCache.has(evtDedupeKey)) return;
            dedupeCache.add(evtDedupeKey);
          }

          // Vô hiệu hoá cache ngắn khi tin nhắn thay đổi (kèm invalidation epoch chống hydrate đang bay ghi đè)
          await bumpCacheInvalidation(
            wsId,
            channelId,
            seq,
            evt.eventType === "chat.message_deleted",
          );

          const targets = getChannelTargets(wsId, channelId);

          if (evt.eventType === "chat.message_updated") {
            const res = await fetch(
              `${internalApiUrl}/internal/v1/chat/messages/${encodeURIComponent(messageId)}?workspaceId=${encodeURIComponent(wsId)}`,
              { headers: { "x-internal-secret": internalSecret } },
            );
            if (!res.ok) return;
            const updatedItem = (await res.json()) as ChatMessageItem;
            putLocalCache(wsId, channelId, updatedItem);
            if (targets.length === 0) return;
            for (const target of targets) {
              sendSocketEnvelope(
                target,
                "chat.message_updated",
                updatedItem as unknown as Record<string, unknown>,
              );
            }
            return;
          }

          if (targets.length === 0) return;

          if (
            evt.eventType === "chat.message_deleted" ||
            evt.eventType === "chat.reaction_added" ||
            evt.eventType === "chat.reaction_removed"
          ) {
            for (const target of targets) {
              sendSocketEnvelope(
                target,
                evt.eventType,
                evt.payload as unknown as Record<string, unknown>,
              );
            }
          }
        }
      } catch (err) {
        deps.logger.error({ err }, "Failed handling Redis Pub/Sub frame");
      }
    })();
  });

  async function handleFrame(conn: AuthenticatedSocketState, raw: RawData): Promise<void> {
    let jsonObj: unknown;
    try {
      const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
      jsonObj = JSON.parse(text);
    } catch {
      sendEnvelope(conn.ws, "ws.error", { code: "INVALID_JSON" });
      return;
    }

    const parsed = WsEnvelopeSchema.safeParse(jsonObj);
    if (!parsed.success) {
      sendEnvelope(conn.ws, "ws.error", { code: "INVALID_ENVELOPE" });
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
        sendEnvelope(conn.ws, "auth.refreshed", { exp: payload.exp });
      } catch {
        conn.ws.close(4001, "AUTH_REFRESH_FAILED");
      }
      return;
    }

    if (env.type === "channel.subscribe") {
      const subParsed = WsChannelSubscribeSchema.safeParse(env.payload);
      if (!subParsed.success) {
        sendSocketEnvelope(conn, "ws.error", { code: "INVALID_SUBSCRIBE" });
        return;
      }
      const { channelId } = subParsed.data;
      try {
        const accessRes = await fetch(
          `${internalApiUrl}/internal/v1/chat/channels/${channelId}/access?workspaceId=${encodeURIComponent(conn.workspaceId)}&userId=${encodeURIComponent(conn.userId)}&role=${encodeURIComponent(conn.role)}`,
          { headers: { "x-internal-secret": internalSecret } },
        );
        if (!accessRes.ok) {
          sendSocketEnvelope(conn, "ws.error", { code: "CHANNEL_ACCESS_DENIED", channelId });
          return;
        }
        const accessJson = (await accessRes.json()) as {
          allowed: boolean;
          currentLastSeq: number;
          memberCount?: number;
          isLargeChannel?: boolean;
          presenceMode?: "push" | "pull";
        };
        if (!accessJson.allowed) {
          sendSocketEnvelope(conn, "ws.error", { code: "CHANNEL_ACCESS_DENIED", channelId });
          return;
        }
        const presenceMode =
          accessJson.presenceMode ?? (accessJson.isLargeChannel ? "pull" : "push");
        await addChannelSubscription(conn, channelId, presenceMode);
        sendSocketEnvelope(conn, "channel.subscribed", {
          channelId,
          currentLastSeq: accessJson.currentLastSeq,
          memberCount: accessJson.memberCount ?? 0,
          isLargeChannel: Boolean(accessJson.isLargeChannel),
          presenceMode,
        });
      } catch {
        sendSocketEnvelope(conn, "ws.error", { code: "SUBSCRIBE_FAILED", channelId });
      }
      return;
    }

    if (env.type === "channel.unsubscribe") {
      const unsubParsed = WsChannelUnsubscribeSchema.safeParse(env.payload);
      if (!unsubParsed.success) {
        sendSocketEnvelope(conn, "ws.error", { code: "INVALID_UNSUBSCRIBE" });
        return;
      }
      await removeChannelSubscription(conn, unsubParsed.data.channelId);
      sendSocketEnvelope(conn, "channel.unsubscribed", { channelId: unsubParsed.data.channelId });
      return;
    }

    if (env.type === "presence.heartbeat") {
      const pParsed = WsPresenceChannelSchema.safeParse(env.payload);
      if (!pParsed.success || !conn.subscribedChannels.has(pParsed.data.channelId)) {
        return;
      }
      const chKey = channelSubKey(conn.workspaceId, pParsed.data.channelId);
      const mode = channelPresenceMode.get(chKey) ?? "push";
      await touchPresence(conn, pParsed.data.channelId, mode);
      return;
    }

    if (env.type === "presence.pull") {
      const pParsed = WsPresenceChannelSchema.safeParse(env.payload);
      if (!pParsed.success || !conn.subscribedChannels.has(pParsed.data.channelId)) {
        sendSocketEnvelope(conn, "ws.error", { code: "CHANNEL_ACCESS_DENIED" });
        return;
      }
      const { channelId } = pParsed.data;
      const chKey = channelSubKey(conn.workspaceId, channelId);
      const mode = channelPresenceMode.get(chKey) ?? "pull";
      const pKey = `presence:ch:${channelId}`;
      const now = Date.now();
      await deps.redis.zremrangebyscore(pKey, "-inf", now).catch(() => 0);
      const [onlineCount, sampleUserIds] = await Promise.all([
        deps.redis.zcard(pKey).catch(() => 0),
        deps.redis.zrange(pKey, 0, 49).catch(() => []),
      ]);
      sendSocketEnvelope(conn, "presence.snapshot", {
        channelId,
        mode,
        onlineCount,
        sampleUserIds,
        truncated: onlineCount > sampleUserIds.length,
      });
      return;
    }

    if (env.type === "chat.send") {
      const sendParsed = WsChatSendPayloadSchema.safeParse(env.payload);
      if (!sendParsed.success) {
        sendEnvelope(conn.ws, "ws.error", { code: "INVALID_MESSAGE_PAYLOAD" });
        return;
      }
      try {
        const apiRes = await fetch(`${internalApiUrl}/internal/v1/chat/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": internalSecret,
          },
          body: JSON.stringify({
            workspaceId: conn.workspaceId,
            channelId: sendParsed.data.channelId,
            senderId: conn.userId,
            senderRole: conn.role,
            content: sendParsed.data.content,
            clientMessageId: sendParsed.data.clientMessageId,
            parentMessageId: sendParsed.data.parentMessageId,
            alsoSendToChannel: sendParsed.data.alsoSendToChannel,
            mentionedUserIds: sendParsed.data.mentionedUserIds,
            mentionChannel: sendParsed.data.mentionChannel,
          }),
        });
        if (!apiRes.ok) {
          const errJson = (await apiRes.json().catch(() => ({}))) as {
            code?: string;
            message?: string;
          };
          sendEnvelope(conn.ws, "ws.error", {
            code: errJson.code ?? "CHAT_SEND_FAILED",
            message: errJson.message ?? "Gửi tin nhắn thất bại",
            clientMessageId: sendParsed.data.clientMessageId,
          });
          return;
        }
        const ack = (await apiRes.json()) as {
          status: "CREATED" | "DUPLICATE";
          messageId: string;
          seq: number;
          createdAt: string;
        };
        sendEnvelope(conn.ws, "chat.ack", {
          channelId: sendParsed.data.channelId,
          clientMessageId: sendParsed.data.clientMessageId,
          messageId: ack.messageId,
          seq: ack.seq,
          status: ack.status,
          createdAt: ack.createdAt,
        });
      } catch {
        sendEnvelope(conn.ws, "ws.error", {
          code: "CHAT_SEND_FAILED",
          clientMessageId: sendParsed.data.clientMessageId,
        });
      }
      return;
    }

    if (env.type === "ws.ping") {
      sendEnvelope(conn.ws, "ws.pong", {});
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
    const isChatPath = url.pathname === "/ws/chat";
    let docIdMatch: string | null = null;
    if (url.pathname.startsWith("/ws/docs/")) {
      const candidate = url.pathname.slice("/ws/docs/".length);
      if (UuidSchema.safeParse(candidate).success) {
        docIdMatch = candidate;
      }
    }
    const ticket = url.searchParams.get("ticket");

    if ((!isChatPath && !docIdMatch) || !ticket || ticket.length < 16) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, ticket, docIdMatch);
    });
  });

  wss.on(
    "connection",
    (ws: WebSocket, _req: http.IncomingMessage, ticket: string, docId: string | null) => {
      if (docId) {
        const earlyQueue: RawData[] = [];
        let docHandler: ((data: RawData) => void) | null = null;
        let docWorkspaceId = "";
        let docConnected = false;

        // Đệm sớm binary frames trước khi await GETDEL & kiểm tra ACL/load Y.Doc
        ws.on("message", (data) => {
          if (docHandler) {
            docHandler(data);
          } else {
            earlyQueue.push(data);
          }
        });

        ws.on("close", () => {
          if (docConnected) {
            deps.metrics.wsActiveConnections.dec();
          }
          if (docWorkspaceId) {
            void releaseWorkspaceSubscription(docWorkspaceId);
          }
        });

        void (async () => {
          try {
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

            docWorkspaceId = parsed.workspaceId;
            docConnected = true;
            deps.metrics.wsActiveConnections.inc();
            await ensureWorkspaceSubscribed(parsed.workspaceId);

            await yjsDocs.handleAuthenticatedConnection({
              ws,
              docId,
              userId: parsed.userId,
              workspaceId: parsed.workspaceId,
              wsRole: parsed.role,
              earlyQueue,
              bindLiveHandler: (handler) => {
                docHandler = handler;
              },
            });
          } catch (err) {
            deps.logger.error({ err, docId }, "Yjs doc WebSocket setup failed");
            ws.close(4001, "WS_DOC_ERROR");
          }
        })();
        return;
      }

      const state: AuthenticatedSocketState = {
        ws,
        userId: "",
        workspaceId: "",
        role: "MEMBER",
        sessionId: "",
        tokenExp: 0,
        authenticated: false,
        earlyQueue: [],
        subscribedChannels: new Set(),
        pendingSendCount: 0,
        slowConsumerClosed: false,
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
        const channels = Array.from(state.subscribedChannels);
        const emptyChannels = removeAllSubscriptionsSync(state);
        void (async () => {
          await unsubscribeChannelTopics(state.workspaceId, emptyChannels);
          for (const chId of channels) {
            const chKey = channelSubKey(state.workspaceId, chId);
            const subs = channelSubscribers.get(chKey);
            const stillHere = subs
              ? Array.from(subs).some((s) => s.userId === state.userId)
              : false;
            if (!stillHere && state.userId) {
              await deps.redis.zrem(`presence:ch:${chId}`, state.userId).catch(() => 0);
            }
            if (subs && subs.size > 0 && channelPresenceMode.get(chKey) === "push") {
              schedulePresencePushBroadcast(state.workspaceId, chId);
            }
          }
          if (state.authenticated && state.workspaceId) {
            await releaseWorkspaceSubscription(state.workspaceId);
          }
        })();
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
          await ensureWorkspaceSubscribed(parsed.workspaceId);

          sendEnvelope(ws, "ws.ready", {
            userId: parsed.userId,
            workspaceId: parsed.workspaceId,
            role: parsed.role,
            sessionId: parsed.sessionId,
          });

          while (state.earlyQueue.length > 0) {
            const queued = state.earlyQueue.shift()!;
            await handleFrame(state, queued);
          }
        } catch (err) {
          deps.logger.error({ err }, "WebSocket authentication failed");
          ws.close(4001, "WS_AUTH_ERROR");
        }
      })();
    },
  );

  const expiryTimer = setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const conn of connections) {
      if (nowSec > conn.tokenExp + graceSeconds) {
        conn.ws.close(4002, "TOKEN_EXPIRED");
      }
    }
  }, 5000);

  const heartbeatTimer = setInterval(() => {
    void broadcastSeqSnapshot();
  }, heartbeatMs);

  async function revalidateSubscribedChannels(): Promise<void> {
    const byWs = new Map<string, Map<string, Set<string>>>();
    for (const conn of connections) {
      if (!conn.authenticated || conn.ws.readyState !== conn.ws.OPEN) continue;
      let usersMap = byWs.get(conn.workspaceId);
      if (!usersMap) {
        usersMap = new Map<string, Set<string>>();
        byWs.set(conn.workspaceId, usersMap);
      }
      let chSet = usersMap.get(conn.userId);
      if (!chSet) {
        chSet = new Set<string>();
        usersMap.set(conn.userId, chSet);
      }
      for (const ch of conn.subscribedChannels) chSet.add(ch);
    }

    for (const [wsId, usersMap] of byWs.entries()) {
      try {
        const checks = Array.from(usersMap.entries()).map(([userId, chSet]) => ({
          userId,
          channelIds: Array.from(chSet),
        }));
        const res = await fetch(`${internalApiUrl}/internal/v1/chat/subscriptions/revalidate`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": internalSecret,
          },
          body: JSON.stringify({ workspaceId: wsId, checks }),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as {
          activeUserIds: string[];
          allowedByUser: Record<string, string[]>;
        };
        const activeSet = new Set(data.activeUserIds);

        for (const conn of connections) {
          if (!conn.authenticated || conn.workspaceId !== wsId) continue;
          if (!activeSet.has(conn.userId)) {
            if (conn.ws.readyState === conn.ws.OPEN) {
              sendEnvelope(conn.ws, "ctrl:revoke", {
                reason: "WORKSPACE_ACCESS_REVOKED",
                workspaceId: wsId,
                userId: conn.userId,
              });
              conn.ws.close(4001, "WORKSPACE_ACCESS_REVOKED");
            }
            continue;
          }
          const allowed = new Set(data.allowedByUser[conn.userId] ?? []);
          for (const chId of Array.from(conn.subscribedChannels)) {
            if (!allowed.has(chId)) {
              await removeChannelSubscription(conn, chId);
              if (conn.ws.readyState === conn.ws.OPEN && !conn.slowConsumerClosed) {
                sendSocketEnvelope(conn, "ctrl:revoke", {
                  reason: "CHANNEL_ACCESS_REVOKED",
                  workspaceId: wsId,
                  channelId: chId,
                  userId: conn.userId,
                });
              }
            }
          }
        }
      } catch (err) {
        deps.logger.warn({ err, workspaceId: wsId }, "Failed periodic subscription revalidation");
      }
    }
  }

  const revalidateTimer = setInterval(() => {
    void revalidateSubscribedChannels();
    void yjsDocs.revalidateAllPeers();
  }, revalidateMs);

  return {
    server,
    wss,
    triggerHeartbeatNow: () => broadcastSeqSnapshot(),
    triggerRevalidateNow: async () => {
      await revalidateSubscribedChannels();
      await yjsDocs.revalidateAllPeers();
    },
    getSubscribedTopics: () => Array.from(subscribedTopics),
    getSubscribedDocTopics: () => yjsDocs.getSubscribedDocTopics(),
    getDocRoomStats: (workspaceId: string, docId: string) =>
      yjsDocs.getRoomStats(workspaceId, docId),
    getSlowConsumerDisconnects: () => slowConsumerDisconnects,
    simulateCrashWithoutFlush: async () => {
      clearInterval(expiryTimer);
      clearInterval(heartbeatTimer);
      clearInterval(revalidateTimer);
      for (const timer of hydrateTimers.values()) clearTimeout(timer);
      for (const timer of presenceDebounceTimers.values()) clearTimeout(timer);
      yjsDocs.dropAllWithoutFlush();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    close: async () => {
      clearInterval(expiryTimer);
      clearInterval(heartbeatTimer);
      clearInterval(revalidateTimer);
      for (const timer of hydrateTimers.values()) clearTimeout(timer);
      hydrateTimers.clear();
      hydrateQueues.clear();
      for (const timer of presenceDebounceTimers.values()) clearTimeout(timer);
      presenceDebounceTimers.clear();
      channelSubscribers.clear();
      await yjsDocs.flushAllAndClose();
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) {
          sendEnvelope(client, "ws.reconnect_hint", { reason: "GATEWAY_SHUTDOWN" });
          client.close(1001, "GATEWAY_SHUTDOWN");
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
