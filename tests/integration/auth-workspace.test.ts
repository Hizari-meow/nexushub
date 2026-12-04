import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthService, TokenService, createApiApp } from "@nexushub/api";
import { ErrorCode, PASSWORD_MIN_LENGTH } from "@nexushub/shared";
import { bootstrapMeiliScopedKeys } from "@nexushub/shared/meili-client";
import { createGatewayServer, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics } from "@nexushub/observability";
import {
  startMeiliTestContainer,
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

const execFileAsync = promisify(execFile);

function parseCookies(setCookieHeaders: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of setCookieHeaders) {
    const firstPart = header.split(";")[0];
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx === -1) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = decodeURIComponent(firstPart.slice(eqIdx + 1).trim());
    result[name] = val;
  }
  return result;
}

function getSetCookieHeaders(res: Response): string[] {
  const headersWithGetSetCookie = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headersWithGetSetCookie.getSetCookie === "function") {
    return headersWithGetSetCookie.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

describe("GD2b Identity, RBAC, Guest Isolation & WS Ticket Integration", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let meiliEnv: Awaited<ReturnType<typeof startMeiliTestContainer>>;
  let apiRedis: Redis;
  let gwRedis: Redis;
  let gwRedisSub: Redis;
  let apiApp: INestApplication;
  let apiBaseUrl: string;
  let gwUrl: string;
  let closeGateway: () => Promise<void>;
  const allowedOrigin = "http://127.0.0.1:3005";

  beforeAll(async () => {
    [pgEnv, redisEnv, meiliEnv] = await Promise.all([
      startPostgresTestEnv(),
      startRedisTestContainer(),
      startMeiliTestContainer(),
    ]);
    const meiliKeys = await bootstrapMeiliScopedKeys({
      host: meiliEnv.url,
      masterKey: meiliEnv.masterKey,
    });

    const pgHost = pgEnv.container.getHost();
    const pgPort = pgEnv.container.getPort();
    const pgDb = pgEnv.container.getDatabase();

    const apiAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 10,
    });
    const apiAuthPool = new Pool({
      connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 10,
    });

    apiRedis = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    gwRedis = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    gwRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    await Promise.all([apiRedis.connect(), gwRedis.connect(), gwRedisSub.connect()]);

    apiApp = await createApiApp({
      appPool: apiAppPool,
      authPool: apiAuthPool,
      redis: apiRedis,
      meiliConfig: {
        host: meiliEnv.url,
        searchKey: meiliKeys.searchKey,
        searchKeyUid: meiliKeys.searchKeyUid,
      },
      allowedOrigins: [allowedOrigin],
    });
    await apiApp.listen(0, "127.0.0.1");
    const apiAddr = apiApp.getHttpServer().address() as AddressInfo;
    apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

    const gw = createGatewayServer({
      redis: gwRedis,
      redisSub: gwRedisSub,
      metrics: createServiceMetrics("test-gateway"),
      logger: createLogger("test-gateway"),
      allowedOrigins: [allowedOrigin],
      expiryGraceSeconds: 2,
    });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const gwAddr = gw.server.address() as AddressInfo;
    gwUrl = `ws://127.0.0.1:${gwAddr.port}`;
    closeGateway = gw.close;
  });

  afterAll(async () => {
    await closeGateway?.();
    await apiApp?.close();
    await Promise.allSettled([gwRedisSub?.quit(), gwRedis?.quit(), apiRedis?.quit()]);
    await meiliEnv?.stop();
    await redisEnv?.stop();
    await pgEnv?.stop();
  });

  it("refuses running db:migrate outside dev/test without PG_SCHEMA_OWNER_PASS or DATABASE_MIGRATE_URL", async () => {
    let failed = false;
    try {
      await execFileAsync("node", ["packages/db/dist/migrate-cli.js"], {
        env: {
          ...process.env,
          NODE_ENV: "production",
          PG_SCHEMA_OWNER_PASS: "",
          DATABASE_MIGRATE_URL: "",
          PG_OWNER_PASS: "",
          DATABASE_OWNER_URL: "",
        },
      });
    } catch (err) {
      failed = true;
      const stderr = String((err as { stderr?: string }).stderr ?? "");
      expect(stderr).toMatch(
        /Missing required environment variable PG_OWNER_PASS|PG_SCHEMA_OWNER_PASS/,
      );
    }
    expect(failed).toBe(true);
  });

  it("enforces password length policy, anti-enumeration, per-(email,ip) rate limit, and safe DB lockout", async () => {
    // Từ chối mật khẩu < 12 ký tự
    const shortRes = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "short@example.com",
        password: "a".repeat(PASSWORD_MIN_LENGTH - 1),
        displayName: "Short",
      }),
    });
    expect(shortRes.status).toBe(400);

    // Chấp nhận passphrase >= 12 ký tự không cần ký tự đặc biệt
    const regRes = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "correct horse battery staple",
        displayName: "Alice",
      }),
    });
    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as {
      mode: string;
      accessToken: string;
      expiresInSeconds: number;
      user: { id: string };
    };
    expect(regBody.mode).toBe("preauth");
    expect(regBody.expiresInSeconds).toBe(900);

    // JWT chỉ chứa claim tối thiểu, không nhét email hay displayName
    const claims = JSON.parse(
      Buffer.from(regBody.accessToken.split(".")[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(claims.email).toBeUndefined();
    expect(claims.displayName).toBeUndefined();

    // Anti-enumeration: email không tồn tại và sai mật khẩu đều trả 401 giống hệt nhau
    const unknownRes = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nonexistent@example.com", password: "wrongpassword123" }),
    });
    const wrongPassRes = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com", password: "wrongpassword123" }),
    });
    expect(unknownRes.status).toBe(401);
    expect(wrongPassRes.status).toBe(401);
    const unknownJson = (await unknownRes.json()) as { message: string; code: string };
    const wrongPassJson = (await wrongPassRes.json()) as { message: string; code: string };
    expect(unknownJson.message).toBe(wrongPassJson.message);
    expect(unknownJson.code).toBe(wrongPassJson.code);

    // Attacker IP1 thử sai 5 lần cho alice@example.com -> IP1 bị cooldown 30s (429),
    // và dù attacker IP3 thử sai tiếp đẩy tổng failed_login_attempts >= 10 (kích hoạt alert),
    // IP2 của Alice thật vẫn đăng nhập thành công (không bị khoá DoS tài khoản)
    const authService = apiApp.get(AuthService);
    const attackerIp1 = "198.51.100.77";
    for (let i = 0; i < 4; i++) {
      await expect(
        authService.login({ email: "alice@example.com", password: "wrong-password" }, attackerIp1),
      ).rejects.toThrow();
    }
    await expect(
      authService.login({ email: "alice@example.com", password: "wrong-password" }, attackerIp1),
    ).rejects.toMatchObject({
      status: 429,
      response: { code: ErrorCode.RATE_LIMITED, retryAfterSeconds: 30 },
    });

    // IP tấn công thứ 2 thử sai 6 lần (nâng tổng failed_login_attempts >= 10)
    const attackerIp3 = "198.51.100.88";
    for (let i = 0; i < 6; i++) {
      await expect(
        authService.login({ email: "alice@example.com", password: "wrong-password" }, attackerIp3),
      ).rejects.toThrow();
    }

    // Alice đăng nhập từ IP sạch vẫn thành công dù đã kích hoạt AUTH_CREDENTIAL_STUFFING_ALERT
    const okFromCleanIp = await authService.login(
      { email: "alice@example.com", password: "correct horse battery staple" },
      "203.0.113.55",
    );
    expect(okFromCleanIp.user.id).toBe(regBody.user.id);

    const stuffingLogs = await pgEnv.ownerPool.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE action = 'AUTH_CREDENTIAL_STUFFING_ALERT'`,
    );
    expect(stuffingLogs.rows.length).toBeGreaterThanOrEqual(1);
  });

  it("rotates refresh cookies with CSRF protection, survives concurrent two-caller grace refresh, and revokes entire family on reuse after grace window or subsequent rotation", async () => {
    // Tạo user Bob và Workspace để kiểm thử luồng workspace refresh đầy đủ
    const bobReg = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "bob-rot@example.com",
        password: "bob secure passphrase",
        displayName: "Bob",
      }),
    });
    expect(bobReg.status).toBe(201);

    const loginRes = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "bob-rot@example.com",
        password: "bob secure passphrase",
      }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { accessToken: string };
    const wsRes = await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
      },
      body: JSON.stringify({ name: "Grace Window Org" }),
    });
    expect(wsRes.status).toBe(201);
    const wsBody = (await wsRes.json()) as { workspace: { id: string } };
    const wsId = wsBody.workspace.id;
    const cookies1 = parseCookies(getSetCookieHeaders(wsRes));
    expect(cookies1.nexushub_refresh).toBeTruthy();
    expect(cookies1.nexushub_csrf).toBeTruthy();

    // Thiếu CSRF hoặc sai Origin phải bị từ chối 403
    const csrfFail = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: "https://attacker.example.com",
        Cookie: `nexushub_refresh=${cookies1.nexushub_refresh}; nexushub_csrf=${cookies1.nexushub_csrf}`,
        "X-CSRF-Token": cookies1.nexushub_csrf!,
      },
    });
    expect(csrfFail.status).toBe(403);

    // CHIỀU 1: Hai luồng (hai tab) cùng giữ cookies1 gọi POST /auth/refresh đồng thời ->
    // Cả hai ĐỀU thành công 200 (1 luồng xoay vòng cookies2, luồng còn lại hưởng cửa sổ ân hạn 3s không bị văng hay xoá cookie)!
    const [tabARes, tabBRes] = await Promise.all([
      fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: {
          Origin: allowedOrigin,
          Cookie: `nexushub_refresh=${cookies1.nexushub_refresh}; nexushub_csrf=${cookies1.nexushub_csrf}`,
          "X-CSRF-Token": cookies1.nexushub_csrf!,
        },
      }),
      fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: {
          Origin: allowedOrigin,
          Cookie: `nexushub_refresh=${cookies1.nexushub_refresh}; nexushub_csrf=${cookies1.nexushub_csrf}`,
          "X-CSRF-Token": cookies1.nexushub_csrf!,
        },
      }),
    ]);
    expect(tabARes.status).toBe(200);
    expect(tabBRes.status).toBe(200);

    const cookiesFromA = parseCookies(getSetCookieHeaders(tabARes));
    const cookiesFromB = parseCookies(getSetCookieHeaders(tabBRes));
    // Đúng 1 phản hồi cấp cookie mới (`cookies2`), phản hồi kia giữ nguyên cookie jar (không set-cookie rỗng ghi đè)
    const rotatedList = [cookiesFromA, cookiesFromB].filter((c) => Boolean(c.nexushub_refresh));
    expect(rotatedList).toHaveLength(1);
    const cookies2 = rotatedList[0]!;
    expect(cookies2.nexushub_refresh).not.toBe(cookies1.nexushub_refresh);

    const bodyA = (await tabARes.json()) as { accessToken: string };
    const bodyB = (await tabBRes.json()) as { accessToken: string };
    const [wsCheckA, wsCheckB] = await Promise.all([
      fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}`, {
        headers: { Authorization: `Bearer ${bodyA.accessToken}` },
      }),
      fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}`, {
        headers: { Authorization: `Bearer ${bodyB.accessToken}` },
      }),
    ]);
    expect(wsCheckA.status).toBe(200);
    expect(wsCheckB.status).toBe(200);

    // Không được phát sinh audit reuse detection sai cho 2 tab hợp lệ đồng thời
    const zeroReuseLogs = await pgEnv.ownerPool.query<{ id: string }>(
      `SELECT id FROM audit_logs WHERE action = 'AUTH_TOKEN_REUSE_DETECTED'`,
    );
    expect(zeroReuseLogs.rows).toHaveLength(0);

    // CHIỀU 2a: Sau khi cookie mới `cookies2` đã xoay vòng tiếp lên `cookies3`, replay lại `cookies1` (dù còn trong 3s)
    // phải bị phát hiện reuse ngay lập tức -> 401 & thu hồi toàn bộ họ gồm `cookies3`!
    const refresh2 = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${cookies2.nexushub_refresh}; nexushub_csrf=${cookies2.nexushub_csrf}`,
        "X-CSRF-Token": cookies2.nexushub_csrf!,
      },
    });
    expect(refresh2.status).toBe(200);
    const cookies3 = parseCookies(getSetCookieHeaders(refresh2));

    const staleReplayAfterAdvance = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${cookies1.nexushub_refresh}; nexushub_csrf=${cookies1.nexushub_csrf}`,
        "X-CSRF-Token": cookies1.nexushub_csrf!,
      },
    });
    expect(staleReplayAfterAdvance.status).toBe(401);

    const cookies3Revoked = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${cookies3.nexushub_refresh}; nexushub_csrf=${cookies3.nexushub_csrf}`,
        "X-CSRF-Token": cookies3.nexushub_csrf!,
      },
    });
    expect(cookies3Revoked.status).toBe(401);

    // CHIỀU 2b: Replay token cũ SAU KHI HẾT CỬA SỔ ÂN HẠN (> 3,0 s thời gian thực) dù phiên kế nhiệm chưa xoay tiếp ->
    // Vẫn trả 401, ghi AUDIT AUTH_TOKEN_REUSE_DETECTED và thu hồi cả họ phiên!
    const login2Res = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "bob-rot@example.com",
        password: "bob secure passphrase",
      }),
    });
    expect(login2Res.status).toBe(200);
    const fam2Cookie1 = parseCookies(getSetCookieHeaders(login2Res));

    const fam2Rotate = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${fam2Cookie1.nexushub_refresh}; nexushub_csrf=${fam2Cookie1.nexushub_csrf}`,
        "X-CSRF-Token": fam2Cookie1.nexushub_csrf!,
      },
    });
    expect(fam2Rotate.status).toBe(200);
    const fam2Cookie2 = parseCookies(getSetCookieHeaders(fam2Rotate));

    // Đợi vượt quá cửa sổ ân hạn mặc định 3.000 ms
    await new Promise((r) => setTimeout(r, 3_250));

    const lateReplayRes = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${fam2Cookie1.nexushub_refresh}; nexushub_csrf=${fam2Cookie1.nexushub_csrf}`,
        "X-CSRF-Token": fam2Cookie1.nexushub_csrf!,
      },
    });
    expect(lateReplayRes.status).toBe(401);

    const fam2Cookie2Revoked = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${fam2Cookie2.nexushub_refresh}; nexushub_csrf=${fam2Cookie2.nexushub_csrf}`,
        "X-CSRF-Token": fam2Cookie2.nexushub_csrf!,
      },
    });
    expect(fam2Cookie2Revoked.status).toBe(401);

    // Kiểm tra có bản ghi AUDIT AUTH_TOKEN_REUSE_DETECTED trong PostgreSQL cho cả 2 lần reuse
    const auditRes = await pgEnv.ownerPool.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE action = 'AUTH_TOKEN_REUSE_DETECTED'`,
    );
    expect(auditRes.rows.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces preauth gate, RBAC, atomic hashed invites, Guest scope, WS one-time ticket, Origin check & live revoke <= 2s", async () => {
    // 1. Owner đăng ký & tạo workspace
    const ownerReg = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner-ws@example.com",
        password: "owner strong password",
        displayName: "Owner",
      }),
    });
    const ownerRegJson = (await ownerReg.json()) as { accessToken: string };

    // Dùng token preauth gọi thẳng API workspace phải bị chặn 403 TENANT_CONTEXT_MISSING
    const fakeWsId = "01936c8e-7b1a-7000-8000-000000000099";
    const preauthBlocked = await fetch(`${apiBaseUrl}/api/v1/workspaces/${fakeWsId}`, {
      headers: { Authorization: `Bearer ${ownerRegJson.accessToken}` },
    });
    expect(preauthBlocked.status).toBe(403);
    expect((await preauthBlocked.json()).code).toBe(ErrorCode.TENANT_CONTEXT_MISSING);

    const createWsRes = await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ownerRegJson.accessToken}`,
      },
      body: JSON.stringify({ name: "Engineering Org" }),
    });
    expect(createWsRes.status).toBe(201);
    const wsCreated = (await createWsRes.json()) as {
      workspace: { id: string; slug: string };
      accessToken: string;
    };
    const wsId = wsCreated.workspace.id;
    const ownerJwt = wsCreated.accessToken;

    // Tạo thêm 1 kênh PRIVATE không cấp quyền cho Guest
    const secretChRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({ name: "executive-secret", type: "PRIVATE" }),
    });
    expect(secretChRes.status).toBe(201);
    const secretCh = (await secretChRes.json()) as { id: string };

    // Lấy danh sách kênh để lấy id kênh #general mặc định
    const channelsRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    const { channels } = (await channelsRes.json()) as {
      channels: Array<{ id: string; name: string }>;
    };
    const generalCh = channels.find((c) => c.name === "general")!;
    expect(generalCh).toBeDefined();

    // 2. Owner tạo link mời GUEST chỉ giới hạn đúng kênh #general
    const inviteRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        role: "GUEST",
        scopedResourceGrants: { channelIds: [generalCh.id] },
      }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteJson = (await inviteRes.json()) as { inviteId: string; token: string };
    expect(inviteJson.token.length).toBeGreaterThanOrEqual(40);

    // Kiểm tra DB lưu SHA-256 hash chứ không lưu raw token
    const dbInv = await pgEnv.ownerPool.query<{ token_hash: string }>(
      `SELECT token_hash FROM workspace_invites WHERE id = $1`,
      [inviteJson.inviteId],
    );
    expect(dbInv.rows[0]!.token_hash).not.toBe(inviteJson.token);
    expect(dbInv.rows[0]!.token_hash).toHaveLength(64);

    // 3. Guest đăng ký, nhận lời mời một lần, chọn workspace
    const guestReg = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "guest-ext@example.com",
        password: "guest external passphrase",
        displayName: "Guest External",
      }),
    });
    const guestRegJson = (await guestReg.json()) as {
      accessToken: string;
      user: { id: string };
    };
    const guestId = guestRegJson.user.id;

    const acceptRes = await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${guestRegJson.accessToken}`,
      },
      body: JSON.stringify({ token: inviteJson.token }),
    });
    expect(acceptRes.status).toBe(200);

    // Replay cùng token mời -> 400 INVITE_INVALID
    const replayInvite = await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${guestRegJson.accessToken}`,
      },
      body: JSON.stringify({ token: inviteJson.token }),
    });
    expect(replayInvite.status).toBe(400);

    const selectWsRes = await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${guestRegJson.accessToken}`,
      },
      body: JSON.stringify({ workspaceId: wsId }),
    });
    expect(selectWsRes.status).toBe(200);
    const guestJwt = ((await selectWsRes.json()) as { accessToken: string }).accessToken;

    // 4. Guest RBAC & Resource-scope Isolation
    const guestMembers = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/members`, {
      headers: { Authorization: `Bearer ${guestJwt}` },
    });
    expect(guestMembers.status).toBe(403);

    const guestListCh = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      headers: { Authorization: `Bearer ${guestJwt}` },
    });
    expect(guestListCh.status).toBe(200);
    const guestChannels = ((await guestListCh.json()) as { channels: Array<{ id: string }> })
      .channels;
    expect(guestChannels.map((c) => c.id)).toEqual([generalCh.id]);

    // Kênh secret không được cấp quyền trả 404 (chống suy đoán)
    const guestSecretCh = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${secretCh.id}`,
      { headers: { Authorization: `Bearer ${guestJwt}` } },
    );
    expect(guestSecretCh.status).toBe(404);

    // Backlinks placeholder từ chối trang không thuộc grant của Guest -> 404
    const fakePageId = "01936c8e-7b1a-7000-8000-000000000777";
    const guestBacklinks = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/wiki/pages/${fakePageId}/backlinks`,
      { headers: { Authorization: `Bearer ${guestJwt}` } },
    );
    expect(guestBacklinks.status).toBe(404);

    // Search placeholder với Guest cũng chỉ lọc tài nguyên trong guest_resource_grants
    const guestSearch = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/search?q=secret`, {
      headers: { Authorization: `Bearer ${guestJwt}` },
    });
    expect(guestSearch.status).toBe(200);
    expect(((await guestSearch.json()) as { items: unknown[] }).items).toEqual([]);

    // 5. WebSocket Ticket (GETDEL), Origin CSWSH check, auth.refresh & Live Revocation <= 2s
    const ticketRes = await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${guestJwt}` },
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    // Origin sai -> 403 CSWSH blocked
    await expect(
      new Promise((_resolve, reject) => {
        const badOriginWs = new WsClient(`${gwUrl}/ws/chat?ticket=${ticket}`, {
          headers: { Origin: "https://evil.example.com" },
        });
        badOriginWs.on("unexpected-response", (_req, res) => reject(res.statusCode));
        badOriginWs.on("error", reject);
      }),
    ).rejects.toBe(403);

    // Không có ticket -> 401
    await expect(
      new Promise((_resolve, reject) => {
        const noTicketWs = new WsClient(`${gwUrl}/ws/chat`, {
          headers: { Origin: allowedOrigin },
        });
        noTicketWs.on("unexpected-response", (_req, res) => reject(res.statusCode));
        noTicketWs.on("error", reject);
      }),
    ).rejects.toBe(401);

    // Kết nối WS hợp lệ -> nhận ws.ready + kiểm tra auth.refresh
    const liveWs = new WsClient(`${gwUrl}/ws/chat?ticket=${ticket}`, {
      headers: { Origin: allowedOrigin },
    });
    const receivedTypes: string[] = [];
    await new Promise<void>((resolve, reject) => {
      liveWs.on("error", reject);
      liveWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        receivedTypes.push(msg.type);
        if (msg.type === "ws.ready") resolve();
      });
    });
    expect(receivedTypes).toContain("ws.ready");

    // Dùng lại CÙNG ticket đó lần 2 phải bị đóng ngay 4001 INVALID_OR_USED_TICKET
    const replayTicketClose = await new Promise<{ code: number; reason: string }>((resolve) => {
      const ws2 = new WsClient(`${gwUrl}/ws/chat?ticket=${ticket}`, {
        headers: { Origin: allowedOrigin },
      });
      ws2.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    expect(replayTicketClose.code).toBe(4001);
    expect(replayTicketClose.reason).toBe("INVALID_OR_USED_TICKET");

    // Gửi auth.refresh qua WS để gia hạn tokenExp
    liveWs.send(
      JSON.stringify({
        v: 1,
        type: "auth.refresh",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: { accessToken: guestJwt },
      }),
    );
    await new Promise<void>((resolve) => {
      liveWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === "auth.refreshed") resolve();
      });
    });

    // Owner thu hồi quyền Guest -> kết nối WS đang sống phải ngắt trong <= 2s với USER_REVOKED
    const revokeStart = Date.now();
    const wsClosePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      liveWs.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });

    const revokeRes = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/members/${guestId}/revoke`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerJwt}` },
      },
    );
    expect(revokeRes.status).toBe(200);

    const closed = await wsClosePromise;
    const elapsedMs = Date.now() - revokeStart;
    expect(closed.code).toBe(4001);
    expect(closed.reason).toBe("USER_REVOKED");
    expect(elapsedMs).toBeLessThan(2000);

    // Sau khi thu hồi, request HTTP tiếp theo của Guest cũng bị 401
    const afterRevokeHttp = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      headers: { Authorization: `Bearer ${guestJwt}` },
    });
    expect(afterRevokeHttp.status).toBe(401);
  });

  it("enforces missing CSRF, expired/email-locked invites, cross-ws route check, expired WS ticket, invalid WS auth.refresh, and revokes live WS <= 2s across 20 runs", async () => {
    // 1. Missing X-CSRF-Token header -> 403 CSRF_INVALID
    const regUser = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "sec-extra-owner@example.com",
        password: "extra owner passphrase",
        displayName: "Extra Owner",
      }),
    });
    expect(regUser.status).toBe(201);
    const ownerCookies = parseCookies(getSetCookieHeaders(regUser));
    const ownerPreauth = ((await regUser.json()) as { accessToken: string }).accessToken;

    const missingCsrfRes = await fetch(`${apiBaseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: `nexushub_refresh=${ownerCookies.nexushub_refresh}; nexushub_csrf=${ownerCookies.nexushub_csrf}`,
      },
    });
    expect(missingCsrfRes.status).toBe(403);

    // 2. Tạo 2 workspace để test cross-workspace route check + invite hết hạn/sai email
    const ws1Res = await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerPreauth}` },
      body: JSON.stringify({ name: "Sec Org One" }),
    });
    const ws1Json = (await ws1Res.json()) as { workspace: { id: string }; accessToken: string };
    const ws1Id = ws1Json.workspace.id;
    const ws1OwnerJwt = ws1Json.accessToken;

    // Gọi sai workspace ID với token của workspace khác -> 403 FORBIDDEN
    const otherWsId = crypto.randomUUID();
    const wrongWsRoute = await fetch(`${apiBaseUrl}/api/v1/workspaces/${otherWsId}`, {
      headers: { Authorization: `Bearer ${ws1OwnerJwt}` },
    });
    expect(wrongWsRoute.status).toBe(403);

    // 3. Invite hết hạn -> 400 INVITE_INVALID
    const expInvRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${ws1Id}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ws1OwnerJwt}` },
      body: JSON.stringify({ role: "MEMBER" }),
    });
    const expInv = (await expInvRes.json()) as { inviteId: string; token: string };
    await pgEnv.ownerPool.query(
      `UPDATE workspace_invites SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [expInv.inviteId],
    );

    const memberReg = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "sec-member@example.com",
        password: "member secure passphrase",
        displayName: "Sec Member",
      }),
    });
    const memberRegJson = (await memberReg.json()) as {
      accessToken: string;
      user: { id: string };
    };

    const acceptExpired = await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${memberRegJson.accessToken}`,
      },
      body: JSON.stringify({ token: expInv.token }),
    });
    expect(acceptExpired.status).toBe(400);

    // 4. Invite khoá cứng email khác -> 403 INVITE_INVALID
    const emailInvRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${ws1Id}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ws1OwnerJwt}` },
      body: JSON.stringify({ role: "MEMBER", email: "someone-else@example.com" }),
    });
    const emailInv = (await emailInvRes.json()) as { token: string };
    const wrongEmailAccept = await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${memberRegJson.accessToken}`,
      },
      body: JSON.stringify({ token: emailInv.token }),
    });
    expect(wrongEmailAccept.status).toBe(403);

    // 5. Invite hợp lệ để vào Workspace + test WS ticket quá hạn TTL + invalid auth.refresh
    const validInvRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${ws1Id}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ws1OwnerJwt}` },
      body: JSON.stringify({ role: "MEMBER", email: "sec-member@example.com" }),
    });
    const validInv = (await validInvRes.json()) as { token: string };
    expect(
      (
        await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${memberRegJson.accessToken}`,
          },
          body: JSON.stringify({ token: validInv.token }),
        })
      ).status,
    ).toBe(200);

    const selectRes = await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${memberRegJson.accessToken}`,
      },
      body: JSON.stringify({ workspaceId: ws1Id }),
    });
    const memberJwt = ((await selectRes.json()) as { accessToken: string }).accessToken;

    // Ép WS ticket hết hạn sau 1s trên Redis -> Gateway đóng 4001 INVALID_OR_USED_TICKET
    const expTicketRes = await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberJwt}` },
    });
    const { ticket: expTicket } = (await expTicketRes.json()) as { ticket: string };
    await apiRedis.expire(`ws:ticket:${expTicket}`, 1);
    await new Promise((r) => setTimeout(r, 1150));

    const expiredTicketClose = await new Promise<{ code: number; reason: string }>((resolve) => {
      const wsExp = new WsClient(`${gwUrl}/ws/chat?ticket=${expTicket}`, {
        headers: { Origin: allowedOrigin },
      });
      wsExp.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    expect(expiredTicketClose.code).toBe(4001);
    expect(expiredTicketClose.reason).toBe("INVALID_OR_USED_TICKET");

    // Gửi auth.refresh chứa JWT giả alg=none -> Gateway đóng 4001 AUTH_REFRESH_FAILED
    const badRefreshTicketRes = await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberJwt}` },
    });
    const { ticket: badRefreshTicket } = (await badRefreshTicketRes.json()) as { ticket: string };
    const badWs = new WsClient(`${gwUrl}/ws/chat?ticket=${badRefreshTicket}`, {
      headers: { Origin: allowedOrigin },
    });
    await new Promise<void>((resolve) => {
      badWs.on("message", (raw) => {
        if ((JSON.parse(raw.toString()) as { type: string }).type === "ws.ready") resolve();
      });
    });
    const badRefreshClose = new Promise<{ code: number; reason: string }>((resolve) => {
      badWs.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    badWs.send(
      JSON.stringify({
        v: 1,
        type: "auth.refresh",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: { accessToken: "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ4In0." },
      }),
    );
    expect(await badRefreshClose).toMatchObject({ code: 4001, reason: "AUTH_REFRESH_FAILED" });

    // 6. Đo 20 lần thu hồi thành viên -> đóng WS đang sống <= 2s (p50/p95/p99/max)
    const memberUserId = memberRegJson.user.id;
    const tokenService = apiApp.get(TokenService);
    const revokeLatenciesMs: number[] = [];

    for (let i = 0; i < 20; i++) {
      await pgEnv.ownerPool.query(
        `UPDATE workspace_memberships SET status = 'ACTIVE' WHERE workspace_id = $1 AND user_id = $2`,
        [ws1Id, memberUserId],
      );
      await apiRedis.del(`revoked:user:${ws1Id}:${memberUserId}`);
      const fresh = await tokenService.signAccessToken({
        userId: memberUserId,
        sessionId: crypto.randomUUID(),
        scope: "workspace",
        workspaceId: ws1Id,
        role: "MEMBER",
      });

      const tkRes = await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${fresh.token}` },
      });
      expect(tkRes.status).toBe(200);
      const { ticket } = (await tkRes.json()) as { ticket: string };

      const ws = new WsClient(`${gwUrl}/ws/chat?ticket=${ticket}`, {
        headers: { Origin: allowedOrigin },
      });
      await new Promise<void>((resolve, reject) => {
        ws.on("error", reject);
        ws.on("message", (raw) => {
          if ((JSON.parse(raw.toString()) as { type: string }).type === "ws.ready") resolve();
        });
      });

      const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      });
      const t0 = performance.now();
      const revRes = await fetch(
        `${apiBaseUrl}/api/v1/workspaces/${ws1Id}/members/${memberUserId}/revoke`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${ws1OwnerJwt}` },
        },
      );
      expect(revRes.status).toBe(200);
      const closedInfo = await closePromise;
      const dtMs = performance.now() - t0;
      expect(closedInfo.code).toBe(4001);
      expect(closedInfo.reason).toBe("USER_REVOKED");
      expect(dtMs).toBeLessThan(2000);
      revokeLatenciesMs.push(dtMs);
    }

    const sorted = [...revokeLatenciesMs].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(0.5 * (sorted.length - 1))]!;
    const p95 = sorted[Math.floor(0.95 * (sorted.length - 1))]!;
    const p99 = sorted[sorted.length - 1]!;
    console.log(
      `[BENCH-REVOKE-20] p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${p99.toFixed(2)}ms (all <= 2000ms)`,
    );
    expect(p99).toBeLessThan(2000);
  });
});
