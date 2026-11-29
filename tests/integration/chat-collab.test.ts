import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatService, createApiApp } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import {
  ChannelReorderBuffer,
  type ChatMessageItem,
  type UnreadChannelSummaryItem,
} from "@nexushub/shared";
import { startOutboxRelayLoop } from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

async function registerAndJoinWorkspace(opts: {
  apiBaseUrl: string;
  wsId: string;
  ownerJwt: string;
  email: string;
  displayName: string;
  role: "ADMIN" | "MEMBER" | "GUEST";
  scopedChannelIds?: string[];
}): Promise<{ userId: string; jwt: string }> {
  const reg = (await (
    await fetch(`${opts.apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: opts.email,
        password: "gd3b collab secure pass",
        displayName: opts.displayName,
      }),
    })
  ).json()) as { accessToken: string; user: { id: string } };

  const inv = (await (
    await fetch(`${opts.apiBaseUrl}/api/v1/workspaces/${opts.wsId}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${opts.ownerJwt}` },
      body: JSON.stringify({
        role: opts.role,
        scopedResourceGrants: {
          channelIds: opts.scopedChannelIds ?? [],
          docIds: [],
          wikiSpaceIds: [],
        },
      }),
    })
  ).json()) as { token: string };

  await fetch(`${opts.apiBaseUrl}/api/v1/invites/accept`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${reg.accessToken}`,
    },
    body: JSON.stringify({ token: inv.token }),
  });

  const sel = (await (
    await fetch(`${opts.apiBaseUrl}/api/v1/auth/select-workspace`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${reg.accessToken}`,
      },
      body: JSON.stringify({ workspaceId: opts.wsId }),
    })
  ).json()) as { accessToken: string };

  return { userId: reg.user.id, jwt: sel.accessToken };
}

async function connectWsAndSubscribe(opts: {
  apiBaseUrl: string;
  gwUrl: string;
  allowedOrigin: string;
  jwt: string;
  channelId: string;
}) {
  const tk = (await (
    await fetch(`${opts.apiBaseUrl}/api/v1/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.jwt}` },
    })
  ).json()) as { ticket: string };

  const ws = new WsClient(`${opts.gwUrl}/ws/chat?ticket=${encodeURIComponent(tk.ticket)}`, {
    headers: { Origin: opts.allowedOrigin },
  });

  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const w of waiters) w();
  };

  await new Promise<void>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const env = JSON.parse(raw.toString()) as { type: string; payload: Record<string, unknown> };
      events.push(env);
      notify();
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
        resolve();
      }
    });
  });

  return {
    ws,
    events,
    waitForEvent: (
      predicate: (evt: { type: string; payload: Record<string, unknown> }) => boolean,
    ) =>
      new Promise<{ type: string; payload: Record<string, unknown> }>((resolve, reject) => {
        const hit = events.find(predicate);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error("Timeout waiting WS event")), 6000);
        waiters.push(() => {
          const found = events.find(predicate);
          if (found) {
            clearTimeout(timer);
            resolve(found);
          }
        });
      }),
  };
}

describe("GD3b Collaboration Integration (Edit/Delete, Threads, Reactions, Mentions, Unread, O(1))", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let apiRedis: Redis;
  let workerPub: Redis;
  let workerSub: Redis;
  let gwRedis: Redis;
  let gwRedisSub: Redis;
  let apiApp: INestApplication;
  let apiBaseUrl: string;
  let gwUrl: string;
  let gatewayHandle: ReturnType<typeof createGatewayServer>;
  let relayStop: () => Promise<void>;
  let telemetryShutdown: () => Promise<void>;
  const allowedOrigin = "http://127.0.0.1:3005";

  let wsId: string;
  let ownerId: string;
  let ownerJwt: string;
  let bobId: string;
  let bobJwt: string;
  let adminJwt: string;
  let outsiderId: string;

  beforeAll(async () => {
    process.env.CHAT_RATE_LIMIT_MAX = "200";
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
    workerPub = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    workerSub = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    gwRedis = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    gwRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    await Promise.all([
      apiRedis.connect(),
      workerPub.connect(),
      workerSub.connect(),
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

    const telemetry = initTelemetry("test-collab-worker");
    telemetryShutdown = telemetry.shutdown;
    const relay = await startOutboxRelayLoop({
      workerPool: pgEnv.workerPool,
      redisPub: workerPub,
      redisSub: workerSub,
      tracer: telemetry.tracer,
      logger: createLogger("test-collab-worker"),
      pollIntervalMs: 40,
    });
    relayStop = relay.stop;

    gatewayHandle = createGatewayServer({
      redis: gwRedis,
      redisSub: gwRedisSub,
      metrics: createServiceMetrics("test-collab-gw"),
      logger: createLogger("test-collab-gw"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
    });
    await new Promise<void>((resolve) => gatewayHandle.server.listen(0, "127.0.0.1", resolve));
    gwUrl = `ws://127.0.0.1:${(gatewayHandle.server.address() as AddressInfo).port}`;

    const ownerReg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "collab-owner@example.com",
          password: "owner collab pass 123",
          displayName: "Alice Owner",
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
        body: JSON.stringify({ name: "Collab Workspace" }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    wsId = wsRes.workspace.id;
    ownerJwt = wsRes.accessToken;

    const bob = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: "collab-bob@example.com",
      displayName: "Bob Member",
      role: "MEMBER",
    });
    bobId = bob.userId;
    bobJwt = bob.jwt;

    const adm = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: "collab-admin@example.com",
      displayName: "Charlie Admin",
      role: "ADMIN",
    });
    adminJwt = adm.jwt;

    // Tạo thành viên outsider trong workspace (không tham gia kênh private)
    const outsider = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: "collab-outsider@example.com",
      displayName: "Outsider User",
      role: "MEMBER",
    });
    outsiderId = outsider.userId;
  });

  afterAll(async () => {
    await relayStop?.();
    await gatewayHandle?.close();
    await apiApp?.close();
    await Promise.allSettled([
      gwRedisSub?.quit(),
      gwRedis?.quit(),
      workerSub?.quit(),
      workerPub?.quit(),
      apiRedis?.quit(),
    ]);
    await telemetryShutdown?.();
    await redisEnv?.stop();
    await pgEnv?.stop();
  });

  it("handles edit/soft-delete permissions, live WS updates, thin outbox payload, and out-of-order client buffering", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "edit-del-ch", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobJwt}` },
    });
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminJwt}` },
    });

    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: ch.id,
    });

    const created = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ content: "Original v1", clientMessageId: crypto.randomUUID() }),
      })
    ).json()) as { messageId: string; seq: number };

    await bobConn.waitForEvent(
      (e) => e.type === "chat.message" && e.payload.id === created.messageId,
    );

    // Bob không phải tác giả -> sửa bị 403, MEMBER không phải admin -> xoá của Owner bị 403
    const bobEditAttempt = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${created.messageId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
        body: JSON.stringify({ content: "Hacked by Bob" }),
      },
    );
    expect(bobEditAttempt.status).toBe(403);

    const bobDelAttempt = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${created.messageId}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${bobJwt}` } },
    );
    expect(bobDelAttempt.status).toBe(403);

    // Alice sửa tin nhắn -> phát chat.message_updated (payload outbox không chứa content)
    const editRes = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${created.messageId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ content: "Edited v2 secret text" }),
      },
    );
    expect(editRes.status).toBe(200);
    const updatedEvt = await bobConn.waitForEvent(
      (e) => e.type === "chat.message_updated" && e.payload.id === created.messageId,
    );
    expect(updatedEvt.payload.content).toBe("Edited v2 secret text");
    expect(updatedEvt.payload.editedAt).toBeTruthy();

    const outboxCheck = await pgEnv.ownerPool.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events WHERE workspace_id = $1 AND event_type = 'chat.message_updated' ORDER BY id DESC LIMIT 1`,
      [wsId],
    );
    expect(outboxCheck.rows[0]?.payload.content).toBeUndefined();

    // Admin xoá tin của Alice -> chat.message_deleted live, không thể sửa hoặc thả reaction vào tin đã xoá
    const adminDel = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${created.messageId}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${adminJwt}` } },
    );
    expect(adminDel.status).toBe(200);
    await bobConn.waitForEvent(
      (e) => e.type === "chat.message_deleted" && e.payload.messageId === created.messageId,
    );

    const editAfterDelete = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${created.messageId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ content: "Resurrect?" }),
      },
    );
    expect(editAfterDelete.status).toBe(400);

    const reactDeleted = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${created.messageId}/reactions`,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
        body: JSON.stringify({ emoji: "👍" }),
      },
    );
    expect(reactDeleted.status).toBe(400);

    // Xác minh lịch sử masked content = "" nhưng vẫn giữ tombstone deletedAt
    const history = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      })
    ).json()) as { items: ChatMessageItem[] };
    expect(history.items[0]?.content).toBe("");
    expect(history.items[0]?.deletedAt).toBeTruthy();

    // Kiểm tra out-of-order ChannelReorderBuffer (delete/edit tới trước tin gốc)
    const buf = new ChannelReorderBuffer();
    buf.applyEdit(10, "edited early", "2026-11-28T01:00:00.000Z");
    buf.applyDelete(10, "2026-11-28T01:05:00.000Z");
    buf.push({
      id: "m10",
      workspaceId: wsId,
      channelId: ch.id,
      seq: 10,
      clientMessageId: "c10",
      senderId: ownerId,
      senderDisplayName: "Alice",
      content: "Original leaked?",
      createdAt: "2026-11-28T00:59:00.000Z",
    });
    expect(buf.getMessages()[0]?.deletedAt).toBeTruthy();
    expect(buf.getMessages()[0]?.content).toBe("");

    bobConn.ws.close();
  });

  it("handles threads, duplicate reactions idempotency, mention policies, guest limits, and unread accounting", async () => {
    const priv = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "thread-unread-priv", type: "PRIVATE" }),
      })
    ).json()) as { id: string };

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: bobId, channelRole: "MEMBER" }),
    });

    // Tạo GUEST chỉ cấp grant vào kênh priv (không vào kênh khác)
    const guest = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: "collab-guest@example.com",
      displayName: "Guest Collab",
      role: "GUEST",
      scopedChannelIds: [priv.id],
    });

    const aliceConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: ownerJwt,
      channelId: priv.id,
    });

    // 1. Alice gửi tin gốc và mention Bob
    const rootRes = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({
          content: "Chào @Bob Member hãy xem thread này",
          clientMessageId: crypto.randomUUID(),
          mentionedUserIds: [bobId],
        }),
      })
    ).json()) as { messageId: string; seq: number };

    // 2. Thread reply chỉ trong thread -> KHÔNG làm tăng unreadCount kênh chính của Bob
    const th1 = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({
          content: "Thread reply internal only",
          clientMessageId: crypto.randomUUID(),
          parentMessageId: rootRes.messageId,
          alsoSendToChannel: false,
        }),
      },
    );
    expect(th1.status).toBe(201);

    // 3. Thread reply kèm alsoSendToChannel: true + mention Bob -> TĂNG unreadCount + mentionCount
    const th2 = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({
          content: "Thread reply also send to channel @Bob Member",
          clientMessageId: crypto.randomUUID(),
          parentMessageId: rootRes.messageId,
          alsoSendToChannel: true,
          mentionedUserIds: [bobId],
        }),
      })
    ).json()) as { messageId: string };

    const bobSummary1 = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/unread-summary`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      })
    ).json()) as { items: UnreadChannelSummaryItem[] };
    const privSum1 = bobSummary1.items.find((i) => i.channelId === priv.id)!;
    // Chỉ tính root + th2 (2 tin); bỏ qua th1 (thread-only)
    expect(privSum1.unreadCount).toBe(2);
    expect(privSum1.mentionCount).toBe(2);

    // 4. Xoá mềm th2 -> unreadCount & mentionCount của Bob phải TỤT xuống còn 1 ngay!
    await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages/${th2.messageId}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${ownerJwt}` } },
    );

    const bobSummary2 = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/unread-summary`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      })
    ).json()) as { items: UnreadChannelSummaryItem[] };
    const privSum2 = bobSummary2.items.find((i) => i.channelId === priv.id)!;
    expect(privSum2.unreadCount).toBe(1);
    expect(privSum2.mentionCount).toBe(1);

    // 5. Bob mention outsider (không phải thành viên kênh priv) -> bị từ chối 400
    const badMention = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
        body: JSON.stringify({
          content: "Ping @Outsider",
          clientMessageId: crypto.randomUUID(),
          mentionedUserIds: [outsiderId],
        }),
      },
    );
    expect(badMention.status).toBe(400);

    // 6. Bob (MEMBER) & Guest thử @channel -> 403 FORBIDDEN; Guest xem danh sách thành viên kênh -> 404
    const memberMentionCh = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
        body: JSON.stringify({
          content: "@channel ping!",
          clientMessageId: crypto.randomUUID(),
          mentionChannel: true,
        }),
      },
    );
    expect(memberMentionCh.status).toBe(403);

    const guestMentionCh = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${guest.jwt}` },
        body: JSON.stringify({
          content: "@channel from guest",
          clientMessageId: crypto.randomUUID(),
          mentionChannel: true,
        }),
      },
    );
    expect(guestMentionCh.status).toBe(403);

    const guestMembersList = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/members`,
      { headers: { Authorization: `Bearer ${guest.jwt}` } },
    );
    expect(guestMembersList.status).toBe(404);

    // 7. Thả biểu cảm (chống trùng lặp 2 lần cùng emoji) + broadcast live + gỡ reaction
    const r1 = (await (
      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages/${rootRes.messageId}/reactions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
          body: JSON.stringify({ emoji: "🚀" }),
        },
      )
    ).json()) as { added: boolean };
    expect(r1.added).toBe(true);
    await aliceConn.waitForEvent(
      (e) =>
        e.type === "chat.reaction_added" &&
        e.payload.messageId === rootRes.messageId &&
        e.payload.emoji === "🚀",
    );

    const rDup = (await (
      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages/${rootRes.messageId}/reactions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
          body: JSON.stringify({ emoji: "🚀" }),
        },
      )
    ).json()) as { added: boolean };
    expect(rDup.added).toBe(false);

    // Thread replies API trả đúng parent.replyCount = 2 và 2 replies
    const replies = (await (
      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages/${rootRes.messageId}/replies`,
        { headers: { Authorization: `Bearer ${bobJwt}` } },
      )
    ).json()) as { parent: ChatMessageItem; items: ChatMessageItem[] };
    expect(replies.parent.replyCount).toBe(2);
    expect(replies.parent.reactions).toEqual([{ emoji: "🚀", count: 1, userIds: [bobId] }]);
    expect(replies.items).toHaveLength(2);

    // Gỡ reaction + tắt thông báo (mute) + đánh dấu đã đọc
    await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/messages/${rootRes.messageId}/reactions/${encodeURIComponent("🚀")}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${bobJwt}` } },
    );
    await aliceConn.waitForEvent((e) => e.type === "chat.reaction_removed");

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/mute`, {
      method: "PATCH",
      headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
      body: JSON.stringify({ isMuted: true }),
    });
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${priv.id}/read`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${bobJwt}` },
      body: JSON.stringify({ lastReadSeq: privSum2.lastSeq }),
    });

    const bobSummary3 = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/unread-summary`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      })
    ).json()) as { items: UnreadChannelSummaryItem[] };
    const privSum3 = bobSummary3.items.find((i) => i.channelId === priv.id)!;
    expect(privSum3.isMuted).toBe(true);
    expect(privSum3.unreadCount).toBe(0);
    expect(privSum3.mentionCount).toBe(0);

    aliceConn.ws.close();
  });

  it("maintains exact O(1) SQL statement count inside live ChatService.sendMessage across 50, 500, and 5,000 members", async () => {
    const chatService = apiApp.get(ChatService);
    const dbService = (chatService as unknown as { dbService: { pool: Pool } }).dbService;
    const sqlCounts: number[] = [];
    const latenciesMs: number[] = [];

    for (const memberCount of [50, 500, 5000]) {
      const ch = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ name: `gd3b-o1-${memberCount}`, type: "PUBLIC" }),
        })
      ).json()) as { id: string };

      await pgEnv.ownerPool.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         SELECT $1, $2, gen_random_uuid(), 'MEMBER'
         FROM generate_series(1, $3)`,
        [wsId, ch.id, memberCount - 1],
      );

      // Đo chính xác từng câu lệnh SQL đi qua ChatService.sendMessage với single-CTE
      let statements = 0;
      const origPoolConnect = dbService.pool.connect.bind(dbService.pool);
      dbService.pool.connect = async () => {
        const client = await origPoolConnect();
        const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
        client.query = ((...args: unknown[]) => {
          statements++;
          return origQuery(...args);
        }) as typeof client.query;
        return client;
      };

      try {
        const t0 = performance.now();
        const res = await chatService.sendMessage({
          workspaceId: wsId,
          channelId: ch.id,
          senderId: ownerId,
          senderRole: "OWNER",
          content: `O(1) GD3b check at ${memberCount}`,
          clientMessageId: crypto.randomUUID(),
        });
        const dt = performance.now() - t0;
        expect(res.status).toBe("CREATED");
        sqlCounts.push(statements);
        latenciesMs.push(Number(dt.toFixed(2)));
      } finally {
        dbService.pool.connect = origPoolConnect;
      }
    }

    // GĐ3b single-CTE + withTenant: BEGIN + SET LOCAL + member + idempotency + single-CTE + COMMIT = hằng số 6 ở mọi cỡ kênh
    expect(sqlCounts).toEqual([6, 6, 6]);
    expect(Math.max(...latenciesMs)).toBeLessThan(200);
  });
});
