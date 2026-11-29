import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import type { Redis } from "ioredis";
import { ErrorCode, type WorkspaceRole } from "@nexushub/shared";
import { DatabaseService } from "../database/database.service.js";
import { API_REDIS } from "../health/health.constants.js";
import { readCsrfCookie } from "./cookie.utils.js";
import { PasswordService } from "./password.service.js";
import { TokenService, type AccessTokenClaims } from "./token.service.js";

export const ROLES_KEY = "nexushub_roles";
export const ALLOW_PREAUTH_KEY = "nexushub_allow_preauth";

export const Roles = (...roles: WorkspaceRole[]) => SetMetadata(ROLES_KEY, roles);
export const AllowPreauth = () => SetMetadata(ALLOW_PREAUTH_KEY, true);

export interface AuthenticatedRequest extends Request {
  auth?: AccessTokenClaims;
  cookies: Record<string, string | undefined>;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(TokenService) private readonly tokenService: TokenService,
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(API_REDIS) private readonly redis: Redis,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Thiếu Access Token",
      });
    }

    const token = authHeader.slice("Bearer ".length).trim();
    const claims = await this.tokenService.verifyAccessToken(token);
    if (!claims) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Token không hợp lệ hoặc hết hạn",
      });
    }

    const sessionRevoked = await this.redis.get(`revoked:session:${claims.sid}`);
    if (sessionRevoked) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Phiên đã bị thu hồi",
      });
    }

    const allowPreauth = this.reflector.getAllAndOverride<boolean>(ALLOW_PREAUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (claims.scope === "preauth") {
      if (!allowPreauth) {
        throw new ForbiddenException({
          code: ErrorCode.TENANT_CONTEXT_MISSING,
          message: "Cần chọn Workspace trước khi truy cập tài nguyên này",
        });
      }
      req.auth = claims;
      return true;
    }

    // Workspace-scoped token: kiểm tra thu hồi user và truy vấn membership LIVE qua withTenantTx
    const wsId = claims.workspaceId!;
    const routeWsId = req.params?.wsId;
    if (typeof routeWsId === "string" && routeWsId !== wsId) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Token không khớp Workspace được yêu cầu",
      });
    }

    const userRevoked = await this.redis.get(`revoked:user:${wsId}:${claims.sub}`);
    if (userRevoked) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Quyền truy cập Workspace đã bị thu hồi",
      });
    }

    const membership = await this.dbService.withTenant(wsId, async ({ client }) => {
      const res = await client.query<{ role: WorkspaceRole; status: string }>(
        `SELECT role, status FROM workspace_memberships
         WHERE workspace_id = $1 AND user_id = $2
         LIMIT 1`,
        [wsId, claims.sub],
      );
      return res.rows[0] ?? null;
    });

    if (!membership || membership.status !== "ACTIVE") {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Tài khoản không còn hoạt động trong Workspace này",
      });
    }

    // Dùng role thực tế mới nhất từ PostgreSQL (không tin mù quáng role cũ trong JWT)
    claims.role = membership.role;
    req.auth = claims;
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const allowedRoles = this.reflector.getAllAndOverride<WorkspaceRole[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!allowedRoles || allowedRoles.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const role = req.auth?.role;
    if (!role || !allowedRoles.includes(role)) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Bạn không có quyền thực hiện thao tác này",
      });
    }
    return true;
  }
}

@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(@Inject(PasswordService) private readonly passwordService: PasswordService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const allowedOrigins = (
      process.env.ALLOWED_WS_ORIGINS ?? "http://127.0.0.1:3005,http://localhost:3005"
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const originHeader = req.headers.origin;
    const refererHeader = req.headers.referer;
    if (originHeader) {
      if (!allowedOrigins.includes(originHeader)) {
        throw new ForbiddenException({
          code: ErrorCode.CSRF_INVALID,
          message: "Origin không hợp lệ",
        });
      }
    } else if (refererHeader) {
      let refererOrigin: string;
      try {
        refererOrigin = new URL(refererHeader).origin;
      } catch {
        throw new ForbiddenException({
          code: ErrorCode.CSRF_INVALID,
          message: "Referer không hợp lệ",
        });
      }
      if (!allowedOrigins.includes(refererOrigin)) {
        throw new ForbiddenException({
          code: ErrorCode.CSRF_INVALID,
          message: "Referer không hợp lệ",
        });
      }
    }

    const csrfCookie = readCsrfCookie(req.cookies);
    const csrfHeaderRaw = req.headers["x-csrf-token"];
    const csrfHeader = Array.isArray(csrfHeaderRaw) ? csrfHeaderRaw[0] : csrfHeaderRaw;

    if (
      !csrfCookie ||
      !csrfHeader ||
      !this.passwordService.constantTimeEqual(csrfCookie, csrfHeader)
    ) {
      throw new ForbiddenException({
        code: ErrorCode.CSRF_INVALID,
        message: "Thiếu hoặc sai mã chống giả mạo CSRF",
      });
    }

    return true;
  }
}
