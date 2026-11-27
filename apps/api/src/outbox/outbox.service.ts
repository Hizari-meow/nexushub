import { Inject, Injectable } from "@nestjs/common";
import { outboxEvents, type TenantDb } from "@nexushub/db";
import { getActiveTraceParent } from "@nexushub/observability";
import type { Tracer } from "@opentelemetry/api";

export const API_TRACER = Symbol("API_TRACER");

const FORBIDDEN_PAYLOAD_KEYS = new Set([
  "content",
  "body",
  "text",
  "html",
  "markdown",
  "password",
  "passwordHash",
  "token",
  "accessToken",
  "refreshToken",
  "secret",
]);

function assertThinOutboxPayload(payload: Record<string, unknown>): void {
  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key)) {
      throw new Error(
        `Outbox payload must contain only IDs and event metadata (forbidden key: ${key})`,
      );
    }
  }
}

export interface EnqueueOutboxInput {
  workspaceId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  /** Chỉ chứa ID (channelId, messageId, seq, ...) và metadata loại sự kiện — KHÔNG chứa nội dung tin nhắn. */
  payload: Record<string, unknown>;
}

@Injectable()
export class OutboxService {
  constructor(@Inject(API_TRACER) private readonly tracer: Tracer) {}

  /**
   * Ghi sự kiện vào bảng `outbox_events` trong cùng transaction nghiệp vụ,
   * đồng thời lưu W3C `traceparent` vào cột `trace_id` để Worker nối tiếp trace (ADR-0009).
   * Bắt buộc payload chỉ mang ID và metadata sự kiện, không mang nội dung tin nhắn.
   */
  async enqueue(
    db: TenantDb,
    input: EnqueueOutboxInput,
  ): Promise<{ id: number; traceId: string | null }> {
    assertThinOutboxPayload(input.payload);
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
