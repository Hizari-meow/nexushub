import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ErrorCode, LoginSchema, RegisterSchema, SelectWorkspaceSchema } from "@nexushub/shared";
import { AllowPreauth, AuthGuard, CsrfGuard, type AuthenticatedRequest } from "./auth.guards.js";
import { AuthService, type SessionCookiesOutput } from "./auth.service.js";

function isCookieSecure(): boolean {
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  return (process.env.NODE_ENV ?? "development") === "production";
}

function setAuthCookies(res: Response, cookies: SessionCookiesOutput): void {
  const secure = isCookieSecure();
  res.cookie("nexushub_refresh", cookies.refreshToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/api/v1/auth",
    maxAge: cookies.maxAgeSeconds * 1000,
  });
  res.cookie("nexushub_csrf", cookies.csrfToken, {
    httpOnly: false,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: cookies.maxAgeSeconds * 1000,
  });
}

function clearAuthCookies(res: Response): void {
  const secure = isCookieSecure();
  res.clearCookie("nexushub_refresh", {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/api/v1/auth",
  });
  res.clearCookie("nexushub_csrf", {
    httpOnly: false,
    secure,
    sameSite: "lax",
    path: "/",
  });
}

function extractClientIp(req: AuthenticatedRequest): string {
  return req.ip ?? req.socket?.remoteAddress ?? "127.0.0.1";
}

@Controller("api/v1")
export class AuthController {
  constructor(@Inject(AuthService) private readonly authService: AuthService) {}

  @Post("auth/register")
  async register(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = RegisterSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: parsed.error.issues[0]?.message ?? "Dữ liệu đăng ký không hợp lệ",
      });
    }
    const result = await this.authService.register(parsed.data, extractClientIp(req));
    setAuthCookies(res, result.cookies);
    return {
      mode: result.mode,
      accessToken: result.accessToken,
      expiresInSeconds: result.expiresInSeconds,
      user: result.user,
      workspaces: result.workspaces,
      csrfToken: result.cookies.csrfToken,
    };
  }

  @Post("auth/login")
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = LoginSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu đăng nhập không hợp lệ",
      });
    }
    const result = await this.authService.login(parsed.data, extractClientIp(req));
    setAuthCookies(res, result.cookies);
    return {
      mode: result.mode,
      accessToken: result.accessToken,
      expiresInSeconds: result.expiresInSeconds,
      user: result.user,
      workspaces: result.workspaces,
      csrfToken: result.cookies.csrfToken,
    };
  }

  @Get("auth/workspaces")
  @UseGuards(AuthGuard)
  @AllowPreauth()
  async listWorkspaces(@Req() req: AuthenticatedRequest) {
    const workspaces = await this.authService.listUserWorkspaces(req.auth!.sub);
    return { workspaces };
  }

  @Post("auth/select-workspace")
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @AllowPreauth()
  async selectWorkspace(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = SelectWorkspaceSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "workspaceId không hợp lệ",
      });
    }
    const result = await this.authService.selectWorkspace({
      userId: req.auth!.sub,
      currentSessionId: req.auth!.sid,
      workspaceId: parsed.data.workspaceId,
      ipAddress: extractClientIp(req),
    });
    setAuthCookies(res, result.cookies);
    return {
      mode: result.mode,
      accessToken: result.accessToken,
      expiresInSeconds: result.expiresInSeconds,
      workspace: result.workspace,
      csrfToken: result.cookies.csrfToken,
    };
  }

  @Post("auth/refresh")
  @HttpCode(200)
  @UseGuards(CsrfGuard)
  async refresh(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    try {
      const result = await this.authService.refreshSession(
        req.cookies?.nexushub_refresh,
        extractClientIp(req),
      );
      setAuthCookies(res, result.cookies);
      return {
        mode: result.mode,
        accessToken: result.accessToken,
        expiresInSeconds: result.expiresInSeconds,
        workspace: result.workspace,
        csrfToken: result.cookies.csrfToken,
      };
    } catch (err) {
      clearAuthCookies(res);
      throw err;
    }
  }

  @Post("auth/logout")
  @HttpCode(200)
  @UseGuards(CsrfGuard)
  async logout(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    await this.authService.logout(req.cookies?.nexushub_refresh);
    clearAuthCookies(res);
    return { status: "logged_out" };
  }

  @Post("ws-ticket")
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async issueWsTicket(@Req() req: AuthenticatedRequest) {
    const auth = req.auth!;
    return this.authService.issueWsTicket({
      sub: auth.sub,
      workspaceId: auth.workspaceId!,
      role: auth.role!,
      sid: auth.sid,
      exp: auth.exp,
    });
  }
}
