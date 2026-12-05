import crypto from "node:crypto";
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
  type ChatMessageItem,
  type UnreadChannelSummaryItem,
} from "@nexushub/shared";
import { InternalHttpClient } from "@nexushub/shared/internal-http";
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
    // (Số đo thời gian latency thực tế chỉ ghi tại benchmark baseline-rls/load-test-report, không dùng ngưỡng wall-clock để chặn CI)
    expect(sqlCounts).toEqual([6, 6, 6]);
    void latenciesMs;
  });

  it("preserves edit_version, delete-wins, and reaction_version across 50 out-of-order iterations with 2 parallel relays", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "mutation-order-50x", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobJwt}` },
    });

    // Bật relay song song thứ 2 (SKIP LOCKED)
    const workerPub2 = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const workerSub2 = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const tel2 = initTelemetry("test-collab-worker-2");
    const relay2 = await startOutboxRelayLoop({
      workerPool: pgEnv.workerPool,
      redisPub: workerPub2,
      redisSub: workerSub2,
      tracer: tel2.tracer,
      logger: createLogger("test-collab-worker-2"),
      pollIntervalMs: 30,
    });

    const chatService = apiApp.get(ChatService);
    const liveBuf = new ChannelReorderBuffer();
    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: ch.id,
    });
    bobConn.ws.on("message", (raw) => {
      const env = JSON.parse(raw.toString()) as { type: string; payload: Record<string, unknown> };
      if (env.type === "chat.message") liveBuf.push(env.payload as unknown as ChatMessageItem);
      else if (env.type === "chat.message_updated") {
        const m = env.payload as unknown as ChatMessageItem;
        liveBuf.applyEdit(m.seq, m.content, m.editedAt ?? "", m.editVersion);
      } else if (env.type === "chat.message_deleted") {
        liveBuf.applyDelete(Number(env.payload.seq), String(env.payload.deletedAt ?? ""));
      } else if (env.type === "chat.reaction_added" || env.type === "chat.reaction_removed") {
        liveBuf.applyReaction(
          Number(env.payload.seq),
          String(env.payload.emoji),
          String(env.payload.userId),
          env.type === "chat.reaction_added",
          typeof env.payload.reactionVersion === "number" ? env.payload.reactionVersion : undefined,
        );
      }
    });

    const seqPairs: Array<{ editSeq: number; delSeq: number; idx: number }> = [];

    try {
      for (let i = 0; i < 50; i++) {
        // 1. Tạo m1 (test sửa ngược thứ tự + reaction thêm rồi bỏ ngược thứ tự) và m2 (test sửa rồi xoá ngược thứ tự)
        const m1 = await chatService.sendMessage({
          workspaceId: wsId,
          channelId: ch.id,
          senderId: ownerId,
          senderRole: "OWNER",
          content: `base-edit-${i}`,
          clientMessageId: crypto.randomUUID(),
        });
        const m2 = await chatService.sendMessage({
          workspaceId: wsId,
          channelId: ch.id,
          senderId: ownerId,
          senderRole: "OWNER",
          content: `base-del-${i}`,
          clientMessageId: crypto.randomUUID(),
        });
        seqPairs.push({ editSeq: m1.seq, delSeq: m2.seq, idx: i });

        const e1 = await chatService.editMessage({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: m1.messageId,
          actorUserId: ownerId,
          actorRole: "OWNER",
          content: `edited-v1-${i}`,
        });
        const e2 = await chatService.editMessage({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: m1.messageId,
          actorUserId: ownerId,
          actorRole: "OWNER",
          content: `edited-v2-${i}`,
        });
        expect(e1.editVersion).toBe(1);
        expect(e2.editVersion).toBe(2);

        const rAdd = await chatService.addReaction({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: m1.messageId,
          userId: bobId,
          role: "MEMBER",
          emoji: "🔥",
        });
        const rDel = await chatService.removeReaction({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: m1.messageId,
          userId: bobId,
          role: "MEMBER",
          emoji: "🔥",
        });
        expect(rAdd.reactionVersion).toBe(1);
        expect(rDel.reactionVersion).toBe(2);

        const eDelTarget = await chatService.editMessage({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: m2.messageId,
          actorUserId: ownerId,
          actorRole: "OWNER",
          content: `edited-before-del-${i}`,
        });
        const d2 = await chatService.deleteMessage({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: m2.messageId,
          actorUserId: ownerId,
          actorRole: "OWNER",
        });

        // Kiểm chứng hội tụ bất chấp thứ tự ngược trên ChannelReorderBuffer (giả lập 2 relay đẩy lệch)
        const buf = new ChannelReorderBuffer();
        // Đưa v2 trước v1; bỏ reaction v2 trước thêm reaction v1; xoá đến trước sửa trên m2
        buf.applyEdit(m1.seq, e2.content, e2.editedAt!, e2.editVersion);
        buf.applyEdit(m1.seq, e1.content, e1.editedAt!, e1.editVersion);
        buf.applyReaction(m1.seq, "🔥", bobId, false, rDel.reactionVersion);
        buf.applyReaction(m1.seq, "🔥", bobId, true, rAdd.reactionVersion);
        buf.applyDelete(m2.seq, d2.deletedAt);
        buf.applyEdit(m2.seq, eDelTarget.content, eDelTarget.editedAt!, eDelTarget.editVersion);

        buf.push({
          id: m1.messageId,
          workspaceId: wsId,
          channelId: ch.id,
          seq: m1.seq,
          clientMessageId: "c1",
          senderId: ownerId,
          senderDisplayName: "Alice",
          content: `base-edit-${i}`,
          editVersion: 0,
          reactionVersion: 0,
          createdAt: m1.createdAt,
        });
        buf.push({
          id: m2.messageId,
          workspaceId: wsId,
          channelId: ch.id,
          seq: m2.seq,
          clientMessageId: "c2",
          senderId: ownerId,
          senderDisplayName: "Alice",
          content: `base-del-${i}`,
          editVersion: 0,
          reactionVersion: 0,
          createdAt: m2.createdAt,
        });

        const out = buf.getMessages();
        expect(out[0]?.content).toBe(`edited-v2-${i}`);
        expect(out[0]?.editVersion).toBe(2);
        expect(out[0]?.reactions ?? []).toEqual([]);
        expect(out[1]?.deletedAt).toBeTruthy();
        expect(out[1]?.content).toBe("");
      }

      // Xác nhận cả 2 relay song song đã xử lý sạch outbox và Gateway nhận đủ events cuối
      const outboxDeadline = Date.now() + 8000;
      while (Date.now() < outboxDeadline) {
        const p = await pgEnv.ownerPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM outbox_events WHERE workspace_id = $1 AND aggregate_id = $2 AND status = 'PENDING'`,
          [wsId, ch.id],
        );
        if (Number(p.rows[0]?.cnt ?? 0) === 0 && liveBuf.getMessages().length >= 100) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      // Xác nhận trạng thái cuối trên WS thật qua 2 relay song song hội tụ 100% đúng phiên bản
      const bySeq = new Map(liveBuf.getMessages().map((m) => [m.seq, m]));
      for (const pair of seqPairs) {
        const lm1 = bySeq.get(pair.editSeq);
        const lm2 = bySeq.get(pair.delSeq);
        expect(lm1?.content).toBe(`edited-v2-${pair.idx}`);
        expect(lm1?.reactions ?? []).toEqual([]);
        expect(lm2?.deletedAt).toBeTruthy();
        expect(lm2?.content).toBe("");
      }
    } finally {
      bobConn.ws.close();
      await relay2.stop();
      await Promise.allSettled([workerSub2.quit(), workerPub2.quit()]);
      await tel2.shutdown();
    }
  });

  it("prevents stale in-flight batch-range hydrate from overwriting newer edit or deleted message in 5s cache", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "hydrate-stale-race", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobJwt}` },
    });

    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: ch.id,
    });

    const chatService = apiApp.get(ChatService);

    // Dọn cache Redis cho 2 seq sắp test và cài bẫy chen ngang vào batch-range lần đầu
    let releaseStaleBatch!: () => void;
    const staleBatchHolding = new Promise<void>((resolve) => {
      releaseStaleBatch = resolve;
    });
    let staleBatchEntered!: () => void;
    const staleBatchStarted = new Promise<void>((resolve) => {
      staleBatchEntered = resolve;
    });

    const origReq = InternalHttpClient.prototype.request;
    let intercepted = false;
    const reqSpy = vi
      .spyOn(InternalHttpClient.prototype, "request")
      .mockImplementation(async function (
        this: InternalHttpClient,
        method: string,
        urlPath: string,
        opts?: { headers?: Record<string, string>; body?: string },
      ) {
        if (
          !intercepted &&
          urlPath.includes("/internal/v1/chat/messages/batch-range") &&
          typeof opts?.body === "string" &&
          opts.body.includes(ch.id)
        ) {
          intercepted = true;
          // Đọc bản cũ tại T=0 rồi giữ response lơ lửng chờ mutation chen ngang xảy ra
          const realRes = await origReq.call(this, method, urlPath, opts);
          staleBatchEntered();
          await staleBatchHolding;
          return realRes;
        }
        return origReq.call(this, method, urlPath, opts);
      });

    try {
      // Gửi tin seq=1 -> kích hoạt batch-range đọc bản "original-v0" tại T=0 rồi đứng chờ
      const msg1 = await chatService.sendMessage({
        workspaceId: wsId,
        channelId: ch.id,
        senderId: ownerId,
        senderRole: "OWNER",
        content: "original-v0-should-never-stick",
        clientMessageId: crypto.randomUUID(),
      });

      await staleBatchStarted;

      // Chen ngang ngay khi hydrate cũ đang bay: sửa thành "fresh-v1" rồi xoá hẳn
      await chatService.editMessage({
        workspaceId: wsId,
        channelId: ch.id,
        messageId: msg1.messageId,
        actorUserId: ownerId,
        actorRole: "OWNER",
        content: "fresh-v1",
      });

      // Chờ Gateway xử lý xong invalidation từ chat.message_updated
      const invKey = `inv:msg:${wsId}:${ch.id}:${msg1.seq}`;
      const dl1 = Date.now() + 4000;
      while (Date.now() < dl1) {
        const invVal = await gwRedis.get(invKey);
        if (Number(invVal ?? 0) >= 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(Number((await gwRedis.get(invKey)) ?? 0)).toBeGreaterThanOrEqual(1);

      // Nhả batch-range cũ ("original-v0") về -> không được ghi đè Redis hay local cache
      releaseStaleBatch();
      await new Promise((r) => setTimeout(r, 120));

      const cachedRawAfterEditRace = await gwRedis.get(`cache:msg:${wsId}:${ch.id}:${msg1.seq}`);
      if (cachedRawAfterEditRace !== null) {
        const parsed = JSON.parse(cachedRawAfterEditRace) as ChatMessageItem;
        expect(parsed.content).toBe("fresh-v1");
        expect(parsed.content).not.toBe("original-v0-should-never-stick");
      }

      // Kiểm tra kịch bản 2: hydrate tin vừa xoá mềm không bao giờ ghi vào cache 5s
      const msg2 = await chatService.sendMessage({
        workspaceId: wsId,
        channelId: ch.id,
        senderId: ownerId,
        senderRole: "OWNER",
        content: "secret-to-be-deleted",
        clientMessageId: crypto.randomUUID(),
      });
      await bobConn.waitForEvent(
        (e) => e.type === "chat.message" && e.payload.id === msg2.messageId,
      );
      await chatService.deleteMessage({
        workspaceId: wsId,
        channelId: ch.id,
        messageId: msg2.messageId,
        actorUserId: ownerId,
        actorRole: "OWNER",
      });
      await bobConn.waitForEvent(
        (e) => e.type === "chat.message_deleted" && e.payload.messageId === msg2.messageId,
      );
      expect(await gwRedis.get(`cache:msg:${wsId}:${ch.id}:${msg2.seq}`)).toBeNull();
    } finally {
      releaseStaleBatch();
      reqSpy.mockRestore();
      bobConn.ws.close();
    }
  });

  it("never leaks deleted message content across history, afterSeq, thread preview/replies, internal/gateway cache, unread/mentions, or channel list", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "delete-leak-audit", type: "PUBLIC" }),
      })
    ).json()) as { id: string };
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobJwt}` },
    });

    const bobConn = await connectWsAndSubscribe({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: bobJwt,
      channelId: ch.id,
    });
    const internalSecret =
      process.env.INTERNAL_API_SECRET ?? "nexushub_dev_internal_api_secret_key";
    try {
      // Tạo root (có @bob, @channel, reaction) + reply thread (alsoSendToChannel + @bob)
      const root = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "TOP_SECRET_ROOT_PAYLOAD",
            clientMessageId: crypto.randomUUID(),
            mentionedUserIds: [bobId],
            mentionChannel: true,
          }),
        })
      ).json()) as { messageId: string; seq: number };
      await bobConn.waitForEvent(
        (e) => e.type === "chat.message" && e.payload.id === root.messageId,
      );

      await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${root.messageId}/reactions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ emoji: "🔒" }),
        },
      );

      const reply = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "TOP_SECRET_REPLY_PAYLOAD",
            clientMessageId: crypto.randomUUID(),
            parentMessageId: root.messageId,
            alsoSendToChannel: true,
            mentionedUserIds: [bobId],
          }),
        })
      ).json()) as { messageId: string; seq: number };
      await bobConn.waitForEvent(
        (e) => e.type === "chat.message" && e.payload.id === reply.messageId,
      );

      // Xoá cả reply lẫn root
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${reply.messageId}`,
            { method: "DELETE", headers: { Authorization: `Bearer ${ownerJwt}` } },
          )
        ).status,
      ).toBe(200);
      await bobConn.waitForEvent(
        (e) => e.type === "chat.message_deleted" && e.payload.messageId === reply.messageId,
      );

      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${root.messageId}`,
            { method: "DELETE", headers: { Authorization: `Bearer ${ownerJwt}` } },
          )
        ).status,
      ).toBe(200);
      await bobConn.waitForEvent(
        (e) => e.type === "chat.message_deleted" && e.payload.messageId === root.messageId,
      );

      // Kiểm chứng trực tiếp trong DB: chính sách tombstone xoá sạch content & mention_channel
      const rawRows = await pgEnv.ownerPool.query<{
        id: string;
        content: string;
        mention_channel: boolean;
        deleted_at: Date | null;
      }>(
        `SELECT id, content, mention_channel, deleted_at FROM messages WHERE id = ANY($1::uuid[])`,
        [[root.messageId, reply.messageId]],
      );
      expect(rawRows.rows).toHaveLength(2);
      for (const r of rawRows.rows) {
        expect(r.deleted_at).not.toBeNull();
        expect(r.content).toBe("");
        expect(r.mention_channel).toBe(false);
      }

      // Phòng thủ chiều sâu: giả lập có dòng cũ/lỗi DB còn chữ trong content dù deleted_at IS NOT NULL
      await pgEnv.ownerPool.query(
        `UPDATE messages SET content = 'STALE_DB_SECRET_LEAK', mention_channel = true WHERE id = $1`,
        [root.messageId],
      );

      const assertSanitizedDeleted = (item: ChatMessageItem) => {
        expect(item.deletedAt).not.toBeNull();
        expect(item.content).toBe("");
        expect(item.mentionChannel).toBe(false);
        expect(item.mentionedUserIds).toEqual([]);
        expect(item.reactions).toEqual([]);
      };

      // 1. Đường đọc lịch sử (default / beforeSeq)
      const histRes = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages?limit=50`, {
          headers: { Authorization: `Bearer ${bobJwt}` },
        })
      ).json()) as { items: ChatMessageItem[] };
      expect(histRes.items).toHaveLength(2);
      histRes.items.forEach(assertSanitizedDeleted);

      // 2. Đường bù tin (afterSeq=0)
      const afterRes = (await (
        await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages?afterSeq=0&limit=50`,
          { headers: { Authorization: `Bearer ${bobJwt}` } },
        )
      ).json()) as { items: ChatMessageItem[] };
      expect(afterRes.items).toHaveLength(2);
      afterRes.items.forEach(assertSanitizedDeleted);

      // 3. Đường xem trước thread (parent) và replies
      const threadRes = (await (
        await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages/${root.messageId}/replies`,
          { headers: { Authorization: `Bearer ${bobJwt}` } },
        )
      ).json()) as { parent: ChatMessageItem; items: ChatMessageItem[] };
      assertSanitizedDeleted(threadRes.parent);
      expect(threadRes.items).toHaveLength(1);
      threadRes.items.forEach(assertSanitizedDeleted);

      // 4. Đường Internal API hydrate theo id và batch-range (Gateway)
      const internalSingleRes = await fetch(
        `${apiBaseUrl}/internal/v1/chat/messages/${root.messageId}?workspaceId=${wsId}`,
        { headers: { "x-internal-secret": internalSecret } },
      );
      expect(internalSingleRes.status).toBe(200);
      assertSanitizedDeleted((await internalSingleRes.json()) as ChatMessageItem);

      const internalBatchRes = await fetch(`${apiBaseUrl}/internal/v1/chat/messages/batch-range`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-secret": internalSecret,
        },
        body: JSON.stringify({
          workspaceId: wsId,
          channelId: ch.id,
          minSeq: 1,
          maxSeq: 10,
        }),
      });
      expect(internalBatchRes.status).toBe(200);
      const batchPayload = (await internalBatchRes.json()) as { items: ChatMessageItem[] };
      expect(batchPayload.items).toHaveLength(2);
      batchPayload.items.forEach(assertSanitizedDeleted);

      // 5. Gateway cache trên Redis không giữ bản cũ/đã xoá
      expect(await gwRedis.get(`cache:msg:${wsId}:${ch.id}:${root.seq}`)).toBeNull();
      expect(await gwRedis.get(`cache:msg:${wsId}:${ch.id}:${reply.seq}`)).toBeNull();

      // 6. Unread & mention summary không đếm tin đã xoá
      const unreadRes = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/unread-summary`, {
          headers: { Authorization: `Bearer ${bobJwt}` },
        })
      ).json()) as { items: UnreadChannelSummaryItem[] };
      const sum = unreadRes.items.find((i) => i.channelId === ch.id)!;
      expect(sum.unreadCount).toBe(0);
      expect(sum.mentionCount).toBe(0);

      // 7. Danh sách kênh không làm lộ nội dung tin
      const channelsRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      });
      const channelsText = await channelsRes.text();
      expect(channelsText).not.toContain("TOP_SECRET");
      expect(channelsText).not.toContain("STALE_DB_SECRET_LEAK");
    } finally {
      bobConn.ws.close();
    }
  });

  it("falls back to stricter in-memory chat rate limit during Redis outage and returns 429 cleanly", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "redis-fallback-test", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    const prevMax = process.env.CHAT_RATE_LIMIT_MAX;
    process.env.CHAT_RATE_LIMIT_MAX = "8";

    const origIncr = apiRedis.incr.bind(apiRedis);
    const incrSpy = vi
      .spyOn(apiRedis, "incr")
      .mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:6382"));

    try {
      // degradedMax = floor(8 / 2) = 4 tin được phép trong cửa sổ 5s; tin thứ 5 bị chặn 429 sạch sẽ (không 500)
      for (let i = 1; i <= 4; i++) {
        const okRes = await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`,
          {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
            body: JSON.stringify({
              content: `degraded-ok-${i}`,
              clientMessageId: crypto.randomUUID(),
            }),
          },
        );
        expect(okRes.status).toBe(201);
      }

      const throttledRes = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "degraded-should-429",
            clientMessageId: crypto.randomUUID(),
          }),
        },
      );
      expect(throttledRes.status).toBe(429);
      const errBody = (await throttledRes.json()) as { code: string; degraded?: boolean };
      expect(errBody.code).toBe("RATE_LIMITED");
      expect(errBody.degraded).toBe(true);

      // Khi Redis phục hồi, gửi lại được bình thường trên Redis thật
      incrSpy.mockImplementation(origIncr);
      const recoveredRes = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "redis-recovered-ok",
            clientMessageId: crypto.randomUUID(),
          }),
        },
      );
      expect(recoveredRes.status).toBe(201);
    } finally {
      incrSpy.mockRestore();
      if (prevMax === undefined) delete process.env.CHAT_RATE_LIMIT_MAX;
      else process.env.CHAT_RATE_LIMIT_MAX = prevMax;
    }
  });
});
