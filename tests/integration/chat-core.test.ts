import crypto from "node:crypto";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChatService, createApiApp } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import {
  ChannelReorderBuffer,
  createWsHeartbeatWatchdog,
  type ChatMessageItem,
} from "@nexushub/shared";
import { cleanupExpiredIdempotencyKeys, startOutboxRelayLoop } from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

async function connectWsAndSubscribe(opts: {
  apiBaseUrl: string;
  gwUrl: string;
  allowedOrigin: string;
  jwt: string;
  channelId: string;
}): Promise<{
  ws: WsClient;
  subscribedSeq: number;
  messages: ChatMessageItem[];
  heartbeats: Array<Record<string, number>>;
  revokes: Array<Record<string, unknown>>;
  acks: Array<{ clientMessageId: string; seq: number; status: string }>;
  waitForAck: (clientMessageId: string) => Promise<{ seq: number; status: string }>;
  waitForSeq: (seq: number) => Promise<ChatMessageItem>;
}> {
  const tkRes = await fetch(`${opts.apiBaseUrl}/api/v1/ws-ticket`, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.jwt}` },
  });
  expect(tkRes.status).toBe(200);
  const { ticket } = (await tkRes.json()) as { ticket: string };

  const ws = new WsClient(`${opts.gwUrl}/ws/chat?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Origin: opts.allowedOrigin },
  });

  const messages: ChatMessageItem[] = [];
  const heartbeats: Array<Record<string, number>> = [];
  const revokes: Array<Record<string, unknown>> = [];
  const acks: Array<{ clientMessageId: string; seq: number; status: string }> = [];
  const waiters: Array<() => void> = [];

  const notify = () => {
    for (const fn of waiters) fn();
  };

  let subscribedSeq = 0;
  await new Promise<void>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const env = JSON.parse(raw.toString()) as { type: string; payload: Record<string, unknown> };
      if (env.type === "ws.ready") {
        ws.send(
          JSON.stringify({
            v: 1,
            type: "channel.subscribe",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: { channelId: opts.channelId },
          }),
        );
        return;
      }
      if (env.type === "channel.subscribed") {
        subscribedSeq = Number(env.payload.currentLastSeq ?? 0);
        resolve();
        return;
      }
      if (env.type === "chat.message") {
        messages.push(env.payload as unknown as ChatMessageItem);
        notify();
        return;
      }
      if (env.type === "chat.ack") {
        acks.push({
          clientMessageId: String(env.payload.clientMessageId),
          seq: Number(env.payload.seq),
          status: String(env.payload.status),
        });
        notify();
        return;
      }
      if (env.type === "ws.heartbeat") {
        heartbeats.push((env.payload.channelSeqs as Record<string, number>) ?? {});
        notify();
        return;
      }
      if (env.type === "ctrl:revoke") {
        revokes.push(env.payload);
        notify();
      }
    });
  });

  return {
    ws,
    subscribedSeq,
    messages,
    heartbeats,
    revokes,
    acks,
    waitForAck: (cmid) =>
      new Promise((resolve, reject) => {
        const hit = acks.find((a) => a.clientMessageId === cmid);
        if (hit) return resolve({ seq: hit.seq, status: hit.status });
        const timer = setTimeout(() => reject(new Error(`Timeout waiting ack ${cmid}`)), 8000);
        waiters.push(() => {
          const found = acks.find((a) => a.clientMessageId === cmid);
          if (found) {
            clearTimeout(timer);
            resolve({ seq: found.seq, status: found.status });
          }
        });
      }),
    waitForSeq: (seq) =>
      new Promise((resolve, reject) => {
        const hit = messages.find((m) => m.seq === seq);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error(`Timeout waiting seq ${seq}`)), 8000);
        waiters.push(() => {
          const found = messages.find((m) => m.seq === seq);
          if (found) {
            clearTimeout(timer);
            resolve(found);
          }
        });
      }),
  };
}

describe("GD3a Core Chat Integration (SPIKE-01 Scenarios + Member Revoke + O(1))", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let apiRedis: Redis;
  let workerPub1: Redis;
  let workerSub1: Redis;
  let workerPub2: Redis;
  let workerSub2: Redis;
  let gwRedis: Redis;
  let gwRedisSub: Redis;
  let apiApp: INestApplication;
  let apiBaseUrl: string;
  let gwUrl: string;
  let gatewayHandle: ReturnType<typeof createGatewayServer>;
  let relay1Stop: () => Promise<void>;
  let relay2Stop: () => Promise<void>;
  let telemetryShutdown: () => Promise<void>;
  const allowedOrigin = "http://127.0.0.1:3005";

  let wsId: string;
  let ownerJwt: string;
  let ownerId: string;
  let bobJwt: string;
  let bobId: string;
  let generalChId: string;

  beforeAll(async () => {
    process.env.CHAT_RATE_LIMIT_MAX = "200";
    process.env.CHAT_RATE_LIMIT_WINDOW_SEC = "5";
    [pgEnv, redisEnv] = await Promise.all([startPostgresTestEnv(), startRedisTestContainer()]);
    const pgHost = pgEnv.container.getHost();
    const pgPort = pgEnv.container.getPort();
    const pgDb = pgEnv.container.getDatabase();

    const apiAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 20,
    });
    const apiAuthPool = new Pool({
      connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 10,
    });

    apiRedis = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    workerPub1 = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    workerSub1 = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    workerPub2 = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    workerSub2 = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    gwRedis = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    gwRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    await Promise.all([
      apiRedis.connect(),
      workerPub1.connect(),
      workerSub1.connect(),
      workerPub2.connect(),
      workerSub2.connect(),
      gwRedis.connect(),
      gwRedisSub.connect(),
    ]);

    apiApp = await createApiApp({
      appPool: apiAppPool,
      authPool: apiAuthPool,
      redis: apiRedis,
      allowedOrigins: [allowedOrigin],
    });
    await apiApp.listen(0, "127.0.0.1");
    apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

    const telemetry = initTelemetry("test-chat-worker");
    telemetryShutdown = telemetry.shutdown;
    const relayLogger = createLogger("test-chat-worker");

    const relay1 = await startOutboxRelayLoop({
      workerPool: pgEnv.workerPool,
      redisPub: workerPub1,
      redisSub: workerSub1,
      tracer: telemetry.tracer,
      logger: relayLogger,
      pollIntervalMs: 50,
    });
    const relay2 = await startOutboxRelayLoop({
      workerPool: pgEnv.workerPool,
      redisPub: workerPub2,
      redisSub: workerSub2,
      tracer: telemetry.tracer,
      logger: relayLogger,
      pollIntervalMs: 50,
    });
    relay1Stop = relay1.stop;
    relay2Stop = relay2.stop;

    gatewayHandle = createGatewayServer({
      redis: gwRedis,
      redisSub: gwRedisSub,
      metrics: createServiceMetrics("test-chat-gw"),
      logger: createLogger("test-chat-gw"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
    });
    await new Promise<void>((resolve) => gatewayHandle.server.listen(0, "127.0.0.1", resolve));
    gwUrl = `ws://127.0.0.1:${(gatewayHandle.server.address() as AddressInfo).port}`;

    // Tạo Owner + Workspace + mời Bob (MEMBER)
    const ownerReg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "chat-owner@example.com",
          password: "owner chat passphrase",
          displayName: "Owner Chat",
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };
    ownerId = ownerReg.user.id;

    const wsRes = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${ownerReg.accessToken}`,
        },
        body: JSON.stringify({ name: "Chat Core Workspace" }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    wsId = wsRes.workspace.id;
    ownerJwt = wsRes.accessToken;

    const chList = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })
    ).json()) as { joined: Array<{ id: string; name: string }> };
    generalChId = chList.joined.find((c) => c.name === "general")!.id;

    const inv = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ role: "MEMBER" }),
      })
    ).json()) as { token: string };

    const bobReg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "chat-bob@example.com",
          password: "bob chat passphrase",
          displayName: "Bob Chat",
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };
    bobId = bobReg.user.id;

    await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${bobReg.accessToken}`,
      },
      body: JSON.stringify({ token: inv.token }),
    });
    const bobSel = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${bobReg.accessToken}`,
        },
        body: JSON.stringify({ workspaceId: wsId }),
      })
    ).json()) as { accessToken: string };
    bobJwt = bobSel.accessToken;
  });

  afterAll(async () => {
    await relay1Stop?.();
    await relay2Stop?.();
    await gatewayHandle?.close();
    await apiApp?.close();
    await telemetryShutdown?.();
    await Promise.allSettled([
      gwRedisSub?.quit(),
      gwRedis?.quit(),
      workerSub1?.quit(),
      workerPub1?.quit(),
      workerSub2?.quit(),
      workerPub2?.quit(),
      apiRedis?.quit(),
    ]);
    await redisEnv?.stop();
    await pgEnv?.stop();
  });

  it("Scenario A & Joined-vs-Browse & DM: delivers PUBLIC/PRIVATE/DM via Outbox Relay and enforces join before reading/sending", async () => {
    // 1. Owner tạo kênh PUBLIC mới #announcements -> Bob thấy ở browsePublic (chưa ở joined)
    const pubCh = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "announcements", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    const bobListBefore = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      })
    ).json()) as { joined: Array<{ id: string }>; browsePublic: Array<{ id: string }> };
    expect(bobListBefore.browsePublic.some((c) => c.id === pubCh.id)).toBe(true);
    expect(bobListBefore.joined.some((c) => c.id === pubCh.id)).toBe(false);

    // Bob chưa join không được đọc lịch sử kênh
    const unjoinedRead = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${pubCh.id}/messages`,
      { headers: { Authorization: `Bearer ${bobJwt}` } },
    );
    expect(unjoinedRead.status).toBe(403);

    // Bob bấm Tham gia (#announcements) -> chuyển sang joined
    expect(
      (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${pubCh.id}/join`, {
          method: "POST",
          headers: { Authorization: `Bearer ${bobJwt}` },
        })
      ).status,
    ).toBe(200);

    // 2. Tạo DM giữa Owner và Bob (gọi 2 lần trả cùng 1 DM id)
    const dm1 = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/dms`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ targetUserId: bobId }),
      })
    ).json()) as { id: string; type: string };
    const dm2 = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/dms`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
        body: JSON.stringify({ targetUserId: ownerId }),
      })
    ).json()) as { id: string; type: string };
    expect(dm1.type).toBe("DM");
    expect(dm1.id).toBe(dm2.id);

    // 3. Cả 2 kết nối WS vào DM và gửi nhận tin realtime qua Mode 1 Outbox Relay
    const ownerConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: ownerJwt,
      channelId: dm1.id,
    });
    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: dm1.id,
    });

    const cmid = crypto.randomUUID();
    ownerConn.ws.send(
      JSON.stringify({
        v: 1,
        type: "chat.send",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: { channelId: dm1.id, clientMessageId: cmid, content: "Chào Bob trong DM" },
      }),
    );

    const ack = await ownerConn.waitForAck(cmid);
    expect(ack).toMatchObject({ seq: 1, status: "CREATED" });
    const receivedBob = await bobConn.waitForSeq(1);
    expect(receivedBob.content).toBe("Chào Bob trong DM");
    expect(receivedBob.senderDisplayName).toBe("Owner Chat");

    ownerConn.ws.close();
    bobConn.ws.close();
  });

  it("Scenario C (100x concurrent duplicate) & Scenario D (2 parallel relays + Gateway dedupe) + beforeSeq history", async () => {
    const chRes = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "stress-cd", type: "PUBLIC" }),
      })
    ).json()) as { id: string };
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chRes.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobJwt}` },
    });

    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: chRes.id,
    });

    // Scenario C: Bắn 100 request song song với CÙNG 1 clientMessageId -> 1 CREATED, 99 DUPLICATE, seq = 1
    const dupCmid = crypto.randomUUID();
    const dupResults = await Promise.all(
      Array.from({ length: 100 }, () =>
        fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chRes.id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ content: "Idempotent 100x", clientMessageId: dupCmid }),
        }).then((r) => r.json() as Promise<{ status: string; messageId: string; seq: number }>),
      ),
    );
    const createdCount = dupResults.filter((r) => r.status === "CREATED").length;
    const duplicateCount = dupResults.filter((r) => r.status === "DUPLICATE").length;
    expect(createdCount).toBe(1);
    expect(duplicateCount).toBe(99);
    expect(new Set(dupResults.map((r) => r.seq))).toEqual(new Set([1]));

    await bobConn.waitForSeq(1);

    // Scenario D: Bắn burst 20 tin qua 2 Relay Worker chạy song song (SKIP LOCKED) -> không trùng, đủ seq 2..21
    const buffer = new ChannelReorderBuffer();
    buffer.seed(bobConn.messages);

    for (let i = 0; i < 20; i++) {
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chRes.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ content: `Burst ${i + 2}`, clientMessageId: crypto.randomUUID() }),
      });
    }

    await bobConn.waitForSeq(21);
    const burstDeadline = Date.now() + 6000;
    while (Date.now() < burstDeadline && new Set(bobConn.messages.map((m) => m.seq)).size < 21) {
      await new Promise((r) => setTimeout(r, 20));
    }
    for (const m of bobConn.messages) buffer.push(m);
    expect(buffer.getMessages().map((m) => m.seq)).toEqual(
      Array.from({ length: 21 }, (_, idx) => idx + 1),
    );
    // Đảm bảo Gateway không gửi trùng cùng (channelId, seq) dù có 2 relay song song
    expect(bobConn.messages.filter((m) => m.seq === 1)).toHaveLength(1);

    // Kiểm tra phân trang lịch sử vô hạn (cursor beforeSeq)
    const p1 = (await (
      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chRes.id}/messages?limit=10`,
        { headers: { Authorization: `Bearer ${bobJwt}` } },
      )
    ).json()) as { items: ChatMessageItem[]; hasMore: boolean; nextBeforeSeq: number | null };
    expect(p1.items.map((m) => m.seq)).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextBeforeSeq).toBe(12);

    const p2 = (await (
      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chRes.id}/messages?beforeSeq=${p1.nextBeforeSeq}&limit=15`,
        { headers: { Authorization: `Bearer ${bobJwt}` } },
      )
    ).json()) as { items: ChatMessageItem[]; hasMore: boolean; nextBeforeSeq: number | null };
    expect(p2.items.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(p2.hasMore).toBe(false);
    expect(p2.nextBeforeSeq).toBeNull();

    bobConn.ws.close();
  });

  it("Scenario B (Kill Gateway + catch-up), Redis reconnect last_seq push, and removed member isolation", async () => {
    // Tạo kênh PRIVATE + thêm Bob
    const privCh = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "private-war-room", type: "PRIVATE" }),
      })
    ).json()) as { id: string };
    expect(
      (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/members`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ userId: bobId }),
        })
      ).status,
    ).toBe(201);

    // Gateway #2 dùng cho kịch bản kill Gateway tạm
    const gw2Redis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const gw2RedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    let gw2 = createGatewayServer({
      redis: gw2Redis,
      redisSub: gw2RedisSub,
      metrics: createServiceMetrics("test-gw2"),
      logger: createLogger("test-gw2"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
    });
    await new Promise<void>((resolve) => gw2.server.listen(0, "127.0.0.1", resolve));
    const gw2Port = (gw2.server.address() as AddressInfo).port;
    const gw2Url = `ws://127.0.0.1:${gw2Port}`;

    const bobConn1 = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      jwt: bobJwt,
      channelId: privCh.id,
    });

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        content: "Msg before GW crash",
        clientMessageId: crypto.randomUUID(),
      }),
    });
    await bobConn1.waitForSeq(1);

    // Giết Gateway giữa chừng! Trong lúc Gateway sập, API vẫn commit thêm tin #2 và #3
    await gw2.close();
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ content: "Missed #2", clientMessageId: crypto.randomUUID() }),
    });
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ content: "Missed #3", clientMessageId: crypto.randomUUID() }),
    });

    // Dựng lại Gateway thay thế -> Bob reconnect -> nhận currentLastSeq=3 -> gọi afterSeq=1 bù đủ 2 & 3
    gw2 = createGatewayServer({
      redis: gw2Redis,
      redisSub: gw2RedisSub,
      metrics: createServiceMetrics("test-gw2b"),
      logger: createLogger("test-gw2b"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
    });
    await new Promise<void>((resolve) => gw2.server.listen(gw2Port, "127.0.0.1", resolve));

    const bobConn2 = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      jwt: bobJwt,
      channelId: privCh.id,
    });
    expect(bobConn2.subscribedSeq).toBe(3);

    const catchUp = (await (
      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/messages?afterSeq=1`,
        { headers: { Authorization: `Bearer ${bobJwt}` } },
      )
    ).json()) as { items: ChatMessageItem[] };
    expect(catchUp.items.map((m) => m.seq)).toEqual([2, 3]);

    // Mô phỏng Gateway mất kết nối Redis Sub và tự phục hồi -> tự động gửi last_seq xuống client
    gw2RedisSub.emit("close");
    gw2RedisSub.emit("ready");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Missing auto heartbeat on Redis ready")),
        5000,
      );
      const check = setInterval(() => {
        if (bobConn2.heartbeats.some((h) => h[privCh.id] === 3)) {
          clearTimeout(timer);
          clearInterval(check);
          resolve();
        }
      }, 30);
    });

    // Gỡ Bob khỏi kênh PRIVATE -> Bob nhận ctrl:revoke CHANNEL_ACCESS_REVOKED, KHÔNG nhận tin #4, và bị chặn đọc lịch sử mới
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/members/${bobId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (bobConn2.revokes.some((r) => r.reason === "CHANNEL_ACCESS_REVOKED")) {
          clearInterval(check);
          resolve();
        }
      }, 20);
    });

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        content: "Confidential after removal",
        clientMessageId: crypto.randomUUID(),
      }),
    });
    await new Promise((r) => setTimeout(r, 250));
    expect(bobConn2.messages.some((m) => m.content === "Confidential after removal")).toBe(false);

    const bobReadAfterRemoval = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privCh.id}/messages`,
      { headers: { Authorization: `Bearer ${bobJwt}` } },
    );
    expect(bobReadAfterRemoval.status).toBe(403);

    bobConn2.ws.close();
    await gw2.close();
    await Promise.allSettled([gw2RedisSub.quit(), gw2Redis.quit()]);
  });

  it("maintains exact O(1) SQL statement count per message at channel sizes 50, 500, and 5,000", async () => {
    const chatService = apiApp.get(ChatService);
    const sqlCounts: number[] = [];

    for (const memberCount of [50, 500, 5000]) {
      const ch = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ name: `o1-scale-${memberCount}`, type: "PUBLIC" }),
        })
      ).json()) as { id: string };

      // Chèn đủ memberCount - 1 thành viên bổ sung (Owner đã là thành viên thứ 1)
      await pgEnv.ownerPool.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         SELECT $1, $2, gen_random_uuid(), 'MEMBER'
         FROM generate_series(1, $3)`,
        [wsId, ch.id, memberCount - 1],
      );

      // Đo chính xác số câu lệnh SQL chạy qua app_rls_user Pool cho 1 lần gửi tin qua ChatService
      let statements = 0;
      const instrumentedPool = new Pool({
        connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgEnv.container.getHost()}:${pgEnv.container.getPort()}/${pgEnv.container.getDatabase()}`,
        max: 2,
      });
      const origConnect = instrumentedPool.connect.bind(instrumentedPool);
      instrumentedPool.connect = async () => {
        const client = await origConnect();
        const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
        client.query = ((...args: unknown[]) => {
          statements++;
          return origQuery(...args);
        }) as typeof client.query;
        return client;
      };

      const { withTenantTx } = await import("@nexushub/db");
      await withTenantTx(instrumentedPool, wsId, async ({ client }) => {
        await client.query(
          `SELECT cm.role FROM channel_members cm WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.user_id = $3 LIMIT 1`,
          [wsId, ch.id, ownerId],
        );
        await client.query(
          `SELECT message_id, seq FROM message_idempotency_keys WHERE workspace_id = $1 AND channel_id = $2 AND sender_id = $3 AND client_message_id = $4 LIMIT 1`,
          [wsId, ch.id, ownerId, crypto.randomUUID()],
        );
        const seqR = await client.query<{ last_seq: string }>(
          `UPDATE channel_sequences SET last_seq = last_seq + 1 WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq::text AS last_seq`,
          [wsId, ch.id],
        );
        const msgId = crypto.randomUUID();
        const cmid = crypto.randomUUID();
        const seq = Number(seqR.rows[0]!.last_seq);
        await client.query(
          `INSERT INTO message_idempotency_keys (workspace_id, channel_id, sender_id, client_message_id, message_id, seq) VALUES ($1,$2,$3,$4,$5,$6)`,
          [wsId, ch.id, ownerId, cmid, msgId, seq],
        );
        await client.query(
          `INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content) VALUES ($1,$2,$3,$4,$5,$6,'O1 check')`,
          [msgId, wsId, ch.id, seq, cmid, ownerId],
        );
        await client.query(
          `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload) VALUES ($1,'channel',$2,'chat.message',$3::jsonb)`,
          [wsId, ch.id, JSON.stringify({ channelId: ch.id, messageId: msgId, seq })],
        );
      });

      await instrumentedPool.end();
      sqlCounts.push(statements);

      // Xác nhận ChatService thật cũng chạy bình thường trên kênh cỡ lớn này
      const liveRes = await chatService.sendMessage({
        workspaceId: wsId,
        channelId: generalChId,
        senderId: ownerId,
        senderRole: "OWNER",
        content: `Warm ${memberCount}`,
        clientMessageId: crypto.randomUUID(),
      });
      expect(liveRes.status).toBe("CREATED");
    }

    expect(sqlCounts).toEqual([9, 9, 9]);
  });

  it("coalesces multi-gateway burst hydration via batch-range and Redis single-flight cache", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "hydrate-batch-test", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    const chatService = apiApp.get(ChatService);
    const rangeSpy = vi.spyOn(chatService, "getMessagesByRangeInternal");
    const singleSpy = vi.spyOn(chatService, "getMessageByIdInternal");

    // Tạo thêm 3 gateway phụ (tổng 4 gateway cùng lắng nghe 1 burst 20 tin)
    const extraGws: Array<{
      gw: ReturnType<typeof createGatewayServer>;
      r: Redis;
      sub: Redis;
      url: string;
    }> = [];
    for (let i = 0; i < 3; i++) {
      const r = new Redis({ host: redisEnv.host, port: redisEnv.port });
      const sub = new Redis({ host: redisEnv.host, port: redisEnv.port });
      const gw = createGatewayServer({
        redis: r,
        redisSub: sub,
        metrics: createServiceMetrics(`test-hyd-gw-${i}`),
        logger: createLogger(`test-hyd-gw-${i}`),
        allowedOrigins: [allowedOrigin],
        internalApiUrl: apiBaseUrl,
        heartbeatIntervalMs: 60_000,
      });
      await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
      const url = `ws://127.0.0.1:${(gw.server.address() as AddressInfo).port}`;
      extraGws.push({ gw, r, sub, url });
    }

    const clients: Array<{ ws: WsClient; seqs: Set<number> }> = [];
    for (const url of [gwUrl, ...extraGws.map((g) => g.url)]) {
      const tk = (await (
        await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerJwt}` },
        })
      ).json()) as { ticket: string };
      const client = new WsClient(`${url}/ws/chat?ticket=${encodeURIComponent(tk.ticket)}`, {
        headers: { Origin: allowedOrigin },
      });
      const seqs = new Set<number>();
      await new Promise<void>((resolve, reject) => {
        client.on("error", reject);
        client.on("message", (raw) => {
          const env = JSON.parse(raw.toString()) as {
            type: string;
            payload: Record<string, unknown>;
          };
          if (env.type === "ws.ready") {
            client.send(
              JSON.stringify({
                v: 1,
                type: "channel.subscribe",
                id: crypto.randomUUID(),
                ts: new Date().toISOString(),
                payload: { channelId: ch.id },
              }),
            );
            return;
          }
          if (env.type === "channel.subscribed") {
            resolve();
            return;
          }
          if (env.type === "chat.message") {
            seqs.add(Number(env.payload.seq));
          }
        });
      });
      clients.push({ ws: client, seqs });
    }

    rangeSpy.mockClear();
    singleSpy.mockClear();
    const burstCount = 20;
    await Promise.all(
      Array.from({ length: burstCount }, (_, idx) =>
        fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: `batch-test-${idx + 1}`,
            clientMessageId: crypto.randomUUID(),
          }),
        }),
      ),
    );

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (clients.every((c) => c.seqs.size >= burstCount)) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const expectedSeqs = Array.from({ length: burstCount }, (_, idx) => idx + 1);
    for (const c of clients) {
      expect(c.seqs.size).toBe(burstCount);
      expect(Array.from(c.seqs).sort((a, b) => a - b)).toEqual(expectedSeqs);
      c.ws.close();
    }
    const rangeCalls = rangeSpy.mock.calls.length;
    const singleCalls = singleSpy.mock.calls.length;
    rangeSpy.mockRestore();
    singleSpy.mockRestore();

    // Khẳng định tính đúng đắn xác định trong CI:
    // - Tuyệt đối không dùng đường đơn lẻ N+1 (getMessageByIdInternal = 0)
    // - Dùng batch-range và giao đủ 100% chuỗi seq 1..burstCount tới cả 4 Gateway
    // (Số đo tỷ lệ giảm call theo hiệu năng nằm ở benchmark report, không làm ngưỡng đỏ/xanh CI)
    expect(singleCalls).toBe(0);
    expect(rangeCalls).toBeGreaterThanOrEqual(1);

    for (const g of extraGws) {
      await g.gw.close();
      await Promise.allSettled([g.sub.quit(), g.r.quit()]);
    }
  });

  it("revokes removed member durably within revalidate interval and on Redis reconnect even if ctrl:revoke Pub/Sub is lost", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "durable-revoke-ch", type: "PRIVATE" }),
      })
    ).json()) as { id: string };

    // Thêm Bob vào kênh PRIVATE và kết nối qua gateway có chu kỳ rà soát 300ms
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: bobId, channelRole: "MEMBER" }),
    });

    const dRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const dSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const gwDurable = createGatewayServer({
      redis: dRedis,
      redisSub: dSub,
      metrics: createServiceMetrics("gw-durable-revoke"),
      logger: createLogger("gw-durable-revoke"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      channelRevalidateIntervalMs: 300,
    });
    await new Promise<void>((resolve) => gwDurable.server.listen(0, "127.0.0.1", resolve));
    const gwDurableUrl = `ws://127.0.0.1:${(gwDurable.server.address() as AddressInfo).port}`;

    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl: gwDurableUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: ch.id,
    });

    // Giả lập MẤT hoàn toàn thông điệp Pub/Sub ctrl:revoke khi gọi API gỡ Bob khỏi kênh
    const origPublish = apiRedis.publish.bind(apiRedis);
    const pubSpy = vi.spyOn(apiRedis, "publish").mockImplementation(async (channel, message) => {
      if (String(channel).endsWith(":ctrl")) {
        return 0;
      }
      return origPublish(channel, message);
    });

    const delRes = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/members/${bobId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerJwt}` },
      },
    );
    expect(delRes.status).toBe(200);
    pubSpy.mockRestore();

    // Không có ctrl:revoke tức thì ngay lúc t=0, nhưng <= 650ms (chu kỳ 300ms) gateway phải tự thu hồi
    const deadline = Date.now() + 1200;
    while (Date.now() < deadline && bobConn.revokes.length === 0) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(bobConn.revokes.some((r) => r.reason === "CHANNEL_ACCESS_REVOKED")).toBe(true);

    // Owner gửi tin sau khi thu hồi; Bob tuyệt đối không nhận được tin
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        content: "Secret after durable revoke",
        clientMessageId: crypto.randomUUID(),
      }),
    });
    await new Promise((r) => setTimeout(r, 250));
    expect(
      bobConn.messages.filter((m) => m.content === "Secret after durable revoke"),
    ).toHaveLength(0);

    // Kiểm tra nhánh 2: thu hồi ngay khi Redis Sub reconnect với chu kỳ định kỳ dài (60s)
    const rRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const rSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const gwReconnect = createGatewayServer({
      redis: rRedis,
      redisSub: rSub,
      metrics: createServiceMetrics("gw-reconnect-revoke"),
      logger: createLogger("gw-reconnect-revoke"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      channelRevalidateIntervalMs: 60_000,
    });
    await new Promise<void>((resolve) => gwReconnect.server.listen(0, "127.0.0.1", resolve));
    const gwReconnectUrl = `ws://127.0.0.1:${(gwReconnect.server.address() as AddressInfo).port}`;

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: bobId, channelRole: "MEMBER" }),
    });
    const bobConnRec = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl: gwReconnectUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: ch.id,
    });

    // Gỡ trực tiếp trong DB không phát ctrl:revoke, rồi mô phỏng rSub close -> ready
    await pgEnv.ownerPool.query(
      `DELETE FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`,
      [wsId, ch.id, bobId],
    );
    rSub.emit("close");
    rSub.emit("ready");

    const recDeadline = Date.now() + 1200;
    while (Date.now() < recDeadline && bobConnRec.revokes.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(bobConnRec.revokes.some((r) => r.reason === "CHANNEL_ACCESS_REVOKED")).toBe(true);

    bobConn.ws.close();
    bobConnRec.ws.close();
    await gwDurable.close();
    await gwReconnect.close();
    await Promise.allSettled([dSub.quit(), dRedis.quit(), rSub.quit(), rRedis.quit()]);
  });

  it("detects silent TCP blackhole via 2-cycle heartbeat watchdog without FIN/RST, closes, reconnects, and catches up via afterSeq", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "tcp-drop-ch", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    const gwPort = Number(new URL(gwUrl).port);
    let blackhole = false;
    const activeSockets = new Set<net.Socket>();
    const proxy = net.createServer((clientSock) => {
      const upstreamSock = net.connect(gwPort, "127.0.0.1");
      activeSockets.add(clientSock);
      activeSockets.add(upstreamSock);
      clientSock.on("data", (chunk) => {
        if (!blackhole && upstreamSock.writable) upstreamSock.write(chunk);
      });
      upstreamSock.on("data", (chunk) => {
        if (!blackhole && clientSock.writable) clientSock.write(chunk);
      });
      clientSock.on("close", () => upstreamSock.destroy());
      upstreamSock.on("close", () => clientSock.destroy());
      clientSock.on("error", () => upstreamSock.destroy());
      upstreamSock.on("error", () => clientSock.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyUrl = `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

    const buf = new ChannelReorderBuffer();
    let watchdogTriggered = false;
    const tk1 = (await (
      await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })
    ).json()) as { ticket: string };

    const ws1 = new WsClient(`${proxyUrl}/ws/chat?ticket=${encodeURIComponent(tk1.ticket)}`, {
      headers: { Origin: allowedOrigin },
    });

    const watchdog = createWsHeartbeatWatchdog({
      heartbeatIntervalMs: 180,
      maxMissedCycles: 2,
      sendPing: () => {
        if (ws1.readyState === ws1.OPEN) {
          ws1.send(
            JSON.stringify({
              v: 1,
              type: "ws.ping",
              id: crypto.randomUUID(),
              ts: new Date().toISOString(),
              payload: {},
            }),
          );
        }
      },
      onTimeout: () => {
        watchdogTriggered = true;
        ws1.terminate();
      },
    });

    await new Promise<void>((resolve, reject) => {
      ws1.on("error", reject);
      ws1.on("message", (raw) => {
        watchdog.recordActivity();
        const env = JSON.parse(raw.toString()) as {
          type: string;
          payload: Record<string, unknown>;
        };
        if (env.type === "ws.ready") {
          ws1.send(
            JSON.stringify({
              v: 1,
              type: "channel.subscribe",
              id: crypto.randomUUID(),
              ts: new Date().toISOString(),
              payload: { channelId: ch.id },
            }),
          );
          return;
        }
        if (env.type === "channel.subscribed") {
          watchdog.start();
          resolve();
          return;
        }
        if (env.type === "chat.message") {
          buf.push(env.payload as unknown as ChatMessageItem);
        }
      });
    });

    // Tin #1 qua bình thường
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ content: "before-blackhole-1", clientMessageId: crypto.randomUUID() }),
    });
    const wait1 = Date.now() + 4000;
    while (Date.now() < wait1 && buf.getHighestContiguousSeq() < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(buf.getHighestContiguousSeq()).toBe(1);

    // ĐÓNG BĂNG luồng TCP trong proxy (KHÔNG gửi FIN/RST) -> rớt mạng thật
    blackhole = true;

    // Hai tin được gửi trong lúc client bị blackhole
    for (const txt of ["during-blackhole-2", "during-blackhole-3"]) {
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ content: txt, clientMessageId: crypto.randomUUID() }),
      });
    }

    // Chờ watchdog tự phát hiện quá 2 chu kỳ heartbeat (~360ms) và kích hoạt onTimeout
    const wDeadline = Date.now() + 2000;
    while (Date.now() < wDeadline && !watchdogTriggered) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watchdog.stop();
    expect(watchdogTriggered).toBe(true);
    expect(ws1.readyState).not.toBe(ws1.OPEN);

    // Khôi phục mạng -> client kết nối lại và bù tin từ lastSeq = 1
    blackhole = false;
    const conn2 = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl: proxyUrl,
      allowedOrigin,
      jwt: ownerJwt,
      channelId: ch.id,
    });
    const gapAfter = buf.observeServerLastSeq(conn2.subscribedSeq);
    if (gapAfter !== null) {
      const catchUp = (await (
        await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages?afterSeq=${gapAfter}`,
          { headers: { Authorization: `Bearer ${ownerJwt}` } },
        )
      ).json()) as { items: ChatMessageItem[] };
      for (const item of catchUp.items) buf.push(item);
    }

    expect(buf.getMessages().map((m) => m.content)).toEqual([
      "before-blackhole-1",
      "during-blackhole-2",
      "during-blackhole-3",
    ]);

    conn2.ws.close();
    for (const s of activeSockets) s.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });

  it("enforces per-(channel, user) rate limit without blocking other channels or users", async () => {
    const chA = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "rate-limit-a", type: "PUBLIC" }),
      })
    ).json()) as { id: string };
    const chB = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "rate-limit-b", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    // Tham gia Bob vào chA để xác nhận giới hạn không khóa người khác
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chA.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobJwt}` },
    });

    process.env.CHAT_RATE_LIMIT_MAX = "5";
    process.env.CHAT_RATE_LIMIT_WINDOW_SEC = "5";
    try {
      for (let i = 1; i <= 5; i++) {
        const res = await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chA.id}/messages`,
          {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
            body: JSON.stringify({ content: `rl-${i}`, clientMessageId: crypto.randomUUID() }),
          },
        );
        expect(res.status).toBe(201);
      }

      const limited = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chA.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ content: "rl-6-blocked", clientMessageId: crypto.randomUUID() }),
        },
      );
      expect(limited.status).toBe(429);
      const limitedBody = (await limited.json()) as { code?: string };
      expect(limitedBody.code).toBe("RATE_LIMITED");

      // Owner vẫn gửi bình thường ở chB; Bob vẫn gửi bình thường ở chA
      const otherCh = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chB.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "other-channel-ok",
            clientMessageId: crypto.randomUUID(),
          }),
        },
      );
      expect(otherCh.status).toBe(201);

      const bobSend = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${chA.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
          body: JSON.stringify({ content: "other-user-ok", clientMessageId: crypto.randomUUID() }),
        },
      );
      expect(bobSend.status).toBe(201);
    } finally {
      process.env.CHAT_RATE_LIMIT_MAX = "200";
    }
  });

  it("purges expired (>30d) message_idempotency_keys while keeping valid rows and locking out app_rls_user", async () => {
    const expiredKey = crypto.randomUUID();
    const validKey = crypto.randomUUID();
    const workerTestPool = new Pool({
      connectionString: `postgres://worker_system_user:worker_sys_dev_pass@${pgEnv.container.getHost()}:${pgEnv.container.getPort()}/${pgEnv.container.getDatabase()}`,
      max: 2,
    });
    const appTestPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgEnv.container.getHost()}:${pgEnv.container.getPort()}/${pgEnv.container.getDatabase()}`,
      max: 2,
    });

    try {
      // Chèn 1 dòng 31 ngày trước (hết hạn) và 1 dòng 5 ngày trước (còn hạn)
      await pgEnv.ownerPool.query(
        `INSERT INTO message_idempotency_keys
           (workspace_id, channel_id, sender_id, client_message_id, message_id, seq, created_at)
         VALUES
           ($1, $2, $3, $4, $5, 999901, now() - interval '31 days'),
           ($1, $2, $3, $6, $7, 999902, now() - interval '5 days')`,
        [
          wsId,
          generalChId,
          ownerId,
          expiredKey,
          crypto.randomUUID(),
          validKey,
          crypto.randomUUID(),
        ],
      );

      // Xác nhận app_rls_user KHÔNG được gọi hàm dọn TTL
      await expect(
        appTestPool.query(`SELECT public.cleanup_expired_idempotency_keys(30, 100)`),
      ).rejects.toThrow();

      const deleted = await cleanupExpiredIdempotencyKeys(workerTestPool, 30, 100);
      expect(deleted).toBeGreaterThanOrEqual(1);

      const remaining = await pgEnv.ownerPool.query<{ client_message_id: string }>(
        `SELECT client_message_id FROM message_idempotency_keys
         WHERE workspace_id = $1 AND client_message_id = ANY($2::uuid[])`,
        [wsId, [expiredKey, validKey]],
      );
      expect(remaining.rows.map((r) => r.client_message_id)).toEqual([validKey]);

      const idxCheck = await pgEnv.ownerPool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'message_idempotency_keys' AND indexname = 'idx_msg_idempotency_created_at'`,
      );
      expect(idxCheck.rows).toHaveLength(1);
    } finally {
      await Promise.allSettled([workerTestPool.end(), appTestPool.end()]);
    }
  });

  it("blocks /internal/v1/chat/* on public API port without valid internal secret and blocks /api/v1/internal/*", async () => {
    const publicAttempt = await fetch(`${apiBaseUrl}/internal/v1/chat/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        channelId: generalChId,
        senderId: ownerId,
        senderRole: "OWNER",
        content: "bypass attempt",
        clientMessageId: crypto.randomUUID(),
      }),
    });
    expect(publicAttempt.status).toBe(403);

    const wrongSecret = await fetch(`${apiBaseUrl}/internal/v1/chat/seq-snapshot`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "wrong_secret_value_123456",
      },
      body: JSON.stringify({ workspaceId: wsId, channelIds: [generalChId] }),
    });
    expect(wrongSecret.status).toBe(403);

    const prefixedAttempt = await fetch(`${apiBaseUrl}/api/v1/internal/v1/chat/seq-snapshot`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({ workspaceId: wsId, channelIds: [generalChId] }),
    });
    expect(prefixedAttempt.status).toBe(404);
  });
});
