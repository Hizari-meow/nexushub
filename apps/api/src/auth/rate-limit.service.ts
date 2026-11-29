import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { API_REDIS } from "../health/health.constants.js";

const WINDOW_SECONDS = 15 * 60;
const MAX_IP_ATTEMPTS = 25;
const PAIR_BACKOFF_THRESHOLD = 5;
const MAX_PAIR_COOLDOWN_SECONDS = 15 * 60;

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: "IP_RATE_LIMIT" | "ACCOUNT_IP_COOLDOWN";
}

/**
 * Bộ giới hạn tốc độ & khoá tăng dần theo cặp `(emailHash, ip)` (không khoá cứng toàn tài khoản):
 * - Giới hạn tổng theo IP (`25` lần / 15 phút) chống password-spraying.
 * - Với cùng cặp `(emailHash, ip)`: từ lần sai thứ 5 áp dụng cooldown tăng dần (`30s -> 120s -> 300s -> 900s`).
 * - Vì tách theo IP, kẻ tấn công không thể dùng IP lạ để khoá DoS tài khoản của người dùng hợp lệ.
 */
@Injectable()
export class RateLimitService {
  constructor(@Inject(API_REDIS) private readonly redis: Redis) {}

  static computePairCooldownSeconds(pairFailures: number): number {
    if (pairFailures < PAIR_BACKOFF_THRESHOLD) return 0;
    const exponent = pairFailures - PAIR_BACKOFF_THRESHOLD;
    return Math.min(MAX_PAIR_COOLDOWN_SECONDS, 30 * Math.pow(4, exponent));
  }

  async checkLoginAllowed(ip: string, emailHash: string): Promise<RateLimitCheckResult> {
    const ipKey = `rl:login:ip:${ip}`;
    const pairBlockKey = `rl:login:pair_block:${emailHash}:${ip}`;

    const [ipCountRaw, ipTtl, blockTtl] = await Promise.all([
      this.redis.get(ipKey),
      this.redis.ttl(ipKey),
      this.redis.ttl(pairBlockKey),
    ]);

    const ipCount = Number(ipCountRaw ?? 0);
    if (ipCount >= MAX_IP_ATTEMPTS) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, ipTtl),
        reason: "IP_RATE_LIMIT",
      };
    }

    if (blockTtl > 0) {
      return {
        allowed: false,
        retryAfterSeconds: blockTtl,
        reason: "ACCOUNT_IP_COOLDOWN",
      };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  async recordIpAttempt(ip: string): Promise<number> {
    const ipKey = `rl:login:ip:${ip}`;
    const count = await this.redis.incr(ipKey);
    if (count === 1) {
      await this.redis.expire(ipKey, WINDOW_SECONDS);
    }
    return count;
  }

  async recordPairFailure(
    ip: string,
    emailHash: string,
  ): Promise<{ pairFailures: number; cooldownSeconds: number }> {
    const pairKey = `rl:login:pair:${emailHash}:${ip}`;
    const pairBlockKey = `rl:login:pair_block:${emailHash}:${ip}`;
    const pairFailures = await this.redis.incr(pairKey);
    if (pairFailures === 1) {
      await this.redis.expire(pairKey, WINDOW_SECONDS);
    }

    const cooldownSeconds = RateLimitService.computePairCooldownSeconds(pairFailures);
    if (cooldownSeconds > 0) {
      await this.redis.set(pairBlockKey, "1", "EX", cooldownSeconds);
    }
    return { pairFailures, cooldownSeconds };
  }

  async resetPairFailures(ip: string, emailHash: string): Promise<void> {
    await this.redis.del(
      `rl:login:pair:${emailHash}:${ip}`,
      `rl:login:pair_block:${emailHash}:${ip}`,
    );
  }
}
