import crypto from "node:crypto";
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { Redis } from "ioredis";
import {
  ErrorCode,
  REFRESH_TOKEN_TTL_SECONDS,
  WS_TICKET_TTL_SECONDS,
  type LoginInput,
  type RegisterInput,
  type WorkspaceRole,
} from "@nexushub/shared";
import { DatabaseService } from "../database/database.service.js";
import { API_REDIS } from "../health/health.constants.js";
import { PasswordService } from "./password.service.js";
import { RateLimitService } from "./rate-limit.service.js";
import { TokenService } from "./token.service.js";

export interface WorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  role: WorkspaceRole;
}

export interface SessionCookiesOutput {
  refreshToken: string;
  csrfToken: string;
  maxAgeSeconds: number;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(PasswordService) private readonly passwordService: PasswordService,
    @Inject(TokenService) private readonly tokenService: TokenService,
    @Inject(RateLimitService) private readonly rateLimitService: RateLimitService,
    @Inject(API_REDIS) private readonly redis: Redis,
  ) {}

  async register(
    input: RegisterInput,
    ipAddress: string,
  ): Promise<{
    mode: "preauth";
    accessToken: string;
    expiresInSeconds: number;
    user: { id: string; email: string; displayName: string };
    workspaces: WorkspaceSummary[];
    cookies: SessionCookiesOutput;
  }> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const passwordHash = await this.passwordService.hashPassword(input.password);
    const userId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const tokenFamilyId = crypto.randomUUID();
    const refreshToken = this.tokenService.generateOpaqueToken(32);
    const refreshHash = this.passwordService.sha256Hex(refreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

    try {
      await this.dbService.withAuthTx(async ({ client }) => {
        await client.query(
          `INSERT INTO users (id, email, password_hash, display_name)
           VALUES ($1, $2, $3, $4)`,
          [userId, normalizedEmail, passwordHash, input.displayName.trim()],
        );
        await client.query(
          `INSERT INTO auth_identities (id, user_id, provider, provider_subject)
           VALUES ($1, $2, 'local', $3)`,
          [crypto.randomUUID(), userId, normalizedEmail],
        );
        await client.query(
          `INSERT INTO refresh_sessions (id, workspace_id, user_id, token_family_id, token_hash, expires_at)
           VALUES ($1, NULL, $2, $3, $4, $5)`,
          [sessionId, userId, tokenFamilyId, refreshHash, expiresAt],
        );
        await client.query(
          `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, ip_address)
           VALUES (NULL, $1, 'AUTH_REGISTER', 'user', $2, $3)`,
          [userId, userId, ipAddress],
        );
      });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        throw new ConflictException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Không thể đăng ký với thông tin đã cung cấp",
        });
      }
      throw err;
    }

    const signed = await this.tokenService.signAccessToken({
      userId,
      sessionId,
      scope: "preauth",
    });

    return {
      mode: "preauth",
      accessToken: signed.token,
      expiresInSeconds: signed.expiresInSeconds,
      user: { id: userId, email: normalizedEmail, displayName: input.displayName.trim() },
      workspaces: [],
      cookies: {
        refreshToken,
        csrfToken: this.tokenService.generateOpaqueToken(24),
        maxAgeSeconds: REFRESH_TOKEN_TTL_SECONDS,
      },
    };
  }

  async login(
    input: LoginInput,
    ipAddress: string,
  ): Promise<{
    mode: "preauth";
    accessToken: string;
    expiresInSeconds: number;
    user: { id: string; email: string; displayName: string };
    workspaces: WorkspaceSummary[];
    cookies: SessionCookiesOutput;
  }> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const emailHash = this.passwordService.sha256Hex(normalizedEmail);

    const rl = await this.rateLimitService.checkLoginAllowed(ipAddress, emailHash);
    if (!rl.allowed) {
      throw new HttpException(
        {
          code: ErrorCode.RATE_LIMITED,
          message: "Quá nhiều lần thử đăng nhập. Vui lòng thử lại sau.",
          retryAfterSeconds: rl.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.rateLimitService.recordIpAttempt(ipAddress);

    const userRow = await this.dbService.withAuthTx(async ({ client }) => {
      const res = await client.query<{
        id: string;
        email: string;
        password_hash: string;
        display_name: string;
        status: string;
        failed_login_attempts: number;
        locked_until: Date | null;
      }>(
        `SELECT id, email, password_hash, display_name, status, failed_login_attempts, locked_until
         FROM users WHERE lower(email) = $1 LIMIT 1`,
        [normalizedEmail],
      );
      return res.rows[0] ?? null;
    });

    const isAccountDbLocked = Boolean(userRow?.locked_until && userRow.locked_until > new Date());
    // Luôn chạy Argon2id verify kể cả khi email không tồn tại hoặc đang bị khoá mềm để giữ timing đồng nhất
    const passwordValid = await this.passwordService.verifyPassword(
      userRow?.password_hash,
      input.password,
    );

    if (!userRow || userRow.status !== "ACTIVE" || isAccountDbLocked || !passwordValid) {
      const pairFailures = await this.rateLimitService.recordPairFailure(ipAddress, emailHash);

      if (userRow) {
        await this.dbService.withAuthTx(async ({ client }) => {
          const nextFailures = userRow.failed_login_attempts + 1;
          // Khoá tạm tài khoản mức DB chỉ khi vượt ngưỡng 10 lần sai liên tiếp (tránh attacker dùng 1 IP khoá tài khoản người khác ở lần 5)
          const shouldSoftLock = nextFailures >= 10;
          await client.query(
            `UPDATE users
             SET failed_login_attempts = $1,
                 locked_until = CASE WHEN $2 THEN now() + interval '15 minutes' ELSE locked_until END
             WHERE id = $3`,
            [nextFailures, shouldSoftLock, userRow.id],
          );
          await client.query(
            `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
             VALUES (NULL, $1, $2, 'user', $3, $4::jsonb, $5)`,
            [
              userRow.id,
              shouldSoftLock ? "AUTH_LOGIN_SOFT_LOCKED" : "AUTH_LOGIN_FAILED",
              userRow.id,
              JSON.stringify({ pairFailures, dbFailures: nextFailures }),
              ipAddress,
            ],
          );
        });
      }

      if (pairFailures >= 5) {
        throw new HttpException(
          {
            code: ErrorCode.RATE_LIMITED,
            message: "Quá nhiều lần thử đăng nhập. Vui lòng thử lại sau.",
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      throw new UnauthorizedException({
        code: ErrorCode.INVALID_CREDENTIALS,
        message: "Email hoặc mật khẩu không chính xác",
      });
    }

    await this.rateLimitService.resetPairFailures(ipAddress, emailHash);

    const sessionId = crypto.randomUUID();
    const tokenFamilyId = crypto.randomUUID();
    const refreshToken = this.tokenService.generateOpaqueToken(32);
    const refreshHash = this.passwordService.sha256Hex(refreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

    const workspaces = await this.dbService.withAuthTx(async ({ client }) => {
      await client.query(
        `UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`,
        [userRow.id],
      );
      await client.query(
        `INSERT INTO refresh_sessions (id, workspace_id, user_id, token_family_id, token_hash, expires_at)
         VALUES ($1, NULL, $2, $3, $4, $5)`,
        [sessionId, userRow.id, tokenFamilyId, refreshHash, expiresAt],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, ip_address)
         VALUES (NULL, $1, 'AUTH_LOGIN_SUCCESS', 'user', $2, $3)`,
        [userRow.id, userRow.id, ipAddress],
      );

      const wsRes = await client.query<{
        id: string;
        slug: string;
        name: string;
        role: WorkspaceRole;
      }>(
        `SELECT w.id, w.slug, w.name, m.role
         FROM workspace_memberships m
         JOIN workspaces w ON w.id = m.workspace_id
         WHERE m.user_id = $1 AND m.status = 'ACTIVE'
         ORDER BY w.created_at ASC`,
        [userRow.id],
      );
      return wsRes.rows;
    });

    const signed = await this.tokenService.signAccessToken({
      userId: userRow.id,
      sessionId,
      scope: "preauth",
    });

    return {
      mode: "preauth",
      accessToken: signed.token,
      expiresInSeconds: signed.expiresInSeconds,
      user: { id: userRow.id, email: userRow.email, displayName: userRow.display_name },
      workspaces,
      cookies: {
        refreshToken,
        csrfToken: this.tokenService.generateOpaqueToken(24),
        maxAgeSeconds: REFRESH_TOKEN_TTL_SECONDS,
      },
    };
  }

  async listUserWorkspaces(userId: string): Promise<WorkspaceSummary[]> {
    return this.dbService.withAuthTx(async ({ client }) => {
      const res = await client.query<WorkspaceSummary>(
        `SELECT w.id, w.slug, w.name, m.role
         FROM workspace_memberships m
         JOIN workspaces w ON w.id = m.workspace_id
         WHERE m.user_id = $1 AND m.status = 'ACTIVE'
         ORDER BY w.created_at ASC`,
        [userId],
      );
      return res.rows;
    });
  }

  async selectWorkspace(input: {
    userId: string;
    currentSessionId: string;
    workspaceId: string;
    ipAddress: string;
  }): Promise<{
    mode: "workspace";
    accessToken: string;
    expiresInSeconds: number;
    workspace: WorkspaceSummary;
    cookies: SessionCookiesOutput;
  }> {
    const newSessionId = crypto.randomUUID();
    const newRefreshToken = this.tokenService.generateOpaqueToken(32);
    const newRefreshHash = this.passwordService.sha256Hex(newRefreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

    const wsSummary = await this.dbService.withAuthTx(async ({ client }) => {
      const memRes = await client.query<{
        id: string;
        slug: string;
        name: string;
        role: WorkspaceRole;
      }>(
        `SELECT w.id, w.slug, w.name, m.role
         FROM workspace_memberships m
         JOIN workspaces w ON w.id = m.workspace_id
         WHERE m.user_id = $1 AND m.workspace_id = $2 AND m.status = 'ACTIVE'
         LIMIT 1`,
        [input.userId, input.workspaceId],
      );
      const membership = memRes.rows[0];
      if (!membership) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không phải thành viên hoạt động của Workspace này",
        });
      }

      const curRes = await client.query<{ token_family_id: string }>(
        `SELECT token_family_id FROM refresh_sessions
         WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
         LIMIT 1`,
        [input.currentSessionId, input.userId],
      );
      const familyId = curRes.rows[0]?.token_family_id ?? crypto.randomUUID();

      await client.query(
        `UPDATE refresh_sessions
         SET revoked_at = now(), replaced_by_session_id = $1
         WHERE id = $2 AND revoked_at IS NULL`,
        [newSessionId, input.currentSessionId],
      );
      await client.query(
        `INSERT INTO refresh_sessions (id, workspace_id, user_id, token_family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newSessionId, input.workspaceId, input.userId, familyId, newRefreshHash, expiresAt],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, ip_address)
         VALUES ($1, $2, 'AUTH_SELECT_WORKSPACE', 'workspace', $3, $4)`,
        [input.workspaceId, input.userId, input.workspaceId, input.ipAddress],
      );
      return membership;
    });

    await this.redis.set(`revoked:session:${input.currentSessionId}`, "1", "EX", 15 * 60);

    const signed = await this.tokenService.signAccessToken({
      userId: input.userId,
      sessionId: newSessionId,
      scope: "workspace",
      workspaceId: wsSummary.id,
      role: wsSummary.role,
    });

    return {
      mode: "workspace",
      accessToken: signed.token,
      expiresInSeconds: signed.expiresInSeconds,
      workspace: wsSummary,
      cookies: {
        refreshToken: newRefreshToken,
        csrfToken: this.tokenService.generateOpaqueToken(24),
        maxAgeSeconds: REFRESH_TOKEN_TTL_SECONDS,
      },
    };
  }

  async refreshSession(
    rawRefreshToken: string | undefined,
    ipAddress: string,
  ): Promise<{
    mode: "preauth" | "workspace";
    accessToken: string;
    expiresInSeconds: number;
    workspace: WorkspaceSummary | null;
    cookies: SessionCookiesOutput;
  }> {
    if (!rawRefreshToken) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Thiếu Refresh Token",
      });
    }

    const tokenHash = this.passwordService.sha256Hex(rawRefreshToken);

    const outcome = await this.dbService.withAuthTx(async ({ client }) => {
      const res = await client.query<{
        id: string;
        workspace_id: string | null;
        user_id: string;
        token_family_id: string;
        revoked_at: Date | null;
        expires_at: Date;
      }>(
        `SELECT id, workspace_id, user_id, token_family_id, revoked_at, expires_at
         FROM refresh_sessions WHERE token_hash = $1 LIMIT 1`,
        [tokenHash],
      );
      const session = res.rows[0];
      if (!session) {
        return { status: "INVALID" as const };
      }

      // PHÁT HIỆN TÁI SỬ DỤNG (Reuse Detection): thu hồi toàn bộ họ token_family_id!
      if (session.revoked_at !== null) {
        const familyRows = await client.query<{ id: string }>(
          `SELECT id FROM refresh_sessions WHERE token_family_id = $1`,
          [session.token_family_id],
        );
        await client.query(
          `UPDATE refresh_sessions SET revoked_at = now()
           WHERE token_family_id = $1 AND revoked_at IS NULL`,
          [session.token_family_id],
        );
        await client.query(
          `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
           VALUES ($1, $2, 'AUTH_TOKEN_REUSE_DETECTED', 'token_family', $3, $4::jsonb, $5)`,
          [
            session.workspace_id,
            session.user_id,
            session.token_family_id,
            JSON.stringify({ replayedSessionId: session.id }),
            ipAddress,
          ],
        );
        return { status: "REUSED" as const, familySessionIds: familyRows.rows.map((r) => r.id) };
      }

      if (session.expires_at <= new Date()) {
        return { status: "EXPIRED" as const };
      }

      let workspace: WorkspaceSummary | null = null;
      if (session.workspace_id) {
        const wsRes = await client.query<WorkspaceSummary>(
          `SELECT w.id, w.slug, w.name, m.role
           FROM workspace_memberships m
           JOIN workspaces w ON w.id = m.workspace_id
           WHERE m.user_id = $1 AND m.workspace_id = $2 AND m.status = 'ACTIVE'
           LIMIT 1`,
          [session.user_id, session.workspace_id],
        );
        workspace = wsRes.rows[0] ?? null;
        if (!workspace) {
          return { status: "REVOKED_MEMBERSHIP" as const };
        }
      }

      const newSessionId = crypto.randomUUID();
      const newRefreshToken = this.tokenService.generateOpaqueToken(32);
      const newRefreshHash = this.passwordService.sha256Hex(newRefreshToken);
      const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

      await client.query(
        `UPDATE refresh_sessions
         SET revoked_at = now(), replaced_by_session_id = $1
         WHERE id = $2 AND revoked_at IS NULL`,
        [newSessionId, session.id],
      );
      await client.query(
        `INSERT INTO refresh_sessions (id, workspace_id, user_id, token_family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          newSessionId,
          session.workspace_id,
          session.user_id,
          session.token_family_id,
          newRefreshHash,
          expiresAt,
        ],
      );

      return {
        status: "ROTATED" as const,
        userId: session.user_id,
        oldSessionId: session.id,
        newSessionId,
        newRefreshToken,
        workspace,
      };
    });

    if (outcome.status === "REUSED") {
      await Promise.all(
        outcome.familySessionIds.map((sid) =>
          this.redis.set(`revoked:session:${sid}`, "1", "EX", 15 * 60),
        ),
      );
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Phát hiện tái sử dụng Refresh Token — toàn bộ họ phiên đã bị thu hồi",
      });
    }

    if (outcome.status !== "ROTATED") {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Phiên làm việc không hợp lệ hoặc đã hết hạn",
      });
    }

    await this.redis.set(`revoked:session:${outcome.oldSessionId}`, "1", "EX", 15 * 60);

    const signed = outcome.workspace
      ? await this.tokenService.signAccessToken({
          userId: outcome.userId,
          sessionId: outcome.newSessionId,
          scope: "workspace",
          workspaceId: outcome.workspace.id,
          role: outcome.workspace.role,
        })
      : await this.tokenService.signAccessToken({
          userId: outcome.userId,
          sessionId: outcome.newSessionId,
          scope: "preauth",
        });

    return {
      mode: outcome.workspace ? "workspace" : "preauth",
      accessToken: signed.token,
      expiresInSeconds: signed.expiresInSeconds,
      workspace: outcome.workspace,
      cookies: {
        refreshToken: outcome.newRefreshToken,
        csrfToken: this.tokenService.generateOpaqueToken(24),
        maxAgeSeconds: REFRESH_TOKEN_TTL_SECONDS,
      },
    };
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) return;
    const tokenHash = this.passwordService.sha256Hex(rawRefreshToken);

    const revokedSessionId = await this.dbService.withAuthTx(async ({ client }) => {
      const res = await client.query<{ id: string }>(
        `UPDATE refresh_sessions SET revoked_at = now()
         WHERE token_hash = $1 AND revoked_at IS NULL
         RETURNING id`,
        [tokenHash],
      );
      return res.rows[0]?.id ?? null;
    });

    if (revokedSessionId) {
      await this.redis.set(`revoked:session:${revokedSessionId}`, "1", "EX", 15 * 60);
    }
  }

  async issueWsTicket(claims: {
    sub: string;
    workspaceId: string;
    role: WorkspaceRole;
    sid: string;
    exp: number;
  }): Promise<{ ticket: string; expiresInSeconds: number }> {
    const ticket = this.tokenService.generateOpaqueToken(32);
    const payload = JSON.stringify({
      userId: claims.sub,
      workspaceId: claims.workspaceId,
      role: claims.role,
      sessionId: claims.sid,
      tokenExp: claims.exp,
    });
    await this.redis.set(`ws:ticket:${ticket}`, payload, "EX", WS_TICKET_TTL_SECONDS);
    return { ticket, expiresInSeconds: WS_TICKET_TTL_SECONDS };
  }
}
