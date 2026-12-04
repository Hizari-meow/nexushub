import pino, { type Logger } from "pino";
export type { Logger } from "pino";
import {
  context,
  propagation,
  trace,
  SpanStatusCode,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

const REDACTED_PATHS = [
  "password",
  "passwordHash",
  "token",
  "accessToken",
  "refreshToken",
  "ticket",
  "secret",
  "cookie",
  "authorization",
  "*.password",
  "*.passwordHash",
  "*.token",
  "*.accessToken",
  "*.refreshToken",
  "*.ticket",
  "*.secret",
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  "headers.cookie",
];

/**
 * Tạo Pino logger có che dữ liệu nhạy cảm (ADR-0009).
 * Không bao giờ ghi raw token, mật khẩu hoặc cookie ra stdout.
 */
export function createLogger(serviceName: string): Logger {
  return pino({
    level: process.env.LOG_LEVEL ?? "info",
    base: { service: serviceName },
    redact: {
      paths: REDACTED_PATHS,
      censor: "[REDACTED]",
    },
    mixin() {
      const span = trace.getActiveSpan();
      const spanCtx = span?.spanContext();
      return spanCtx ? { traceId: spanCtx.traceId, spanId: spanCtx.spanId } : {};
    },
  });
}

let initializedProvider: NodeTracerProvider | null = null;
let memoryExporter: InMemorySpanExporter | null = null;

/**
 * Khởi tạo OpenTelemetry TracerProvider cùng bộ lan truyền W3C TraceContext.
 * Cho phép bật InMemorySpanExporter trong test để xác minh nối trace API -> Outbox -> Worker.
 */
export function initTelemetry(
  serviceName: string,
  options?: { enableInMemoryExporter?: boolean },
): {
  tracer: Tracer;
  memoryExporter: InMemorySpanExporter | null;
  shutdown: () => Promise<void>;
} {
  if (!initializedProvider) {
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    const processors = [];

    if (options?.enableInMemoryExporter) {
      memoryExporter = new InMemorySpanExporter();
      processors.push(new SimpleSpanProcessor(memoryExporter));
    }

    if (process.env.OTEL_TRACES_ENABLED === "true") {
      const baseUrl = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://127.0.0.1:4318";
      const otlp = new OTLPTraceExporter({ url: `${baseUrl}/v1/traces` });
      processors.push(new BatchSpanProcessor(otlp));
    }

    initializedProvider = new NodeTracerProvider({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: serviceName,
      }),
      spanProcessors: processors,
    });
    initializedProvider.register();
  }

  return {
    tracer: trace.getTracer(serviceName),
    memoryExporter,
    shutdown: async () => {
      if (initializedProvider) {
        await initializedProvider.shutdown();
        initializedProvider = null;
        memoryExporter = null;
      }
    },
  };
}

/** Trích xuất W3C traceparent từ context hiện tại để lưu vào cột outbox_events.trace_id */
export function getActiveTraceParent(): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null;
}

/** Khôi phục ngữ cảnh trace từ outbox_events.trace_id và chạy span con trong Worker */
export async function runWithTraceParent<T>(
  tracer: Tracer,
  traceParent: string | null | undefined,
  spanName: string,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const parentCtx = traceParent
    ? propagation.extract(context.active(), { traceparent: traceParent })
    : context.active();

  return context.with(parentCtx, () =>
    tracer.startActiveSpan(spanName, async (span) => {
      try {
        const res = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return res;
      } catch (err) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        span.end();
      }
    }),
  );
}

export interface ServiceMetrics {
  registry: Registry;
  httpRequestsTotal: Counter<"method" | "route" | "status">;
  dbTxDurationMs: Histogram<"operation">;
  outboxPendingGauge: Gauge;
  wsActiveConnections: Gauge;
  docCompactionPendingUpdates: Gauge;
  docCompactionMaxDocUpdates: Gauge;
  docCompactionOldestAgeSec: Gauge;
  docCompactionLagWarningsTotal: Counter;
  searchOutboxPendingGauge: Gauge;
  searchOutboxOldestAgeSec: Gauge;
  searchOutboxDlqGauge: Gauge;
  searchOutboxIndexedTotal: Counter;
  searchOutboxLagWarningsTotal: Counter;
}

export function createServiceMetrics(serviceName: string): ServiceMetrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service: serviceName });
  collectDefaultMetrics({ register: registry });

  const httpRequestsTotal = new Counter({
    name: "nexushub_http_requests_total",
    help: "Total HTTP requests processed",
    labelNames: ["method", "route", "status"],
    registers: [registry],
  });

  const dbTxDurationMs = new Histogram({
    name: "nexushub_db_tx_duration_ms",
    help: "Database transaction duration in milliseconds",
    labelNames: ["operation"],
    buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000],
    registers: [registry],
  });

  const outboxPendingGauge = new Gauge({
    name: "nexushub_outbox_pending_count",
    help: "Number of pending events in outbox_events",
    registers: [registry],
  });

  const wsActiveConnections = new Gauge({
    name: "nexushub_ws_active_connections",
    help: "Active WebSocket connections on gateway",
    registers: [registry],
  });

  const docCompactionPendingUpdates = new Gauge({
    name: "nexushub_doc_compaction_pending_updates",
    help: "Total pending doc_yjs_updates rows awaiting compaction",
    registers: [registry],
  });

  const docCompactionMaxDocUpdates = new Gauge({
    name: "nexushub_doc_compaction_max_doc_updates",
    help: "Highest uncompacted update backlog on any single document",
    registers: [registry],
  });

  const docCompactionOldestAgeSec = new Gauge({
    name: "nexushub_doc_compaction_oldest_age_seconds",
    help: "Age in seconds of the oldest uncompacted doc_yjs_updates row",
    registers: [registry],
  });

  const docCompactionLagWarningsTotal = new Counter({
    name: "nexushub_doc_compaction_lag_warnings_total",
    help: "Total number of times doc compaction lag exceeded warning thresholds",
    registers: [registry],
  });

  const searchOutboxPendingGauge = new Gauge({
    name: "nexushub_search_outbox_pending_count",
    help: "Number of pending events in search_outbox_events awaiting Meilisearch indexing",
    registers: [registry],
  });

  const searchOutboxOldestAgeSec = new Gauge({
    name: "nexushub_search_outbox_oldest_age_seconds",
    help: "Age in seconds of the oldest pending row in search_outbox_events",
    registers: [registry],
  });

  const searchOutboxDlqGauge = new Gauge({
    name: "nexushub_search_outbox_dlq_count",
    help: "Number of dead-lettered events in search_outbox_events",
    registers: [registry],
  });

  const searchOutboxIndexedTotal = new Counter({
    name: "nexushub_search_outbox_indexed_total",
    help: "Total number of search_outbox_events processed by worker indexer",
    registers: [registry],
  });

  const searchOutboxLagWarningsTotal = new Counter({
    name: "nexushub_search_outbox_lag_warnings_total",
    help: "Total number of times search outbox backlog exceeded warning thresholds",
    registers: [registry],
  });

  return {
    registry,
    httpRequestsTotal,
    dbTxDurationMs,
    outboxPendingGauge,
    wsActiveConnections,
    docCompactionPendingUpdates,
    docCompactionMaxDocUpdates,
    docCompactionOldestAgeSec,
    docCompactionLagWarningsTotal,
    searchOutboxPendingGauge,
    searchOutboxOldestAgeSec,
    searchOutboxDlqGauge,
    searchOutboxIndexedTotal,
    searchOutboxLagWarningsTotal,
  };
}
