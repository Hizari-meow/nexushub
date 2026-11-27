import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { outboxEvents, withTenantTx } from "@nexushub/db";
import { getActiveTraceParent, initTelemetry } from "@nexushub/observability";
import { processOutboxBatch } from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

describe("OpenTelemetry Trace Propagation: API -> Outbox -> Worker", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let redisPub: Redis;

  beforeAll(async () => {
    pgEnv = await startPostgresTestEnv();
    redisEnv = await startRedisTestContainer();
    redisPub = new Redis({ host: redisEnv.host, port: redisEnv.port });
  });

  afterAll(async () => {
    await redisPub?.quit();
    await redisEnv?.stop();
    await pgEnv?.stop();
  });

  it("shares the exact same traceId from API span through outbox_events.trace_id into Worker span", async () => {
    const telemetry = initTelemetry("nexushub-trace-integration", {
      enableInMemoryExporter: true,
    });
    const wsId = randomUUID();
    await pgEnv.ownerPool.query(
      `INSERT INTO workspaces (id, slug, name) VALUES ($1, 'ws-trace', 'Workspace Trace')`,
      [wsId],
    );

    let apiTraceId = "";
    await telemetry.tracer.startActiveSpan("api.http.post_message", async (span) => {
      apiTraceId = span.spanContext().traceId;
      const traceParent = getActiveTraceParent();
      await withTenantTx(pgEnv.appPool, wsId, async ({ db }) => {
        await db.insert(outboxEvents).values({
          workspaceId: wsId,
          aggregateType: "message",
          aggregateId: randomUUID(),
          eventType: "chat.message",
          payload: { channelId: randomUUID(), seq: 1 },
          traceId: traceParent,
        });
      });
      span.end();
    });

    const processed = await processOutboxBatch(pgEnv.workerPool, redisPub, telemetry.tracer, 10);
    expect(processed).toHaveLength(1);
    expect(processed[0]?.traceId).toBe(apiTraceId);

    const spans = telemetry.memoryExporter?.getFinishedSpans() ?? [];
    const workerSpan = spans.find((s) => s.name === "worker.outbox.chat.message");
    expect(workerSpan).toBeDefined();
    expect(workerSpan?.spanContext().traceId).toBe(apiTraceId);

    await telemetry.shutdown();
  });
});
