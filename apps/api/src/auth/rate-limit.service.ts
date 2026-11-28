import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { API_REDIS } from "../health/health.constants.js";

const WINDOW_SECONDS = 15 * 60;
const MAX_IP_ATTEMPTS = 25;
const MAX_ACCOUNT_IP_FAILURES = 5;

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: "IP_RATE_LIMIT" | "ACCOUNT_IP_LOCK";
}

/**
 * Bộ giới hạn tốc độ & khoá tạm có kiểm soát cho đăng nhập:
 * - Tách giới hạn theo IP (`25` lần / 15 phút) và theo cặp `(emailHash, ip)` (`5` lần sai / 15 phút).
 * - Khi bị chặn từ một IP tấn công, người dùng hợp lệ đăng nhập từ IP khác vẫn không bị khoá DoS,
 *   trừ khi nhiều IP tấn công cùng lúc vượt ngưỡng bảo vệ ở DB (`locked_until`).
 */
@Injectable()
export class RateLimitService {
  constructor(@Inject(API_REDIS) private readonly redis: Redis) {}

  async checkLoginAllowed(ip: string, emailHash: string): Promise<RateLimitCheckResult> {
    const ipKey = `rl:login:ip:${ip}`;
    const pairKey = `rl:login:pair:${emailHash}:${ip}`;

    const [ipCountRaw, pairCountRaw, ipTtl, pairTtl] = await Promise.all([
      this.redis.get(ipKey),
      this.redis.get(pairKey),
      this.redis.ttl(ipKey),
      this.redis.ttl(pairKey),
    ]);

    const ipCount = Number(ipCountRaw ?? 0);
    if (ipCount >= MAX_IP_ATTEMPTS) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, ipTtl),
        reason: "IP_RATE_LIMIT",
      };
    }

    const pairCount = Number(pairCountRaw ?? 0);
    if (pairCount >= MAX_ACCOUNT_IP_FAILURES) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, pairTtl),
        reason: "ACCOUNT_IP_LOCK",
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

  async recordPairFailure(ip: string, emailHash: string): Promise<number> {
    const pairKey = `rl:login:pair:${emailHash}:${ip}`;
    const count = await this.redis.incr(pairKey);
    if (count === 1) {
      await this.redis.expire(pairKey, WINDOW_SECONDS);
    }
    return count;
  }

  async resetPairFailures(ip: string, emailHash: string): Promise<void> {
    await this.redis.del(`rl:login:pair:${emailHash}:${ip}`);
  }
}
