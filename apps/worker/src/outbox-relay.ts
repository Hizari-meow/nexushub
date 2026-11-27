import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Tracer } from "@opentelemetry/api";
import { runWithTraceParent } from "@nexushub/observability";

export interface OutboxRow {
  id: number;
  workspace_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

/**
 * Đọc một lô từ `outbox_events` bằng `FOR UPDATE SKIP LOCKED` dưới role `worker_system_user`,
 * khôi phục OTel context từ cột `trace_id` để giữ nguyên TraceId xuyên từ API -> Worker.
 */
export async function processOutboxBatch(
  workerPool: Pool,
  redisPub: Redis,
  tracer: Tracer,
  batchSize = 50,
): Promise<Array<{ id: number; traceId: string }>> {
  const client = await workerPool.connect();
  let rows: OutboxRow[] = [];

  try {
    await client.query("BEGIN");
    const res = await client.query<OutboxRow>(
      `SELECT id, workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id
       FROM outbox_events
       WHERE status = 'PENDING' AND (next_retry_at IS NULL OR next_retry_at <= now())
       ORDER BY id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    rows = res.rows;

    if (rows.length > 0) {
      const ids = rows.map((r) => Number(r.id));
      // worker_system_user chỉ có quyền UPDATE trên 4 cột vận hành (status, retry_count, next_retry_at, sent_at)
      await client.query(
        `UPDATE outbox_events SET status = 'SENT', sent_at = now() WHERE id = ANY($1::bigint[])`,
        [ids],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  const processed: Array<{ id: number; traceId: string }> = [];
  for (const row of rows) {
    const traceId = await runWithTraceParent(
      tracer,
      row.trace_id,
      `worker.outbox.${row.event_type}`,
      async (span) => {
        span.setAttribute("nexushub.workspace_id", row.workspace_id);
        span.setAttribute("nexushub.outbox_id", Number(row.id));
        const topic = `ws:${row.workspace_id}:events`;
        await redisPub.publish(
          topic,
          JSON.stringify({
            id: Number(row.id),
            eventType: row.event_type,
            aggregateId: row.aggregate_id,
            payload: row.payload,
          }),
        );
        return span.spanContext().traceId;
      },
    );
    processed.push({ id: Number(row.id), traceId });
  }

  return processed;
}
