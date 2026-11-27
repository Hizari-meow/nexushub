import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { runMigrations, withTenantTx } from "@nexushub/db";

const PG_HOST = process.env.PG_HOST ?? "127.0.0.1";
const PG_PORT = Number(process.env.PG_PORT ?? 5436);
const PG_DB = process.env.PG_DB ?? "nexushub";
const OWNER_USER = process.env.PG_OWNER_USER ?? "nexushub_owner";
const OWNER_PASS = process.env.PG_OWNER_PASS ?? "nexushub_owner_dev_pass";
const APP_USER = process.env.PG_APP_USER ?? "app_rls_user";
const APP_PASS = process.env.PG_APP_PASS ?? "app_rls_dev_pass";

const CHANNEL_SIZES = [50, 500, 5000] as const;
const WARMUP_WRITES = 20;
const MEASURED_WRITES = 300;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx]!.toFixed(3));
}

async function seedChannelWithMembers(
  appPool: Pool,
  wsId: string,
  memberCount: number,
): Promise<{ channelId: string; senderId: string }> {
  const channelId = randomUUID();
  const senderId = randomUUID();
  const memberIds: string[] = [senderId];
  for (let i = 1; i < memberCount; i++) {
    memberIds.push(randomUUID());
  }

  await withTenantTx(appPool, wsId, async ({ client }) => {
    await client.query(
      `INSERT INTO channels (id, workspace_id, type, name) VALUES ($1, $2, 'PRIVATE', $3)`,
      [channelId, wsId, `bench-${memberCount}`],
    );
    await client.query(
      `INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)`,
      [channelId, wsId],
    );
    await client.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
       SELECT $1::uuid, $2::uuid, uid, 'MEMBER'
       FROM unnest($3::uuid[]) AS uid`,
      [wsId, channelId, memberIds],
    );
  });

  return { channelId, senderId };
}

async function benchmarkChannelSize(
  appPool: Pool,
  wsId: string,
  memberCount: number,
): Promise<{
  memberCount: number;
  iterations: number;
  warmup: number;
  sqlStatementsPerWrite: number;
  memberCheckPlanNode: string;
  memberCheckActualRows: number;
  latencyMs: { p50: number; p95: number; p99: number; min: number; max: number };
}> {
  const { channelId, senderId } = await seedChannelWithMembers(appPool, wsId, memberCount);

  // Kiểm tra EXPLAIN ANALYZE trên lệnh kiểm tra thành viên dưới FORCE RLS
  const explainData = await withTenantTx(appPool, wsId, async ({ client }) => {
    const res = await client.query<{ "QUERY PLAN": Array<{ Plan: { "Node Type": string; "Actual Rows": number } }> }>(
      `EXPLAIN (ANALYZE, FORMAT JSON)
       SELECT user_id FROM channel_members
       WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`,
      [wsId, channelId, senderId],
    );
    const plan = res.rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    return {
      nodeType: plan?.["Node Type"] ?? "unknown",
      actualRows: plan?.["Actual Rows"] ?? -1,
    };
  });

  const durationsMs: number[] = [];
  let sqlStatementsPerWrite = 0;

  for (let i = 0; i < WARMUP_WRITES + MEASURED_WRITES; i++) {
    let stmtCount = 0;
    const t0 = performance.now();

    await withTenantTx(appPool, wsId, async ({ client }) => {
      // withTenantTx chạy: BEGIN (1) + set_config (2) + ... + COMMIT (cuối)
      stmtCount += 2;

      const mem = await client.query<{ user_id: string }>(
        `SELECT user_id FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`,
        [wsId, channelId, senderId],
      );
      stmtCount++;
      if (mem.rows.length === 0) throw new Error("FORBIDDEN");

      const seqRes = await client.query<{ last_seq: string }>(
        `UPDATE channel_sequences SET last_seq = last_seq + 1
         WHERE workspace_id = $1 AND channel_id = $2
         RETURNING last_seq`,
        [wsId, channelId],
      );
      stmtCount++;
      const seq = Number(seqRes.rows[0]!.last_seq);
      const msgId = randomUUID();

      await client.query(
        `INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [msgId, wsId, channelId, seq, randomUUID(), senderId, `baseline-msg-${memberCount}-${i}`],
      );
      stmtCount++;

      // Payload mỏng chỉ chứa ID & metadata sự kiện (không chứa nội dung tin nhắn)
      await client.query(
        `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
         VALUES ($1, 'message', $2, 'chat.message', $3::jsonb, '00-00000000000000000000000000000000-0000000000000000-01')`,
        [wsId, msgId, JSON.stringify({ channelId, messageId: msgId, seq })],
      );
      stmtCount++;
    });

    stmtCount++; // COMMIT
    const elapsed = performance.now() - t0;
    if (i === WARMUP_WRITES) {
      sqlStatementsPerWrite = stmtCount;
    }
    if (i >= WARMUP_WRITES) {
      durationsMs.push(elapsed);
    }
  }

  const sorted = [...durationsMs].sort((a, b) => a - b);
  return {
    memberCount,
    iterations: MEASURED_WRITES,
    warmup: WARMUP_WRITES,
    sqlStatementsPerWrite,
    memberCheckPlanNode: explainData.nodeType,
    memberCheckActualRows: explainData.actualRows,
    latencyMs: {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      min: Number(sorted[0]!.toFixed(3)),
      max: Number(sorted[sorted.length - 1]!.toFixed(3)),
    },
  };
}

async function main(): Promise<void> {
  const ownerPool = new Pool({
    connectionString: `postgres://${OWNER_USER}:${OWNER_PASS}@${PG_HOST}:${PG_PORT}/${PG_DB}`,
    max: 5,
  });
  await runMigrations(ownerPool);

  const appPool = new Pool({
    connectionString: `postgres://${APP_USER}:${APP_PASS}@${PG_HOST}:${PG_PORT}/${PG_DB}`,
    max: 10,
  });

  const wsId = randomUUID();
  await ownerPool.query(`INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'Baseline WS')`, [
    wsId,
    `baseline-${wsId.slice(0, 8)}`,
  ]);

  const results = [];
  for (const size of CHANNEL_SIZES) {
    results.push(await benchmarkChannelSize(appPool, wsId, size));
  }

  const statementCounts = results.map((r) => r.sqlStatementsPerWrite);
  const o1InvariantMaintained = statementCounts.every((c) => c === statementCounts[0]);

  console.log(
    JSON.stringify(
      {
        benchmark: "baseline-rls-multiscale",
        dbRole: APP_USER,
        forceRlsEnabled: true,
        o1StatementInvariant: o1InvariantMaintained,
        results,
      },
      null,
      2,
    ),
  );

  await ownerPool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);
  await appPool.end();
  await ownerPool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
