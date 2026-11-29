import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { ChatService, createApiApp } from "@nexushub/api";
import { assertNonBypassRlsConnection } from "@nexushub/db";

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx]!.toFixed(3));
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
}

async function countSql<T>(
  pool: Pool,
  fn: () => Promise<T>,
): Promise<{ result: T; sql: number; ms: number }> {
  let sql = 0;
  const origConnect = pool.connect.bind(pool);
  pool.connect = async () => {
    const client = await origConnect();
    const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((...args: unknown[]) => {
      sql++;
      return origQuery(...args);
    }) as typeof client.query;
    return client;
  };
  const t0 = performance.now();
  try {
    const result = await fn();
    return { result, sql, ms: Number((performance.now() - t0).toFixed(3)) };
  } finally {
    pool.connect = origConnect;
  }
}

async function main() {
  process.env.CHAT_RATE_LIMIT_MAX = "100000";

  const pgHost = process.env.PG_HOST ?? "127.0.0.1";
  const pgPort = Number(process.env.PG_PORT ?? 5436);
  const pgDb = process.env.PG_DB ?? "nexushub";
  const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
  const redisPort = Number(process.env.REDIS_PORT ?? 6382);

  const ownerPool = new Pool({
    connectionString: `postgres://nexushub_owner:nexushub_owner_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const appPool = new Pool({
    connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 15,
  });
  const authPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });

  await assertNonBypassRlsConnection(appPool, "app_rls_user");

  const apiRedis = new Redis({ host: redisHost, port: redisPort });
  const apiApp = await createApiApp({
    appPool,
    authPool,
    redis: apiRedis,
    allowedOrigins: ["http://127.0.0.1:3005"],
  });
  await apiApp.listen(0, "127.0.0.1");
  const apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;
  const chatService = apiApp.get(ChatService);

  const suffix = Date.now().toString(36);
  const regJson = (await (
    await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `gd3b-bench-${suffix}@example.com`,
        password: "gd3b bench secure pass",
        displayName: "GD3b Bench",
      }),
    })
  ).json()) as { accessToken: string; user: { id: string } };
  const userId = regJson.user.id;

  const wsJson = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${regJson.accessToken}`,
      },
      body: JSON.stringify({ name: `GD3b Bench ${suffix}` }),
    })
  ).json()) as { workspace: { id: string }; accessToken: string };
  const wsId = wsJson.workspace.id;
  const jwt = wsJson.accessToken;

  const rounds = 100;
  const bySize: Array<Record<string, unknown>> = [];

  for (const memberCount of [50, 500, 5000]) {
    const ch = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${jwt}` },
        body: JSON.stringify({ name: `bench3b-${memberCount}`, type: "PUBLIC" }),
      })
    ).json()) as { id: string };

    await ownerPool.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
       SELECT $1, $2, gen_random_uuid(), 'MEMBER'
       FROM generate_series(1, $3)`,
      [wsId, ch.id, memberCount - 1],
    );

    const sendMs: number[] = [];
    const editMs: number[] = [];
    const reactMs: number[] = [];
    const sendSql = new Set<number>();
    const threadSql = new Set<number>();
    const editSql = new Set<number>();
    const reactAddSql = new Set<number>();
    const reactDelSql = new Set<number>();
    const delSql = new Set<number>();
    const readSql = new Set<number>();
    const unreadSql = new Set<number>();

    for (let i = 0; i < rounds; i++) {
      const s = await countSql(appPool, () =>
        chatService.sendMessage({
          workspaceId: wsId,
          channelId: ch.id,
          senderId: userId,
          senderRole: "OWNER",
          content: `msg-${i}`,
          clientMessageId: crypto.randomUUID(),
        }),
      );
      sendSql.add(s.sql);
      sendMs.push(s.ms);

      const e = await countSql(appPool, () =>
        chatService.editMessage({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: s.result.messageId,
          actorUserId: userId,
          actorRole: "OWNER",
          content: `msg-edited-${i}`,
        }),
      );
      editSql.add(e.sql);
      editMs.push(e.ms);

      const ra = await countSql(appPool, () =>
        chatService.addReaction({
          workspaceId: wsId,
          channelId: ch.id,
          messageId: s.result.messageId,
          userId,
          role: "OWNER",
          emoji: "👍",
        }),
      );
      reactAddSql.add(ra.sql);
      reactMs.push(ra.ms);

      if (i < 10) {
        const th = await countSql(appPool, () =>
          chatService.sendMessage({
            workspaceId: wsId,
            channelId: ch.id,
            senderId: userId,
            senderRole: "OWNER",
            content: `reply-${i}`,
            clientMessageId: crypto.randomUUID(),
            parentMessageId: s.result.messageId,
          }),
        );
        threadSql.add(th.sql);

        const rd = await countSql(appPool, () =>
          chatService.removeReaction({
            workspaceId: wsId,
            channelId: ch.id,
            messageId: s.result.messageId,
            userId,
            role: "OWNER",
            emoji: "👍",
          }),
        );
        reactDelSql.add(rd.sql);

        const dm = await countSql(appPool, () =>
          chatService.deleteMessage({
            workspaceId: wsId,
            channelId: ch.id,
            messageId: s.result.messageId,
            actorUserId: userId,
            actorRole: "OWNER",
          }),
        );
        delSql.add(dm.sql);

        const mr = await countSql(appPool, () =>
          chatService.markChannelRead({
            workspaceId: wsId,
            channelId: ch.id,
            userId,
            role: "OWNER",
            lastReadSeq: s.result.seq,
          }),
        );
        readSql.add(mr.sql);

        const us = await countSql(appPool, () =>
          chatService.getUnreadSummary({ workspaceId: wsId, userId, role: "OWNER" }),
        );
        unreadSql.add(us.sql);
      }
    }

    bySize.push({
      memberCount,
      rounds,
      sqlCounts: {
        sendMessage: Array.from(sendSql),
        sendThreadReply: Array.from(threadSql),
        editMessage: Array.from(editSql),
        addReaction: Array.from(reactAddSql),
        removeReaction: Array.from(reactDelSql),
        deleteMessage: Array.from(delSql),
        markChannelRead: Array.from(readSql),
        getUnreadSummary: Array.from(unreadSql),
      },
      sendMs: summarize(sendMs),
      editMs: summarize(editMs),
      addReactionMs: summarize(reactMs),
    });
  }

  console.log(
    JSON.stringify(
      {
        machine: {
          cpu: os.cpus()[0]?.model ?? "unknown",
          cores: os.cpus().length,
          ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
          node: process.version,
        },
        o1Invariant: bySize.every(
          (b) => JSON.stringify(b.sqlCounts) === JSON.stringify(bySize[0]!.sqlCounts),
        ),
        results: bySize,
      },
      null,
      2,
    ),
  );

  await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);
  await apiApp.close();
  await Promise.allSettled([apiRedis.quit(), appPool.end(), authPool.end(), ownerPool.end()]);
}

void main();
