import { Module } from "@nestjs/common";
import { Redis } from "ioredis";
import { createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { DatabaseService, DB_APP_POOL, createAppPoolFromEnv } from "./database/database.service.js";
import { API_METRICS, API_REDIS, HealthController } from "./health/health.controller.js";
import { API_TRACER, OutboxService } from "./outbox/outbox.service.js";

@Module({
  controllers: [HealthController],
  providers: [
    {
      provide: DB_APP_POOL,
      useFactory: () => createAppPoolFromEnv(),
    },
    {
      provide: API_REDIS,
      useFactory: () => {
        const host = process.env.REDIS_HOST ?? "127.0.0.1";
        const port = Number(process.env.REDIS_PORT ?? 6382);
        return new Redis({ host, port, lazyConnect: true });
      },
    },
    {
      provide: API_METRICS,
      useFactory: () => createServiceMetrics("nexushub-api"),
    },
    {
      provide: API_TRACER,
      useFactory: () => initTelemetry("nexushub-api").tracer,
    },
    DatabaseService,
    OutboxService,
  ],
  exports: [DatabaseService, OutboxService],
})
export class AppModule {}
