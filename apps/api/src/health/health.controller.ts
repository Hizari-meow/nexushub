import { Controller, Get, Header, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import type { Redis } from "ioredis";
import type { ServiceMetrics } from "@nexushub/observability";
import { DatabaseService } from "../database/database.service.js";
import { API_METRICS, API_REDIS } from "./health.constants.js";

export { API_METRICS, API_REDIS };

@Controller()
export class HealthController {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(API_REDIS) private readonly redis: Redis,
    @Inject(API_METRICS) private readonly metrics: ServiceMetrics,
  ) {}

  @Get("healthz")
  healthz(): { status: string; service: string } {
    return { status: "ok", service: "nexushub-api" };
  }

  @Get("readyz")
  async readyz(@Res() res: Response): Promise<void> {
    try {
      const [pgOk, redisPong] = await Promise.all([this.db.ping(), this.redis.ping()]);
      if (pgOk && redisPong === "PONG") {
        res.status(200).json({ status: "ready", postgres: "ok", redis: "ok" });
        return;
      }
      res.status(503).json({ status: "degraded" });
    } catch (err) {
      res.status(503).json({
        status: "not_ready",
        error: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  @Get("metrics")
  @Header("Content-Type", "text/plain; version=0.0.4")
  async getMetrics(): Promise<string> {
    return this.metrics.registry.metrics();
  }
}
