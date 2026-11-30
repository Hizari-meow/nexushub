import "reflect-metadata";
import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Response } from "express";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { CsrfGuard, ROLES_KEY, RolesGuard } from "./auth.guards.js";
import { getCookieNames, isCookieSecure, setAuthCookies } from "./cookie.utils.js";
import type { OidcAuthAdapter } from "./oidc-auth.adapter.js";
import { PasswordService } from "./password.service.js";
import { RateLimitService } from "./rate-limit.service.js";
import { TokenService } from "./token.service.js";

function mockHttpContext(req: Record<string, unknown>, metadataRoles?: string[]): ExecutionContext {
  const handler = function testHandler() {};
  if (metadataRoles) {
    Reflect.defineMetadata(ROLES_KEY, metadataRoles, handler);
  }
  class TestController {}
  return {
    getHandler: () => handler,
    getClass: () => TestController,
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe("PasswordService (Argon2id + constant-time helpers)", () => {
  const passwordService = new PasswordService();

  it("hashes with argon2id and verifies passwords accurately including dummy check", async () => {
    const hash = await passwordService.hashPassword("correct horse battery staple");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await passwordService.verifyPassword(hash, "correct horse battery staple")).toBe(true);
    expect(await passwordService.verifyPassword(hash, "wrong passphrase")).toBe(false);
    // Khi không có storedHash (email không tồn tại), vẫn chạy verify giả và trả false
    expect(await passwordService.verifyPassword(null, "anything123456")).toBe(false);
  });

  it("computes deterministic sha256 hex and constant-time equality", () => {
    const h1 = passwordService.sha256Hex("secret-token");
    const h2 = passwordService.sha256Hex("secret-token");
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(passwordService.constantTimeEqual("abc123", "abc123")).toBe(true);
    expect(passwordService.constantTimeEqual("abc123", "abc124")).toBe(false);
    expect(passwordService.constantTimeEqual("short", "longer-string")).toBe(false);
  });
});

describe("TokenService (15m JWT minimal claims + opaque tokens)", () => {
  const tokenService = new TokenService();

  it("issues 15m JWT with minimal claims and excludes PII", async () => {
    const { token, expiresInSeconds } = await tokenService.signAccessToken({
      userId: "01936c8e-7b1a-7000-8000-000000000010",
      sessionId: "01936c8e-7b1a-7000-8000-000000000020",
      scope: "workspace",
      workspaceId: "01936c8e-7b1a-7000-8000-000000000030",
      role: "MEMBER",
    });

    expect(expiresInSeconds).toBe(900);
    const decodedPayload = JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(decodedPayload.email).toBeUndefined();
    expect(decodedPayload.displayName).toBeUndefined();
    expect(decodedPayload.password).toBeUndefined();

    const verified = await tokenService.verifyAccessToken(token);
    expect(verified).toMatchObject({
      sub: "01936c8e-7b1a-7000-8000-000000000010",
      sid: "01936c8e-7b1a-7000-8000-000000000020",
      scope: "workspace",
      workspaceId: "01936c8e-7b1a-7000-8000-000000000030",
      role: "MEMBER",
    });
  });

  it("rejects tampered, expired, alg=none, wrong-iss, and wrong-aud JWT tokens", async () => {
    const { token } = await tokenService.signAccessToken({
      userId: "user-1",
      sessionId: "sess-1",
      scope: "preauth",
    });
    const parts = token.split(".");
    const tampered = `${parts[0]}.${parts[1]}.invalid_signature`;
    expect(await tokenService.verifyAccessToken(tampered)).toBeNull();

    // Token alg: none (không chữ ký) phải bị từ chối nhờ ghim HS256
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    );
    const fakePayload = Buffer.from(
      JSON.stringify({
        sub: "user-1",
        sid: "sess-1",
        scope: "preauth",
        iss: "nexushub-api",
        aud: "nexushub-api",
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    ).toString("base64url");
    expect(await tokenService.verifyAccessToken(`${algNoneHeader}.${fakePayload}.`)).toBeNull();

    const secret = new TextEncoder().encode("nexushub_dev_jwt_secret_minimum_32_bytes_key");
    // Token hết hạn
    const expiredToken = await new SignJWT({ scope: "preauth", sid: "sess-1" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("user-1")
      .setIssuer("nexushub-api")
      .setAudience("nexushub-api")
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(secret);
    expect(await tokenService.verifyAccessToken(expiredToken)).toBeNull();

    // Sai issuer (iss)
    const wrongIss = await new SignJWT({ scope: "preauth", sid: "sess-1" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("user-1")
      .setIssuer("rogue-issuer")
      .setAudience("nexushub-api")
      .setExpirationTime("15m")
      .sign(secret);
    expect(await tokenService.verifyAccessToken(wrongIss)).toBeNull();

    // Sai audience (aud)
    const wrongAud = await new SignJWT({ scope: "preauth", sid: "sess-1" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("user-1")
      .setIssuer("nexushub-api")
      .setAudience("wrong-audience")
      .setExpirationTime("15m")
      .sign(secret);
    expect(await tokenService.verifyAccessToken(wrongAud)).toBeNull();

    await expect(
      tokenService.signAccessToken({
        userId: "user-1",
        sessionId: "sess-1",
        scope: "workspace",
      }),
    ).rejects.toThrow();

    const opaque = tokenService.generateOpaqueToken(32);
    expect(opaque.length).toBeGreaterThanOrEqual(43);
  });
});

describe("CsrfGuard and RolesGuard", () => {
  const guard = new CsrfGuard(new PasswordService());
  const rolesGuard = new RolesGuard(new Reflector());

  it("rejects cross-origin Origin/Referer and missing or mismatched X-CSRF-Token", () => {
    expect(() =>
      guard.canActivate(
        mockHttpContext({
          headers: {
            origin: "https://evil.example.com",
            "x-csrf-token": "tok-1",
          },
          cookies: { nexushub_csrf: "tok-1" },
        }),
      ),
    ).toThrow();

    expect(() =>
      guard.canActivate(
        mockHttpContext({
          headers: {
            referer: "https://evil.example.com/phish",
            "x-csrf-token": "tok-1",
          },
          cookies: { nexushub_csrf: "tok-1" },
        }),
      ),
    ).toThrow();

    // Thiếu header X-CSRF-Token hoặc thiếu cookie CSRF
    expect(() =>
      guard.canActivate(
        mockHttpContext({
          headers: { origin: "http://localhost:3005" },
          cookies: { nexushub_csrf: "tok-1" },
        }),
      ),
    ).toThrow();
    expect(() =>
      guard.canActivate(
        mockHttpContext({
          headers: { origin: "http://localhost:3005", "x-csrf-token": "tok-1" },
          cookies: {},
        }),
      ),
    ).toThrow();

    expect(() =>
      guard.canActivate(
        mockHttpContext({
          headers: {
            origin: "http://localhost:3005",
            "x-csrf-token": "wrong",
          },
          cookies: { nexushub_csrf: "expected" },
        }),
      ),
    ).toThrow();

    expect(
      guard.canActivate(
        mockHttpContext({
          headers: {
            origin: "http://localhost:3005",
            "x-csrf-token": "matching-csrf-secret",
          },
          cookies: { nexushub_csrf: "matching-csrf-secret" },
        }),
      ),
    ).toBe(true);
  });

  it("enforces allowed workspace roles including GUEST restriction", () => {
    expect(() =>
      rolesGuard.canActivate(
        mockHttpContext({ auth: { role: "GUEST" } }, ["OWNER", "ADMIN", "MEMBER"]),
      ),
    ).toThrow();

    expect(
      rolesGuard.canActivate(
        mockHttpContext({ auth: { role: "ADMIN" } }, ["OWNER", "ADMIN", "MEMBER"]),
      ),
    ).toBe(true);
  });

  it("preserves OidcAuthAdapter contract for future GD6 SSO integration", async () => {
    const adapter: OidcAuthAdapter = {
      async buildAuthorizationUrl(req) {
        return `https://idp.example.com/auth?state=${req.state}&nonce=${req.nonce}`;
      },
      async exchangeCodeAndVerify(input) {
        return {
          provider: "oidc",
          providerSubject: input.code,
          email: "sso@example.com",
          emailVerified: true,
          displayName: "SSO User",
        };
      },
    };
    const url = await adapter.buildAuthorizationUrl({
      state: "st",
      nonce: "nn",
      codeChallenge: "cc",
      codeChallengeMethod: "S256",
      redirectUri: "http://localhost:3005/cb",
    });
    expect(url).toContain("state=st");
  });

  it("computes progressive per-(email,ip) cooldown without hard account lock", () => {
    expect(RateLimitService.computePairCooldownSeconds(4)).toBe(0);
    expect(RateLimitService.computePairCooldownSeconds(5)).toBe(30);
    expect(RateLimitService.computePairCooldownSeconds(6)).toBe(120);
    expect(RateLimitService.computePairCooldownSeconds(7)).toBe(480);
    expect(RateLimitService.computePairCooldownSeconds(8)).toBe(900);
    expect(RateLimitService.computePairCooldownSeconds(20)).toBe(900);
  });

  it("falls back to stricter bounded in-memory rate limits when Redis throws", async () => {
    const brokenRedis = {
      get: async () => {
        throw new Error("ECONNREFUSED");
      },
      ttl: async () => {
        throw new Error("ECONNREFUSED");
      },
      incr: async () => {
        throw new Error("ECONNREFUSED");
      },
      expire: async () => {
        throw new Error("ECONNREFUSED");
      },
      set: async () => {
        throw new Error("ECONNREFUSED");
      },
      del: async () => {
        throw new Error("ECONNREFUSED");
      },
    } as unknown as ConstructorParameters<typeof RateLimitService>[0];

    const rl = new RateLimitService(brokenRedis);
    for (let i = 0; i < 4; i++) {
      expect((await rl.checkLoginAllowed("10.0.0.1", "hash-a")).allowed).toBe(true);
      await rl.recordIpAttempt("10.0.0.1");
      const pair = await rl.recordPairFailure("10.0.0.1", "hash-a");
      expect(pair.cooldownSeconds).toBe(0);
    }

    // Lần sai thứ 5 trên cùng cặp (emailHash, ip) phải kích hoạt cooldown 30s ngay cả khi Redis lỗi
    const fifth = await rl.recordPairFailure("10.0.0.1", "hash-a");
    expect(fifth.cooldownSeconds).toBe(30);
    const blockedPair = await rl.checkLoginAllowed("10.0.0.1", "hash-a");
    expect(blockedPair.allowed).toBe(false);
    expect(blockedPair.reason).toBe("pair");
    expect(blockedPair.degraded).toBe(true);

    // Ngưỡng IP dự phòng bị siết chặt còn 10 (thay vì 20)
    for (let i = 4; i < 10; i++) {
      await rl.recordIpAttempt("10.0.0.1");
    }
    const blockedIp = await rl.checkLoginAllowed("10.0.0.1", "other-hash");
    expect(blockedIp.allowed).toBe(false);
    expect(blockedIp.reason).toBe("ip");
    expect(blockedIp.degraded).toBe(true);

    // consumeFixedWindow dùng degradedMax (5 thay vì 10)
    for (let i = 1; i <= 5; i++) {
      const res = await rl.consumeFixedWindow({
        key: "ratelimit:chat:test",
        max: 10,
        windowSec: 5,
        degradedMax: 5,
      });
      expect(res.allowed).toBe(true);
      expect(res.degraded).toBe(true);
      expect(res.limit).toBe(5);
    }
    const throttled = await rl.consumeFixedWindow({
      key: "ratelimit:chat:test",
      max: 10,
      windowSec: 5,
      degradedMax: 5,
    });
    expect(throttled.allowed).toBe(false);
    expect(throttled.degraded).toBe(true);
  });

  it("uses __Host- cookie prefix with Path=/ and Secure=true in HTTPS production mode", () => {
    const prevSecure = process.env.COOKIE_SECURE;
    try {
      process.env.COOKIE_SECURE = "false";
      expect(isCookieSecure()).toBe(false);
      expect(getCookieNames()).toEqual({
        refreshName: "nexushub_refresh",
        refreshPath: "/api/v1/auth",
        csrfName: "nexushub_csrf",
      });

      process.env.COOKIE_SECURE = "true";
      expect(isCookieSecure()).toBe(true);
      expect(getCookieNames()).toEqual({
        refreshName: "__Host-nexushub_refresh",
        refreshPath: "/",
        csrfName: "__Host-nexushub_csrf",
      });

      const recorded: Array<{ name: string; options: Record<string, unknown> }> = [];
      const mockRes = {
        cookie(name: string, _val: string, options: Record<string, unknown>) {
          recorded.push({ name, options });
        },
      } as unknown as Response;

      setAuthCookies(mockRes, {
        refreshToken: "rt-123",
        csrfToken: "csrf-123",
        maxAgeSeconds: 3600,
      });

      expect(recorded).toEqual([
        {
          name: "__Host-nexushub_refresh",
          options: {
            httpOnly: true,
            secure: true,
            sameSite: "lax",
            path: "/",
            maxAge: 3_600_000,
          },
        },
        {
          name: "__Host-nexushub_csrf",
          options: {
            httpOnly: false,
            secure: true,
            sameSite: "lax",
            path: "/",
            maxAge: 3_600_000,
          },
        },
      ]);
    } finally {
      if (prevSecure === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = prevSecure;
    }
  });
});
