import crypto from "node:crypto";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { TextEncoder } from "node:util";
import { SignJWT } from "jose";
import WebSocket from "ws";
import { InternalHttpClient } from "@nexushub/shared/internal-http";

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    min: Number((sorted[0] ?? 0).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

function medianOf(values) {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(2));
}

async function signAccessToken({ userId, workspaceId, role, sessionId, jwtSecret }) {
  return new SignJWT({
    sub: userId,
    sid: sessionId,
    scope: "workspace",
    workspaceId,
    role,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("nexushub-api")
    .setAudience("nexushub-api")
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(new TextEncoder().encode(jwtSecret));
}

async function connectWsClient({
  apiClient,
  wsUrl,
  origin,
  userId,
  workspaceId,
  role,
  sessionId,
  jwtSecret,
}) {
  const token = await signAccessToken({ userId, workspaceId, role, sessionId, jwtSecret });
  const ticketRes = await apiClient.postJson(
    "/api/v1/ws-ticket",
    {},
    {
      authorization: `Bearer ${token}`,
      origin,
    },
  );
  if (!ticketRes.ok) {
    throw new Error(`ws-ticket failed: ${ticketRes.status} ${ticketRes.bodyText}`);
  }
  const { ticket } = ticketRes.json();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`, {
      headers: { origin },
    });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WS ready timeout for user ${userId}`));
    }, 15_000);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "ws.ready") {
          clearTimeout(timer);
          ws.off("message", onMessage);
          resolve({ ws, token });
        }
      } catch {
        // ignore
      }
    };
    ws.on("message", onMessage);
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function subscribeChannel(ws, channelId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`channel.subscribe timeout for ${channelId}`));
    }, 15_000);
    const onMsg = (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "channel.subscribed" && msg.payload?.channelId === channelId) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(msg.payload);
        } else if (msg.type === "ws.error" && msg.payload?.channelId === channelId) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          reject(new Error(`channel.subscribe error: ${JSON.stringify(msg.payload)}`));
        }
      } catch {
        // ignore
      }
    };
    ws.on("message", onMsg);
    ws.send(
      JSON.stringify({
        v: 1,
        type: "channel.subscribe",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: { channelId },
      }),
    );
  });
}

async function runInternalHttpBench({ apiHost, internalSecret, workspaceId, channelId, userIds }) {
  const fetchClient = new InternalHttpClient(apiHost, {
    useFetch: true,
    timeoutMs: 8_000,
    defaultHeaders: { "x-internal-secret": internalSecret },
  });
  const nodelayClient = new InternalHttpClient(apiHost, {
    useFetch: false,
    maxSockets: 64,
    timeoutMs: 8_000,
    defaultHeaders: { "x-internal-secret": internalSecret },
  });

  // Warmup
  for (let i = 0; i < 10; i++) {
    await fetchClient.postJson("/internal/v1/chat/messages/batch-range", {
      workspaceId,
      channelId,
      minSeq: 1,
      maxSeq: 10,
    });
    await nodelayClient.postJson("/internal/v1/chat/messages/batch-range", {
      workspaceId,
      channelId,
      minSeq: 1,
      maxSeq: 10,
    });
  }

  const hydrateRounds = [];
  const revalidateRounds = [];

  for (let r = 1; r <= 3; r++) {
    const beforeLat = [];
    const afterLat = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      const res = await fetchClient.postJson("/internal/v1/chat/messages/batch-range", {
        workspaceId,
        channelId,
        minSeq: 1,
        maxSeq: 20,
      });
      if (!res.ok) throw new Error(`batch-range fetch failed: ${res.status}`);
      beforeLat.push(performance.now() - t0);

      const t1 = performance.now();
      const res2 = await nodelayClient.postJson("/internal/v1/chat/messages/batch-range", {
        workspaceId,
        channelId,
        minSeq: 1,
        maxSeq: 20,
      });
      if (!res2.ok) throw new Error(`batch-range nodelay failed: ${res2.status}`);
      afterLat.push(performance.now() - t1);
    }
    hydrateRounds.push({
      round: r,
      beforeFetch: summarize(beforeLat),
      afterNoDelay: summarize(afterLat),
    });

    const revBeforeLat = [];
    const revAfterLat = [];
    const checks = userIds.slice(0, 20).map((userId) => ({
      userId,
      channelIds: [channelId],
    }));
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      const res = await fetchClient.postJson("/internal/v1/chat/subscriptions/revalidate", {
        workspaceId,
        checks,
      });
      if (!res.ok) throw new Error(`revalidate fetch failed: ${res.status}`);
      revBeforeLat.push(performance.now() - t0);

      const t1 = performance.now();
      const res2 = await nodelayClient.postJson("/internal/v1/chat/subscriptions/revalidate", {
        workspaceId,
        checks,
      });
      if (!res2.ok) throw new Error(`revalidate nodelay failed: ${res2.status}`);
      revAfterLat.push(performance.now() - t1);
    }
    revalidateRounds.push({
      round: r,
      beforeFetch: summarize(revBeforeLat),
      afterNoDelay: summarize(revAfterLat),
    });
  }

  fetchClient.close();
  nodelayClient.close();

  return {
    hydrateBatchRange: {
      rounds: hydrateRounds,
      beforeFetchP50Median: medianOf(hydrateRounds.map((x) => x.beforeFetch.p50)),
      beforeFetchP95Median: medianOf(hydrateRounds.map((x) => x.beforeFetch.p95)),
      afterNoDelayP50Median: medianOf(hydrateRounds.map((x) => x.afterNoDelay.p50)),
      afterNoDelayP95Median: medianOf(hydrateRounds.map((x) => x.afterNoDelay.p95)),
    },
    revalidateSubscriptions: {
      rounds: revalidateRounds,
      beforeFetchP50Median: medianOf(revalidateRounds.map((x) => x.beforeFetch.p50)),
      beforeFetchP95Median: medianOf(revalidateRounds.map((x) => x.beforeFetch.p95)),
      afterNoDelayP50Median: medianOf(revalidateRounds.map((x) => x.afterNoDelay.p50)),
      afterNoDelayP95Median: medianOf(revalidateRounds.map((x) => x.afterNoDelay.p95)),
    },
  };
}

async function measureWsE2eHydratePair({
  apiClient,
  legacyWsUrl,
  nodelayWsUrl,
  origin,
  workspaceId,
  legacyChannelId,
  nodelayChannelId,
  userIds,
  sessionIds,
  jwtSecret,
}) {
  const sendAndAwaitDelivery = async (wsSenders, wsReceiver, channelId, count) => {
    const latencies = [];
    for (let i = 0; i < count; i++) {
      const wsSender = wsSenders[i % wsSenders.length];
      const clientMessageId = crypto.randomUUID();
      const sentAt = performance.now();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          wsReceiver.off("message", onRecv);
          reject(new Error(`WS delivery timeout for ${clientMessageId}`));
        }, 10_000);
        const onRecv = (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (
              msg.type === "chat.message" &&
              msg.payload?.channelId === channelId &&
              msg.payload?.clientMessageId === clientMessageId
            ) {
              clearTimeout(timer);
              wsReceiver.off("message", onRecv);
              latencies.push(performance.now() - sentAt);
              resolve();
            }
          } catch {
            // ignore
          }
        };
        wsReceiver.on("message", onRecv);
        wsSender.send(
          JSON.stringify({
            v: 1,
            type: "chat.send",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: {
              channelId,
              clientMessageId,
              content: `compose hydrate bench ${i}`,
            },
          }),
        );
      });
    }
    return summarize(latencies);
  };

  const legacySenders = [];
  const nodelaySenders = [];
  for (let i = 0; i < 8; i++) {
    const role = i === 0 ? "OWNER" : "MEMBER";
    const ls = await connectWsClient({
      apiClient,
      wsUrl: legacyWsUrl,
      origin,
      userId: userIds[i],
      workspaceId,
      role,
      sessionId: sessionIds[i],
      jwtSecret,
    });
    await subscribeChannel(ls.ws, legacyChannelId);
    legacySenders.push(ls);

    const ns = await connectWsClient({
      apiClient,
      wsUrl: nodelayWsUrl,
      origin,
      userId: userIds[i],
      workspaceId,
      role,
      sessionId: sessionIds[i + 10],
      jwtSecret,
    });
    await subscribeChannel(ns.ws, nodelayChannelId);
    nodelaySenders.push(ns);
  }

  const legacyRecv = await connectWsClient({
    apiClient,
    wsUrl: legacyWsUrl,
    origin,
    userId: userIds[8],
    workspaceId,
    role: "MEMBER",
    sessionId: sessionIds[8],
    jwtSecret,
  });
  await subscribeChannel(legacyRecv.ws, legacyChannelId);

  const nodelayRecv = await connectWsClient({
    apiClient,
    wsUrl: nodelayWsUrl,
    origin,
    userId: userIds[9],
    workspaceId,
    role: "MEMBER",
    sessionId: sessionIds[9],
    jwtSecret,
  });
  await subscribeChannel(nodelayRecv.ws, nodelayChannelId);

  const lsWs = legacySenders.map((s) => s.ws);
  const nsWs = nodelaySenders.map((s) => s.ws);

  // Warmup
  await sendAndAwaitDelivery(lsWs, legacyRecv.ws, legacyChannelId, 8);
  await sendAndAwaitDelivery(nsWs, nodelayRecv.ws, nodelayChannelId, 8);
  await new Promise((r) => setTimeout(r, 5_100));

  const rounds = [];
  for (let r = 1; r <= 3; r++) {
    const beforeFetch = await sendAndAwaitDelivery(lsWs, legacyRecv.ws, legacyChannelId, 60);
    const afterNoDelay = await sendAndAwaitDelivery(nsWs, nodelayRecv.ws, nodelayChannelId, 60);
    rounds.push({ round: r, beforeFetch, afterNoDelay });
    if (r < 3) {
      await new Promise((rWait) => setTimeout(rWait, 5_100));
    }
  }

  for (const s of legacySenders) s.ws.close();
  for (const s of nodelaySenders) s.ws.close();
  legacyRecv.ws.close();
  nodelayRecv.ws.close();

  return {
    rounds,
    beforeFetchP50Median: medianOf(rounds.map((x) => x.beforeFetch.p50)),
    beforeFetchP95Median: medianOf(rounds.map((x) => x.beforeFetch.p95)),
    afterNoDelayP50Median: medianOf(rounds.map((x) => x.afterNoDelay.p50)),
    afterNoDelayP95Median: medianOf(rounds.map((x) => x.afterNoDelay.p95)),
  };
}

async function run500WsLoadTest({
  apiClient,
  wsUrl,
  origin,
  workspaceId,
  channelId,
  userIds,
  sessionIds,
  jwtSecret,
}) {
  const clients = [];
  const connectBatchSize = 25;
  let largeChannelVerified = false;

  for (let i = 0; i < 500; i += connectBatchSize) {
    const batch = [];
    for (let j = i; j < Math.min(500, i + connectBatchSize); j++) {
      batch.push(
        (async () => {
          const conn = await connectWsClient({
            apiClient,
            wsUrl,
            origin,
            userId: userIds[j],
            workspaceId,
            role: j === 0 ? "OWNER" : "MEMBER",
            sessionId: sessionIds[j],
            jwtSecret,
          });
          const sub = await subscribeChannel(conn.ws, channelId);
          if (!largeChannelVerified && sub.isLargeChannel && sub.presenceMode === "pull") {
            largeChannelVerified = true;
          }
          clients.push(conn);
        })(),
      );
    }
    await Promise.all(batch);
  }

  if (!largeChannelVerified || clients.length !== 500) {
    throw new Error(
      `Expected 500 WS clients + largeChannel pull mode; got ${clients.length}, large=${largeChannelVerified}`,
    );
  }

  const rounds = [];
  for (let r = 1; r <= 3; r++) {
    const expectedMsgs = 60;
    const sentMap = new Map();
    const deliveryLatencies = [];
    let deliveredFrames = 0;

    const allDeliveredPromise = new Promise((resolve, reject) => {
      const targetFrames = expectedMsgs * clients.length;
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Round ${r} timeout: delivered ${deliveredFrames}/${targetFrames} frames`,
          ),
        );
      }, 30_000);

      for (const c of clients) {
        c._roundHandler = (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.type === "chat.message" && msg.payload?.channelId === channelId) {
              const sentAt = sentMap.get(msg.payload.clientMessageId);
              if (sentAt !== undefined) {
                deliveryLatencies.push(performance.now() - sentAt);
                deliveredFrames++;
                if (deliveredFrames >= targetFrames) {
                  clearTimeout(timer);
                  resolve();
                }
              }
            }
          } catch {
            // ignore
          }
        };
        c.ws.on("message", c._roundHandler);
      }
    });

    for (let m = 0; m < expectedMsgs; m++) {
      const sender = clients[m % 20];
      const cmid = crypto.randomUUID();
      sentMap.set(cmid, performance.now());
      sender.ws.send(
        JSON.stringify({
          v: 1,
          type: "chat.send",
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          payload: {
            channelId,
            clientMessageId: cmid,
            content: `linux compose 500ws r${r} m${m}`,
          },
        }),
      );
      await new Promise((res) => setTimeout(res, 15));
    }

    await allDeliveredPromise;
    for (const c of clients) {
      if (c._roundHandler) {
        c.ws.off("message", c._roundHandler);
        delete c._roundHandler;
      }
    }

    rounds.push({
      round: r,
      expectedFrames: expectedMsgs * clients.length,
      deliveredFrames,
      deliveryRatePercent: Number(((deliveredFrames / (expectedMsgs * clients.length)) * 100).toFixed(2)),
      latency: summarize(deliveryLatencies),
    });

    await new Promise((res) => setTimeout(res, 400));
  }

  // Pull presence benchmark (30 calls)
  const pullLatencies = [];
  const ownerToken = clients[0].token;
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    const res = await apiClient.get(
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/presence`,
      {
        authorization: `Bearer ${ownerToken}`,
        origin,
      },
    );
    if (!res.ok) throw new Error(`Pull presence failed: ${res.status}`);
    pullLatencies.push(performance.now() - t0);
  }

  for (const c of clients) {
    c.ws.close();
  }

  return {
    connectedClients: clients.length,
    largeChannelPullVerified: largeChannelVerified,
    rounds,
    p50MedianMs: medianOf(rounds.map((x) => x.latency.p50)),
    p95MedianMs: medianOf(rounds.map((x) => x.latency.p95)),
    p99MedianMs: medianOf(rounds.map((x) => x.latency.p99)),
    pullPresence: summarize(pullLatencies),
  };
}

async function main() {
  const seed = JSON.parse(fs.readFileSync(process.env.BENCH_SEED_PATH, "utf8"));
  const apiHost = process.env.INTERNAL_API_URL;
  const legacyWsUrl = process.env.LEGACY_WS_URL;
  const nodelayWsUrl = process.env.NODELAY_WS_URL;
  const origin = process.env.ALLOWED_ORIGIN;
  const internalSecret = process.env.INTERNAL_API_SECRET;
  const jwtSecret = process.env.JWT_SECRET;

  const apiClient = new InternalHttpClient(apiHost, {
    useFetch: false,
    maxSockets: 128,
    timeoutMs: 10_000,
    defaultHeaders: { "x-internal-secret": internalSecret },
  });

  const internalHttp = await runInternalHttpBench({
    apiHost,
    internalSecret,
    workspaceId: seed.workspaceId,
    channelId: seed.legacyChannelId,
    userIds: seed.userIds,
  });

  const wsHydrateE2e = await measureWsE2eHydratePair({
    apiClient,
    legacyWsUrl,
    nodelayWsUrl,
    origin,
    workspaceId: seed.workspaceId,
    legacyChannelId: seed.legacyChannelId,
    nodelayChannelId: seed.nodelayChannelId,
    userIds: seed.userIds,
    sessionIds: seed.sessionIds.slice(0, 20),
    jwtSecret,
  });

  const load500Ws = await run500WsLoadTest({
    apiClient,
    wsUrl: nodelayWsUrl,
    origin,
    workspaceId: seed.workspaceId,
    channelId: seed.largeChannelId,
    userIds: seed.userIds,
    sessionIds: seed.sessionIds,
    jwtSecret,
  });

  apiClient.close();

  const output = {
    measuredAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    internalHttp,
    wsHydrateE2e,
    load500Ws,
  };
  console.log("RESULT_JSON:" + JSON.stringify(output));
  console.log("COMPOSE_BENCH_DONE");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
