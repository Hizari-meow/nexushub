import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Tracer } from "@opentelemetry/api";
import { runWithTraceParent, type Logger } from "@nexushub/observability";
import { OUTBOX_BACKUP_POLL_MS, OUTBOX_WAKEUP_CHANNEL } from "@nexushub/shared";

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
  const processed: Array<{ id: number; traceId: string }> = [];
  const client = await workerPool.connect();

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

    const sentIds: number[] = [];
    for (const row of res.rows) {
      try {
        const traceId = await runWithTraceParent(
          tracer,
          row.trace_id,
          `worker.outbox.${row.event_type}`,
          async (span) => {
            span.setAttribute("nexushub.workspace_id", row.workspace_id);
            span.setAttribute("nexushub.outbox_id", Number(row.id));
            const topic =
              row.aggregate_type === "channel"
                ? `ws:${row.workspace_id}:ch:${row.aggregate_id}:events`
                : `ws:${row.workspace_id}:events`;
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
        sentIds.push(Number(row.id));
        processed.push({ id: Number(row.id), traceId });
      } catch {
        // Nếu Redis lỗi tạm thời, giữ nguyên PENDING với backoff (chỉ UPDATE cột cho phép trên worker_system_user)
        await client.query(
          `UPDATE outbox_events
           SET retry_count = retry_count + 1,
               next_retry_at = now() + interval '200 milliseconds'
           WHERE id = $1`,
          [Number(row.id)],
        );
      }
    }

    if (sentIds.length > 0) {
      // worker_system_user chỉ có quyền UPDATE trên 4 cột vận hành (status, retry_count, next_retry_at, sent_at)
      await client.query(
        `UPDATE outbox_events SET status = 'SENT', sent_at = now() WHERE id = ANY($1::bigint[])`,
        [sentIds],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return processed;
}

/**
 * Vòng bơm Outbox Relay chuẩn Mode 1 (ADR-0006):
 * - Nghe tín hiệu đánh thức `outbox:wakeup` qua Redis Pub/Sub (độ trễ thấp)
 * - Kèm polling dự phòng định kỳ (`pollIntervalMs`) phòng trường hợp mất wakeup hoặc Redis rớt tạm
 * - Khoá tuần tự (`draining`/`dirty`) tránh chạy chồng lấn nhưng vẫn vét cạn batch liên tiếp
 */
export async function startOutboxRelayLoop(deps: {
  workerPool: Pool;
  redisPub: Redis;
  redisSub: Redis;
  tracer: Tracer;
  logger: Logger;
  pollIntervalMs?: number;
  batchSize?: number;
}): Promise<{ triggerDrain: () => void; stop: () => Promise<void> }> {
  const pollMs = deps.pollIntervalMs ?? OUTBOX_BACKUP_POLL_MS;
  const batchSize = deps.batchSize ?? 50;
  let stopped = false;
  let draining = false;
  let dirty = false;

  const drain = async () => {
    if (stopped) return;
    if (draining) {
      dirty = true;
      return;
    }
    draining = true;
    try {
      do {
        dirty = false;
        const batch = await processOutboxBatch(
          deps.workerPool,
          deps.redisPub,
          deps.tracer,
          batchSize,
        );
        if (batch.length === batchSize) {
          dirty = true;
        }
      } while (dirty && !stopped);
    } catch (err) {
      deps.logger.error({ err }, "Outbox relay drain error");
    } finally {
      draining = false;
    }
  };

  const onMessage = (channel: string) => {
    if (channel === OUTBOX_WAKEUP_CHANNEL && !stopped) {
      void drain();
    }
  };

  deps.redisSub.on("message", onMessage);
  await deps.redisSub.subscribe(OUTBOX_WAKEUP_CHANNEL);

  // Bơm ngay lần đầu khi khởi động phòng có tin tồn đọng lúc worker down
  void drain();

  const pollTimer = setInterval(() => {
    if (!stopped) {
      void drain();
    }
  }, pollMs);

  return {
    triggerDrain: () => {
      if (!stopped) void drain();
    },
    stop: async () => {
      stopped = true;
      clearInterval(pollTimer);
      deps.redisSub.off("message", onMessage);
      await deps.redisSub.unsubscribe(OUTBOX_WAKEUP_CHANNEL).catch(() => undefined);
    },
  };
}
