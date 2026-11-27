import { Inject, Injectable } from "@nestjs/common";
import { outboxEvents, type TenantDb } from "@nexushub/db";
import { getActiveTraceParent } from "@nexushub/observability";
import type { Tracer } from "@opentelemetry/api";

export const API_TRACER = Symbol("API_TRACER");

export interface EnqueueOutboxInput {
  workspaceId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

@Injectable()
export class OutboxService {
  constructor(@Inject(API_TRACER) private readonly tracer: Tracer) {}

  /**
   * Ghi sự kiện vào bảng `outbox_events` trong cùng transaction nghiệp vụ,
   * đồng thời lưu W3C `traceparent` vào cột `trace_id` để Worker nối tiếp trace (ADR-0009).
   */
  async enqueue(
    db: TenantDb,
    input: EnqueueOutboxInput,
  ): Promise<{ id: number; traceId: string | null }> {
    const existingTraceParent = getActiveTraceParent();
    if (existingTraceParent) {
      const [inserted] = await db
        .insert(outboxEvents)
        .values({
          workspaceId: input.workspaceId,
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          eventType: input.eventType,
          payload: input.payload,
          traceId: existingTraceParent,
        })
        .returning({ id: outboxEvents.id });
      return { id: inserted?.id ?? 0, traceId: existingTraceParent };
    }

    return this.tracer.startActiveSpan(`outbox.enqueue.${input.eventType}`, async (span) => {
      try {
        const traceParent = getActiveTraceParent();
        const [inserted] = await db
          .insert(outboxEvents)
          .values({
            workspaceId: input.workspaceId,
            aggregateType: input.aggregateType,
            aggregateId: input.aggregateId,
            eventType: input.eventType,
            payload: input.payload,
            traceId: traceParent,
          })
          .returning({ id: outboxEvents.id });
        return { id: inserted?.id ?? 0, traceId: traceParent };
      } finally {
        span.end();
      }
    });
  }
}
