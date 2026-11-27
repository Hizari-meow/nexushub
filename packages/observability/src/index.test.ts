import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";
import { getActiveTraceParent, initTelemetry, runWithTraceParent } from "./index.js";

describe("@nexushub/observability", () => {
  it("propagates identical traceId across API -> outbox traceparent -> Worker span", async () => {
    const { tracer, memoryExporter, shutdown } = initTelemetry("obs-unit-test", {
      enableInMemoryExporter: true,
    });

    let apiTraceId = "";
    let storedTraceParent: string | null = null;
    let workerTraceId = "";

    await tracer.startActiveSpan("api.create_message", async (apiSpan) => {
      apiTraceId = apiSpan.spanContext().traceId;
      storedTraceParent = getActiveTraceParent();
      apiSpan.end();
    });

    expect(storedTraceParent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

    await runWithTraceParent(
      tracer,
      storedTraceParent,
      "worker.process_outbox",
      async (workerSpan) => {
        workerTraceId = workerSpan.spanContext().traceId;
      },
    );

    expect(workerTraceId).toBe(apiTraceId);
    const spans = memoryExporter?.getFinishedSpans() ?? [];
    expect(spans.length).toBeGreaterThanOrEqual(2);
    await shutdown();
  });

  it("redacts sensitive fields in pino logs", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const logger = pino(
      {
        redact: {
          paths: ["password", "token", "req.headers.authorization"],
          censor: "[REDACTED]",
        },
      },
      stream,
    );
    logger.info({
      password: "my-secret-password",
      token: "jwt-123",
      req: { headers: { authorization: "Bearer xyz" } },
      safeField: "visible",
    });

    const line = chunks.join("");
    expect(line).not.toContain("my-secret-password");
    expect(line).not.toContain("jwt-123");
    expect(line).not.toContain("Bearer xyz");
    expect(line).toContain("[REDACTED]");
    expect(line).toContain("visible");
  });
});
