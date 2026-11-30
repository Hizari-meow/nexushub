import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp, TokenService } from "@nexushub/api";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { LARGE_CHANNEL_THRESHOLD } from "@nexushub/shared";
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
  role?: "MEMBER" | "GUEST";
  scopedChannelIds?: string[];
}): Promise<{ userId: string; jwt: string }> {
  const reg = (await (
    await fetch(`${opts.apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: opts.email,
        password: "gd3c large channel passphrase",
        displayName: opts.displayName,
      }),
    })
  ).json()) as { accessToken: string; user: { id: string } };

  const inv = (await (
    await fetch(`${opts.apiBaseUrl}/api/v1/workspaces/${opts.wsId}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${opts.ownerJwt}` },
      body: JSON.stringify({
        role: opts.role ?? "MEMBER",
        ...(opts.scopedChannelIds
          ? { scopedResourceGrants: { channelIds: opts.scopedChannelIds } }
          : {}),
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

async function connectWsClient(opts: {
  apiBaseUrl: string;
  gwUrl: string;
  allowedOrigin: string;
  jwt: string;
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
        resolve();
      }
    });
  });

  return {
    ws,
    events,
    send: (type: string, payload: Record<string, unknown>) => {
      ws.send(
        JSON.stringify({
          v: 1,
          type,
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          payload,
        }),
      );
    },
    waitForEvent: (
      predicate: (e: { type: string; payload: Record<string, unknown> }) => boolean,
      timeoutMs = 8000,
    ) =>
      new Promise<{ type: string; payload: Record<string, unknown> }>((resolve, reject) => {
        const existing = events.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timeout waiting WS event (${timeoutMs}ms); got=${events.map((e) => e.type).join(",")}`,
            ),
          );
        }, timeoutMs);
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

describe("GD3c Large Channels (>300), Hybrid Presence, Dynamic Topic Subscribe & WS Backpressure", () => {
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

  let apiAppPool: Pool;
  let wsId: string;
  let ownerJwt: string;

  beforeAll(async () => {
    process.env.CHAT_RATE_LIMIT_MAX = "500";
    [pgEnv, redisEnv] = await Promise.all([startPostgresTestEnv(), startRedisTestContainer()]);
    const pgHost = pgEnv.container.getHost();
    const pgPort = pgEnv.container.getPort();
    const pgDb = pgEnv.container.getDatabase();

    apiAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 25,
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

    const telemetry = initTelemetry("test-gd3c-large");
    telemetryShutdown = telemetry.shutdown;
    const relay = await startOutboxRelayLoop({
      workerPool: pgEnv.workerPool,
      redisPub: workerPub,
      redisSub: workerSub,
      tracer: telemetry.tracer,
      logger: createLogger("test-gd3c-worker"),
      pollIntervalMs: 30,
    });
    relayStop = relay.stop;

    gatewayHandle = createGatewayServer({
      redis: gwRedis,
      redisSub: gwRedisSub,
      metrics: createServiceMetrics("test-gd3c-gw"),
      logger: createLogger("test-gd3c-gw"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      presenceDebounceMs: 120,
    });
    await new Promise<void>((resolve) => gatewayHandle.server.listen(0, "127.0.0.1", resolve));
    gwUrl = `ws://127.0.0.1:${(gatewayHandle.server.address() as AddressInfo).port}`;

    const regOwner = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "gd3c-owner@acme.local",
          password: "gd3c owner secret passphrase",
          displayName: "GD3c Owner",
        }),
      })
    ).json()) as { accessToken: string };

    const wsRes = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${regOwner.accessToken}`,
        },
        body: JSON.stringify({ name: "GD3c Large Workspace" }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    wsId = wsRes.workspace.id;
    ownerJwt = wsRes.accessToken;
  });

  afterAll(async () => {
    delete process.env.CHAT_RATE_LIMIT_MAX;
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
    await pgEnv?.stop();
    await redisEnv?.stop();
  });

  it("subscribes Redis channel topic only while >= 1 client views the channel and unsubscribes when last leaves", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "topic-lazy-sub", type: "PUBLIC" }),
      })
    ).json()) as { id: string };
    const topic = `ws:${wsId}:ch:${ch.id}:events`;

    // Trước khi có client mở kênh này, Gateway KHÔNG subscribe topic kênh trong Redis
    expect(gatewayHandle.getSubscribedTopics()).not.toContain(topic);

    const conn = await connectWsClient({ apiBaseUrl, gwUrl, allowedOrigin, jwt: ownerJwt });
    try {
      conn.send("channel.subscribe", { channelId: ch.id });
      const subAck = await conn.waitForEvent(
        (e) => e.type === "channel.subscribed" && e.payload.channelId === ch.id,
      );
      expect(subAck.payload.presenceMode).toBe("push");
      expect(subAck.payload.isLargeChannel).toBe(false);
      expect(gatewayHandle.getSubscribedTopics()).toContain(topic);

      // Kênh nhỏ (<= 300): bật debounced push presence.update
      const presencePush = await conn.waitForEvent(
        (e) => e.type === "presence.update" && e.payload.channelId === ch.id,
      );
      expect(presencePush.payload.mode).toBe("push");
      expect(presencePush.payload.onlineCount).toBe(1);

      // Huỷ theo dõi -> Gateway gỡ subscribe topic Redis của kênh đó ngay
      conn.send("channel.unsubscribe", { channelId: ch.id });
      await conn.waitForEvent(
        (e) => e.type === "channel.unsubscribed" && e.payload.channelId === ch.id,
      );
      expect(gatewayHandle.getSubscribedTopics()).not.toContain(topic);
    } finally {
      conn.ws.close();
    }
  });

  it("denies Redis topic SUBSCRIBE for non-member/guest and unsubscribes large-channel topic when sole removed viewer is revoked", async () => {
    const privLargeCh = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "priv-large-acl-topic", type: "PRIVATE" }),
      })
    ).json()) as { id: string };
    const topic = `ws:${wsId}:ch:${privLargeCh.id}:events`;

    // Seed 500 thành viên DB (> LARGE_CHANNEL_THRESHOLD = 300) nhưng KHÔNG thêm nonMember hay ungrantedGuest
    await pgEnv.ownerPool.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
       SELECT $1::uuid, $2::uuid, (substr(md5(g::text || $2::text), 1, 8) || '-' ||
                       substr(md5(g::text || $2::text), 9, 4) || '-4' ||
                       substr(md5(g::text || $2::text), 14, 3) || '-8' ||
                       substr(md5(g::text || $2::text), 18, 3) || '-' ||
                       substr(md5(g::text || $2::text), 21, 12))::uuid,
              'MEMBER'
       FROM generate_series(1, 500) AS g`,
      [wsId, privLargeCh.id],
    );

    const nonMember = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: `nonmem-${Date.now().toString(36)}@acme.local`,
      displayName: "Non Member",
      role: "MEMBER",
    });
    const ungrantedGuest = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: `guest-no-grant-${Date.now().toString(36)}@acme.local`,
      displayName: "Ungranted Guest",
      role: "GUEST",
    });
    const invitedMember = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: `priv-mem-${Date.now().toString(36)}@acme.local`,
      displayName: "Invited Private Member",
      role: "MEMBER",
    });

    const nonMemWs = await connectWsClient({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: nonMember.jwt,
    });
    const guestWs = await connectWsClient({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: ungrantedGuest.jwt,
    });
    const memWs = await connectWsClient({
      apiBaseUrl,
      gwUrl,
      allowedOrigin,
      jwt: invitedMember.jwt,
    });

    try {
      // 1. Non-member & ungranted Guest thử subscribe -> bị từ chối CHANNEL_ACCESS_DENIED và KHÔNG kích hoạt SUBSCRIBE topic Redis
      nonMemWs.send("channel.subscribe", { channelId: privLargeCh.id });
      const nmErr = await nonMemWs.waitForEvent((e) => e.type === "ws.error");
      expect(nmErr.payload.code).toBe("CHANNEL_ACCESS_DENIED");
      expect(gatewayHandle.getSubscribedTopics()).not.toContain(topic);

      guestWs.send("channel.subscribe", { channelId: privLargeCh.id });
      const gErr = await guestWs.waitForEvent((e) => e.type === "ws.error");
      expect(gErr.payload.code).toBe("CHANNEL_ACCESS_DENIED");
      expect(gatewayHandle.getSubscribedTopics()).not.toContain(topic);

      // 2. Thêm invitedMember vào kênh lớn -> subscribe được (pull mode) & topic Redis được bật
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privLargeCh.id}/members`,
            {
              method: "POST",
              headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
              body: JSON.stringify({ userId: invitedMember.userId }),
            },
          )
        ).status,
      ).toBe(201);

      memWs.send("channel.subscribe", { channelId: privLargeCh.id });
      const okSub = await memWs.waitForEvent(
        (e) => e.type === "channel.subscribed" && e.payload.channelId === privLargeCh.id,
      );
      expect(okSub.payload.presenceMode).toBe("pull");
      expect(gatewayHandle.getSubscribedTopics()).toContain(topic);

      // 3. Gỡ invitedMember -> nhận ctrl:revoke, Gateway tự UNSUBSCRIBE topic kênh lớn (do hết viewer cục bộ) & ngừng giao tin mới
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privLargeCh.id}/members/${invitedMember.userId}`,
            { method: "DELETE", headers: { Authorization: `Bearer ${ownerJwt}` } },
          )
        ).status,
      ).toBe(200);
      await memWs.waitForEvent(
        (e) => e.type === "ctrl:revoke" && e.payload.channelId === privLargeCh.id,
      );

      // Đợi Gateway gỡ topic xong
      const dl = Date.now() + 3000;
      while (Date.now() < dl && gatewayHandle.getSubscribedTopics().includes(topic)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(gatewayHandle.getSubscribedTopics()).not.toContain(topic);

      const postRevoke = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${privLargeCh.id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "Post revoke secret",
            clientMessageId: crypto.randomUUID(),
          }),
        })
      ).json()) as { messageId: string };

      await new Promise((r) => setTimeout(r, 150));
      expect(
        memWs.events.some(
          (e) => e.type === "chat.message" && e.payload.id === postRevoke.messageId,
        ),
      ).toBe(false);
    } finally {
      nonMemWs.ws.close();
      guestWs.ws.close();
      memWs.ws.close();
    }
  });

  it("switches a 5,000-member channel to pull presence, maintains O(1) SQL & live fanout, enforces @channel ACL, and cuts removed member", async () => {
    const largeCh = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "townhall-5000", type: "PUBLIC" }),
      })
    ).json()) as { id: string; memberCount: number; isLargeChannel: boolean };
    expect(largeCh.memberCount).toBe(1);
    expect(largeCh.isLargeChannel).toBe(false);

    // Kết nạp 20 user thật có JWT + WS để mở kết nối thật đồng thời vào kênh 5.000 TV
    const liveUsers: Array<{ userId: string; jwt: string }> = [];
    for (let i = 0; i < 20; i++) {
      const u = await registerAndJoinWorkspace({
        apiBaseUrl,
        wsId,
        ownerJwt,
        email: `gd3c-u${i}-${Date.now().toString(36)}@acme.local`,
        displayName: `Townhall Member ${i}`,
      });
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${largeCh.id}/join`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u.jwt}` },
      });
      liveUsers.push(u);
    }

    // Bơm thêm 4.979 thành viên DB đạt đúng mốc 5.000 thành viên trong 1 câu INSERT (trigger cập nhật channels.member_count)
    await pgEnv.ownerPool.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
       SELECT $1::uuid, $2::uuid, (substr(md5(g::text || $2::text), 1, 8) || '-' ||
                       substr(md5(g::text || $2::text), 9, 4) || '-4' ||
                       substr(md5(g::text || $2::text), 14, 3) || '-8' ||
                       substr(md5(g::text || $2::text), 18, 3) || '-' ||
                       substr(md5(g::text || $2::text), 21, 12))::uuid,
              'MEMBER'
       FROM generate_series(1, 4979) AS g`,
      [wsId, largeCh.id],
    );

    // Đọc danh sách kênh của owner: trigger DB đã tự cập nhật memberCount = 5000 > LARGE_CHANNEL_THRESHOLD (300)
    const chListRes = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })
    ).json()) as {
      joined: Array<{ id: string; memberCount: number; isLargeChannel: boolean }>;
    };
    const largeMeta = chListRes.joined.find((c) => c.id === largeCh.id)!;
    expect(largeMeta.memberCount).toBe(5000);
    expect(largeMeta.memberCount).toBeGreaterThan(LARGE_CHANNEL_THRESHOLD);
    expect(largeMeta.isLargeChannel).toBe(true);

    // Mở đồng thời 20 kết nối WS thật từ 20 user + owner
    const liveConns = await Promise.all(
      liveUsers.map(async (u) => {
        const c = await connectWsClient({ apiBaseUrl, gwUrl, allowedOrigin, jwt: u.jwt });
        c.send("channel.subscribe", { channelId: largeCh.id });
        const ack = await c.waitForEvent(
          (e) => e.type === "channel.subscribed" && e.payload.channelId === largeCh.id,
        );
        expect(ack.payload.isLargeChannel).toBe(true);
        expect(ack.payload.presenceMode).toBe("pull");
        expect(ack.payload.memberCount).toBe(5000);
        return { user: u, conn: c };
      }),
    );

    try {
      // Kênh lớn: gửi presence.heartbeat KHÔNG được phát khung push presence.update nào (tránh bão O(N^2))
      liveConns[0]!.conn.send("presence.heartbeat", { channelId: largeCh.id });
      await new Promise((r) => setTimeout(r, 250));
      for (const lc of liveConns) {
        const pushEvents = lc.conn.events.filter(
          (e) => e.type === "presence.update" && e.payload.channelId === largeCh.id,
        );
        expect(pushEvents).toHaveLength(0);
      }

      // Kéo presence qua HTTP GET & qua WS presence.pull
      const pullHttp = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${largeCh.id}/presence`, {
          headers: { Authorization: `Bearer ${liveUsers[0]!.jwt}` },
        })
      ).json()) as {
        channelId: string;
        memberCount: number;
        isLargeChannel: boolean;
        presenceMode: string;
        onlineCount: number;
        sampleUserIds: string[];
      };
      expect(pullHttp.isLargeChannel).toBe(true);
      expect(pullHttp.presenceMode).toBe("pull");
      expect(pullHttp.memberCount).toBe(5000);
      expect(pullHttp.onlineCount).toBeGreaterThanOrEqual(20);
      expect(pullHttp.sampleUserIds.length).toBeGreaterThan(0);

      liveConns[0]!.conn.send("presence.pull", { channelId: largeCh.id });
      const pullWs = await liveConns[0]!.conn.waitForEvent(
        (e) => e.type === "presence.snapshot" && e.payload.channelId === largeCh.id,
      );
      expect(pullWs.payload.mode).toBe("pull");
      expect(Number(pullWs.payload.onlineCount)).toBeGreaterThanOrEqual(20);

      // MEMBER không được dùng @channel (403); OWNER gửi @channel được (201) + đo O(1) SQL
      const memberAtCh = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${largeCh.id}/messages`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${liveUsers[0]!.jwt}`,
          },
          body: JSON.stringify({
            content: "@channel from member",
            clientMessageId: crypto.randomUUID(),
            mentionChannel: true,
          }),
        },
      );
      expect(memberAtCh.status).toBe(403);

      // Bắt chính xác toàn bộ 6 câu SQL (từ BEGIN -> COMMIT) của sendMessage trên kênh 5.000 thành viên
      const origConnect = apiAppPool.connect.bind(apiAppPool);
      const txBatches: string[][] = [];
      apiAppPool.connect = (async () => {
        const client = await origConnect();
        const batch: string[] = [];
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        client.query = ((sqlOrConfig: unknown, ...rest: unknown[]) => {
          const sql =
            typeof sqlOrConfig === "string"
              ? sqlOrConfig
              : String((sqlOrConfig as { text?: string })?.text ?? "");
          batch.push(sql);
          return (origQuery as (...a: unknown[]) => unknown)(sqlOrConfig, ...rest);
        }) as typeof client.query;
        client.release = ((err?: Error | boolean) => {
          client.query = origQuery;
          client.release = origRelease;
          if (batch.some((s) => s.includes("INSERT INTO outbox_events"))) {
            txBatches.push(batch);
          }
          return origRelease(err);
        }) as typeof client.release;
        return client;
      }) as typeof apiAppPool.connect;

      let ownerBroadcastId = "";
      try {
        const ownerSend = await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${largeCh.id}/messages`,
          {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
            body: JSON.stringify({
              content: "@channel Townhall 5000!",
              clientMessageId: crypto.randomUUID(),
              mentionChannel: true,
            }),
          },
        );
        expect(ownerSend.status).toBe(201);
        ownerBroadcastId = ((await ownerSend.json()) as { messageId: string }).messageId;
      } finally {
        apiAppPool.connect = origConnect;
      }
      // Bất biến O(1) NFR-03: đúng 6 câu SQL (BEGIN + set_config + channel_members + idempotency + single-CTE [seq/idem/msg/outbox] + COMMIT)
      expect(txBatches).toHaveLength(1);
      const sendSqls = txBatches[0]!;
      expect(sendSqls).toHaveLength(6);
      expect(sendSqls[0]?.trim()).toBe("BEGIN");
      expect(sendSqls[1]).toContain("set_config('app.workspace_id'");
      expect(sendSqls[2]).toContain("FROM channel_members");
      expect(sendSqls[3]).toContain("FROM message_idempotency_keys");
      expect(sendSqls[4]).toContain("UPDATE channel_sequences");
      expect(sendSqls[4]).toContain("INSERT INTO message_idempotency_keys");
      expect(sendSqls[4]).toContain("INSERT INTO messages");
      expect(sendSqls[4]).toContain("INSERT INTO outbox_events");
      expect(sendSqls[5]?.trim()).toBe("COMMIT");

      // Cả 20 kết nối WS đang mở đều nhận được tin live
      await Promise.all(
        liveConns.map((lc) =>
          lc.conn.waitForEvent(
            (e) => e.type === "chat.message" && e.payload.id === ownerBroadcastId,
          ),
        ),
      );

      // Thu hồi tư cách thành viên của user cuối cùng khỏi kênh lớn -> bị cắt quyền nhận tin ngay
      const kickedUser = liveUsers[liveUsers.length - 1]!;
      const kickedConn = liveConns[liveConns.length - 1]!.conn;
      const rmRes = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${largeCh.id}/members/${kickedUser.userId}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${ownerJwt}` } },
      );
      expect(rmRes.status).toBe(200);
      await kickedConn.waitForEvent(
        (e) => e.type === "ctrl:revoke" && e.payload.channelId === largeCh.id,
      );

      const postKickSend = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${largeCh.id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({
            content: "After-kick secret broadcast",
            clientMessageId: crypto.randomUUID(),
          }),
        })
      ).json()) as { messageId: string };

      // 19 người ở lại nhận bình thường; user bị gỡ KHÔNG nhận được
      await Promise.all(
        liveConns
          .slice(0, -1)
          .map((lc) =>
            lc.conn.waitForEvent(
              (e) => e.type === "chat.message" && e.payload.id === postKickSend.messageId,
            ),
          ),
      );
      await new Promise((r) => setTimeout(r, 150));
      const leakedToKicked = kickedConn.events.some(
        (e) => e.type === "chat.message" && e.payload.id === postKickSend.messageId,
      );
      expect(leakedToKicked).toBe(false);
    } finally {
      for (const lc of liveConns) lc.conn.ws.close();
    }
  });

  it("drops a stalled slow consumer via backpressure without blocking fast consumers", async () => {
    const bpGwRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const bpGwRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const bpGw = createGatewayServer({
      redis: bpGwRedis,
      redisSub: bpGwRedisSub,
      metrics: createServiceMetrics("test-gd3c-bp-gw"),
      logger: createLogger("test-gd3c-bp-gw"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      maxSocketBufferedBytes: 16 * 1024,
      maxPendingSendFrames: 10,
    });
    await new Promise<void>((resolve) => bpGw.server.listen(0, "127.0.0.1", resolve));
    const bpGwUrl = `ws://127.0.0.1:${(bpGw.server.address() as AddressInfo).port}`;

    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "backpressure-iso", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    const fastUser = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: `bp-fast-${Date.now().toString(36)}@acme.local`,
      displayName: "Fast Consumer",
    });
    const slowUser = await registerAndJoinWorkspace({
      apiBaseUrl,
      wsId,
      ownerJwt,
      email: `bp-slow-${Date.now().toString(36)}@acme.local`,
      displayName: "Slow Consumer",
    });
    await Promise.all([
      fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
        method: "POST",
        headers: { Authorization: `Bearer ${fastUser.jwt}` },
      }),
      fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
        method: "POST",
        headers: { Authorization: `Bearer ${slowUser.jwt}` },
      }),
    ]);

    const fastConn = await connectWsClient({
      apiBaseUrl,
      gwUrl: bpGwUrl,
      allowedOrigin,
      jwt: fastUser.jwt,
    });
    const knownClients = new Set(bpGw.wss.clients);
    const slowConn = await connectWsClient({
      apiBaseUrl,
      gwUrl: bpGwUrl,
      allowedOrigin,
      jwt: slowUser.jwt,
    });
    const serverSlowWs = Array.from(bpGw.wss.clients).find((c) => !knownClients.has(c));

    try {
      fastConn.send("channel.subscribe", { channelId: ch.id });
      slowConn.send("channel.subscribe", { channelId: ch.id });
      await Promise.all([
        fastConn.waitForEvent(
          (e) => e.type === "channel.subscribed" && e.payload.channelId === ch.id,
        ),
        slowConn.waitForEvent(
          (e) => e.type === "channel.subscribed" && e.payload.channelId === ch.id,
        ),
      ]);

      const slowClosedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
        slowConn.ws.on("close", (code, reason) =>
          resolve({ code, reason: reason.toString("utf8") }),
        );
      });

      // Mô phỏng kernel socket send buffer đầy (TCP ZeroWindow) trên server socket của slow consumer
      const slowServerSock = (
        serverSlowWs as unknown as {
          _socket?: {
            _write: (...args: unknown[]) => void;
            _writev?: (...args: unknown[]) => void;
          };
        }
      )?._socket;
      expect(slowServerSock).toBeDefined();
      if (slowServerSock) {
        slowServerSock._write = () => {
          // Giữ callback chưa drain để Node Writable tích luỹ writableLength / ws.bufferedAmount thật
        };
        slowServerSock._writev = () => {
          // ws.Sender gọi cork()/uncork() nên đi qua _writev trên Node net.Socket
        };
      }

      // Bắn burst 20 tin × 3.8 KB (~76 KB > trần maxSocketBufferedBytes=16 KB)
      const largeBody = "B".repeat(3800);
      const sentIds = await Promise.all(
        Array.from({ length: 20 }, async (_, idx) => {
          const r = (await (
            await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/messages`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: `Bearer ${ownerJwt}`,
              },
              body: JSON.stringify({
                content: `${idx}:${largeBody}`,
                clientMessageId: crypto.randomUUID(),
              }),
            })
          ).json()) as { messageId: string };
          return r.messageId;
        }),
      );

      // Fast consumer nhận đủ 100% (20/20) không bị nghẽn theo slow consumer
      await Promise.all(
        sentIds.map((id) =>
          fastConn.waitForEvent((e) => e.type === "chat.message" && e.payload.id === id, 10_000),
        ),
      );

      // Slow consumer đã bị Gateway ngắt kết nối vì backpressure (4008 SLOW_CONSUMER hoặc terminate 1006)
      const closedInfo = await slowClosedPromise;
      expect(bpGw.getSlowConsumerDisconnects()).toBeGreaterThanOrEqual(1);
      expect([1006, 4008]).toContain(closedInfo.code);
    } finally {
      fastConn.ws.close();
      slowConn.ws.close();
      await bpGw.close();
      await Promise.allSettled([bpGwRedisSub.quit(), bpGwRedis.quit()]);
    }
  });

  it("handles concurrent join/leave storm (250 parallel ops) on a large channel without deadlocks or member_count drift", async () => {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ name: "join-leave-storm", type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    // Seed sẵn 3.000 thành viên nền (kênh lớn) + 250 user thật qua SQL + TokenService (tránh 250 lần Argon2id gây nghẽn CPU CI)
    await pgEnv.ownerPool.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
       SELECT $1::uuid, $2::uuid, (substr(md5(g::text || $2::text), 1, 8) || '-' ||
                       substr(md5(g::text || $2::text), 9, 4) || '-4' ||
                       substr(md5(g::text || $2::text), 14, 3) || '-8' ||
                       substr(md5(g::text || $2::text), 18, 3) || '-' ||
                       substr(md5(g::text || $2::text), 21, 12))::uuid,
              'MEMBER'
       FROM generate_series(1, 3000) AS g`,
      [wsId, ch.id],
    );

    const tokenService = apiApp.get(TokenService);
    const stormUsers: Array<{ userId: string; jwt: string }> = Array.from({ length: 250 }, () => ({
      userId: crypto.randomUUID(),
      jwt: "",
    }));
    await pgEnv.ownerPool.query(
      `INSERT INTO users (id, email, password_hash, display_name)
       SELECT id, 'storm-' || id::text || '@acme.local', 'non-login-storm-hash', 'Storm ' || ordinality
       FROM UNNEST($1::uuid[]) WITH ORDINALITY AS t(id, ordinality)`,
      [stormUsers.map((u) => u.userId)],
    );
    await pgEnv.ownerPool.query(
      `INSERT INTO workspace_memberships (id, workspace_id, user_id, role, status)
       SELECT gen_random_uuid(), $1::uuid, id, 'MEMBER', 'ACTIVE'
       FROM UNNEST($2::uuid[]) AS t(id)`,
      [wsId, stormUsers.map((u) => u.userId)],
    );
    await Promise.all(
      stormUsers.map(async (u) => {
        const signed = await tokenService.signAccessToken({
          userId: u.userId,
          sessionId: crypto.randomUUID(),
          scope: "workspace",
          workspaceId: wsId,
          role: "MEMBER",
        });
        u.jwt = signed.token;
      }),
    );

    // 100 user đã tham gia trước để lát nữa rời song song với 150 user tham gia mới
    await Promise.all(
      stormUsers.slice(0, 100).map((u) =>
        fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
          method: "POST",
          headers: { Authorization: `Bearer ${u.jwt}` },
        }),
      ),
    );

    const latenciesMs: number[] = [];
    const results = await Promise.all([
      ...stormUsers.slice(100).map(async (u) => {
        const t0 = performance.now();
        const res = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/join`, {
          method: "POST",
          headers: { Authorization: `Bearer ${u.jwt}` },
        });
        latenciesMs.push(performance.now() - t0);
        return res.status;
      }),
      ...stormUsers.slice(0, 100).map(async (u) => {
        const t0 = performance.now();
        const res = await fetch(
          `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${ch.id}/members/${u.userId}`,
          { method: "DELETE", headers: { Authorization: `Bearer ${ownerJwt}` } },
        );
        latenciesMs.push(performance.now() - t0);
        return res.status;
      }),
    ]);

    expect(results.every((s) => s === 200)).toBe(true);

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)]!;
    const p95 = sorted[Math.floor(sorted.length * 0.95)]!;
    const max = sorted[sorted.length - 1]!;
    console.log(
      JSON.stringify({
        stormOps: results.length,
        p50Ms: Number(p50.toFixed(1)),
        p95Ms: Number(p95.toFixed(1)),
        maxMs: Number(max.toFixed(1)),
      }),
    );

    // Kiểm chứng không sai lệch bucket member_count so với COUNT(*) thật: 1 (owner) + 3000 + 150 = 3151
    const verifyRes = await pgEnv.ownerPool.query<{
      cached_count: number;
      actual_count: string;
    }>(
      `SELECT COALESCE((SELECT SUM(b.member_count)::int FROM channel_member_buckets b WHERE b.workspace_id = c.workspace_id AND b.channel_id = c.id), 0) AS cached_count,
              (SELECT count(*)::text FROM channel_members cm WHERE cm.workspace_id = c.workspace_id AND cm.channel_id = c.id) AS actual_count
       FROM channels c
       WHERE c.workspace_id = $1 AND c.id = $2`,
      [wsId, ch.id],
    );
    expect(verifyRes.rows[0]?.cached_count).toBe(3151);
    expect(Number(verifyRes.rows[0]?.actual_count)).toBe(3151);
  });
});
