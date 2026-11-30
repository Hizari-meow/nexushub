import { Inject, Injectable } from "@nestjs/common";
import { createLogger } from "@nexushub/observability";
import type { Redis } from "ioredis";
import { API_REDIS } from "../health/health.constants.js";

const IP_WINDOW_SECONDS = 15 * 60;
const IP_WINDOW_LIMIT = 20;
const IP_WINDOW_LIMIT_DEGRADED = 10;
const PAIR_WINDOW_SECONDS = 15 * 60;
const MAX_FALLBACK_KEYS = 10_000;
const DEGRADED_LOG_INTERVAL_MS = 10_000;

interface FallbackEntry {
  count: number;
  expiresAtMs: number;
}

@Injectable()
export class RateLimitService {
  private readonly logger = createLogger("nexushub-rate-limit");
  private readonly fallbackStore = new Map<string, FallbackEntry>();
  private lastDegradedWarnAtMs = 0;

  constructor(@Inject(API_REDIS) private readonly redis: Redis) {}

  static computePairCooldownSeconds(failures: number): number {
    if (failures < 5) return 0;
    const step = failures - 5;
    return Math.min(900, 30 * 4 ** step);
  }

  private logRedisDegraded(operation: string, err: unknown): void {
    const now = Date.now();
    if (now - this.lastDegradedWarnAtMs < DEGRADED_LOG_INTERVAL_MS) return;
    this.lastDegradedWarnAtMs = now;
    this.logger.warn(
      {
        rateLimitDegraded: true,
        operation,
        err: err instanceof Error ? err.message : String(err),
      },
      "Redis rate limiter unavailable; falling back to stricter bounded in-memory limits",
    );
  }

  private getFallbackEntry(key: string): FallbackEntry | null {
    const existing = this.fallbackStore.get(key);
    if (!existing) return null;
    if (existing.expiresAtMs <= Date.now()) {
      this.fallbackStore.delete(key);
      return null;
    }
    return existing;
  }

  private incrFallbackKey(key: string, windowSec: number): FallbackEntry {
    const now = Date.now();
    const existing = this.getFallbackEntry(key);
    if (existing) {
      existing.count += 1;
      return existing;
    }
    if (this.fallbackStore.size >= MAX_FALLBACK_KEYS) {
      // Thu dọn các mục hết hạn trước, sau đó đẩy mục cũ nhất để chặn tràn heap
      for (const [k, v] of this.fallbackStore) {
        if (v.expiresAtMs <= now) {
          this.fallbackStore.delete(k);
        }
        if (this.fallbackStore.size < MAX_FALLBACK_KEYS) break;
      }
      if (this.fallbackStore.size >= MAX_FALLBACK_KEYS) {
        const oldestKey = this.fallbackStore.keys().next().value;
        if (oldestKey !== undefined) this.fallbackStore.delete(oldestKey);
      }
    }
    const created: FallbackEntry = {
      count: 1,
      expiresAtMs: now + Math.max(1, windowSec) * 1000,
    };
    this.fallbackStore.set(key, created);
    return created;
  }

  private setFallbackBlock(key: string, ttlSeconds: number): void {
    const now = Date.now();
    if (this.fallbackStore.size >= MAX_FALLBACK_KEYS) {
      const oldestKey = this.fallbackStore.keys().next().value;
      if (oldestKey !== undefined) this.fallbackStore.delete(oldestKey);
    }
    this.fallbackStore.set(key, {
      count: 1,
      expiresAtMs: now + Math.max(1, ttlSeconds) * 1000,
    });
  }

  async checkLoginAllowed(
    ip: string,
    emailHash: string,
  ): Promise<{
    allowed: boolean;
    retryAfterSeconds: number;
    reason?: "ip" | "pair";
    degraded?: boolean;
  }> {
    const ipKey = `rl:login:ip:${ip}`;
    const pairBlockKey = `rl:login:pair_block:${emailHash}:${ip}`;

    try {
      const [ipRaw, blockTtl] = await Promise.all([
        this.redis.get(ipKey),
        this.redis.ttl(pairBlockKey),
      ]);

      if (blockTtl > 0) {
        return { allowed: false, retryAfterSeconds: blockTtl, reason: "pair", degraded: false };
      }

      const ipAttempts = Number(ipRaw ?? 0);
      if (ipAttempts >= IP_WINDOW_LIMIT) {
        const ipTtl = Math.max(1, await this.redis.ttl(ipKey));
        return { allowed: false, retryAfterSeconds: ipTtl, reason: "ip", degraded: false };
      }

      return { allowed: true, retryAfterSeconds: 0, degraded: false };
    } catch (err) {
      this.logRedisDegraded("checkLoginAllowed", err);
      const now = Date.now();
      const blockEntry = this.getFallbackEntry(pairBlockKey);
      if (blockEntry) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((blockEntry.expiresAtMs - now) / 1000)),
          reason: "pair",
          degraded: true,
        };
      }
      const ipEntry = this.getFallbackEntry(ipKey);
      if (ipEntry && ipEntry.count >= IP_WINDOW_LIMIT_DEGRADED) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((ipEntry.expiresAtMs - now) / 1000)),
          reason: "ip",
          degraded: true,
        };
      }
      return { allowed: true, retryAfterSeconds: 0, degraded: true };
    }
  }

  async recordIpAttempt(ip: string): Promise<void> {
    const ipKey = `rl:login:ip:${ip}`;
    try {
      const count = await this.redis.incr(ipKey);
      if (count === 1) {
        await this.redis.expire(ipKey, IP_WINDOW_SECONDS);
      }
    } catch (err) {
      this.logRedisDegraded("recordIpAttempt", err);
      this.incrFallbackKey(ipKey, IP_WINDOW_SECONDS);
    }
  }

  async recordPairFailure(
    ip: string,
    emailHash: string,
  ): Promise<{ pairFailures: number; cooldownSeconds: number }> {
    const pairKey = `rl:login:pair:${emailHash}:${ip}`;
    const pairBlockKey = `rl:login:pair_block:${emailHash}:${ip}`;

    try {
      const pairFailures = await this.redis.incr(pairKey);
      if (pairFailures === 1) {
        await this.redis.expire(pairKey, PAIR_WINDOW_SECONDS);
      }

      const cooldownSeconds = RateLimitService.computePairCooldownSeconds(pairFailures);
      if (cooldownSeconds > 0) {
        await this.redis.set(pairBlockKey, "1", "EX", cooldownSeconds);
      }
      return { pairFailures, cooldownSeconds };
    } catch (err) {
      this.logRedisDegraded("recordPairFailure", err);
      const entry = this.incrFallbackKey(pairKey, PAIR_WINDOW_SECONDS);
      const cooldownSeconds = RateLimitService.computePairCooldownSeconds(entry.count);
      if (cooldownSeconds > 0) {
        this.setFallbackBlock(pairBlockKey, cooldownSeconds);
      }
      return { pairFailures: entry.count, cooldownSeconds };
    }
  }

  async resetPairFailures(ip: string, emailHash: string): Promise<void> {
    const pairKey = `rl:login:pair:${emailHash}:${ip}`;
    const pairBlockKey = `rl:login:pair_block:${emailHash}:${ip}`;
    this.fallbackStore.delete(pairKey);
    this.fallbackStore.delete(pairBlockKey);

    try {
      await this.redis.del(pairKey, pairBlockKey);
    } catch (err) {
      this.logRedisDegraded("resetPairFailures", err);
    }
  }

  async consumeFixedWindow(input: {
    key: string;
    max: number;
    windowSec: number;
    degradedMax?: number;
  }): Promise<{
    allowed: boolean;
    currentCount: number;
    limit: number;
    retryAfterSeconds: number;
    degraded: boolean;
  }> {
    try {
      const currentCount = await this.redis.incr(input.key);
      if (currentCount === 1) {
        await this.redis.expire(input.key, input.windowSec);
      }
      if (currentCount > input.max) {
        const ttl = Math.max(1, await this.redis.ttl(input.key).catch(() => input.windowSec));
        return {
          allowed: false,
          currentCount,
          limit: input.max,
          retryAfterSeconds: ttl,
          degraded: false,
        };
      }
      return {
        allowed: true,
        currentCount,
        limit: input.max,
        retryAfterSeconds: 0,
        degraded: false,
      };
    } catch (err) {
      this.logRedisDegraded("consumeFixedWindow", err);
      const fallbackLimit =
        input.degradedMax ??
        Math.max(1, Math.min(input.max, Math.max(3, Math.floor(input.max / 2))));
      const entry = this.incrFallbackKey(input.key, input.windowSec);
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.expiresAtMs - Date.now()) / 1000));
      return {
        allowed: entry.count <= fallbackLimit,
        currentCount: entry.count,
        limit: fallbackLimit,
        retryAfterSeconds: entry.count <= fallbackLimit ? 0 : retryAfterSeconds,
        degraded: true,
      };
    }
  }
}
