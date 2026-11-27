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

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx]!.toFixed(3));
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
  const channelId = randomUUID();
  const senderId = randomUUID();

  await ownerPool.query(`INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'Baseline WS')`, [
    wsId,
    `baseline-${wsId.slice(0, 8)}`,
  ]);

  await withTenantTx(appPool, wsId, async ({ client }) => {
    await client.query(`INSERT INTO channels (id, workspace_id, type, name) VALUES ($1, $2, 'PRIVATE', 'bench')`, [
      channelId,
      wsId,
    ]);
    await client.query(`INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)`, [
      channelId,
      wsId,
    ]);
    await client.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id, role) VALUES ($1, $2, $3, 'MEMBER')`,
      [wsId, channelId, senderId],
    );
  });

  const iterations = 300;
  const warmup = 20;
  const durationsMs: number[] = [];
  let sqlStatementsPerWrite = 0;

  for (let i = 0; i < warmup + iterations; i++) {
    let stmtCount = 0;
    const t0 = performance.now();

    await withTenantTx(appPool, wsId, async ({ client }) => {
      // withTenantTx chạy: BEGIN (1) + set_config (2) + ... + COMMIT (cuối)
      stmtCount += 2;

      // 1) Kiểm tra thành viên người gửi (dưới FORCE RLS)
      const mem = await client.query<{ user_id: string }>(
        `SELECT user_id FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`,
        [wsId, channelId, senderId],
      );
      stmtCount++;
      if (mem.rows.length === 0) throw new Error("FORBIDDEN");

      // 2) Cấp seq
      const seqRes = await client.query<{ last_seq: string }>(
        `UPDATE channel_sequences SET last_seq = last_seq + 1
         WHERE workspace_id = $1 AND channel_id = $2
         RETURNING last_seq`,
        [wsId, channelId],
      );
      stmtCount++;
      const seq = Number(seqRes.rows[0]!.last_seq);
      const msgId = randomUUID();

      // 3) Insert message
      await client.query(
        `INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [msgId, wsId, channelId, seq, randomUUID(), senderId, `baseline-msg-${i}`],
      );
      stmtCount++;

      // 4) Insert outbox
      await client.query(
        `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
         VALUES ($1, 'message', $2, 'chat.message', $3::jsonb, '00-00000000000000000000000000000000-0000000000000000-01')`,
        [wsId, msgId, JSON.stringify({ seq })],
      );
      stmtCount++;
    });

    stmtCount++; // COMMIT
    const elapsed = performance.now() - t0;
    if (i === warmup) {
      sqlStatementsPerWrite = stmtCount;
    }
    if (i >= warmup) {
      durationsMs.push(elapsed);
    }
  }

  const sorted = [...durationsMs].sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        benchmark: "baseline-rls-write",
        dbRole: APP_USER,
        forceRlsEnabled: true,
        iterations,
        warmup,
        sqlStatementsPerWrite,
        latencyMs: {
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          p99: percentile(sorted, 99),
          min: Number(sorted[0]!.toFixed(3)),
          max: Number(sorted[sorted.length - 1]!.toFixed(3)),
        },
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
