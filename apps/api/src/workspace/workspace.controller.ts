import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import {
  AcceptInviteSchema,
  CreateChannelSchema,
  CreateInviteSchema,
  CreateWorkspaceSchema,
  ErrorCode,
  UuidSchema,
} from "@nexushub/shared";
import {
  AllowPreauth,
  AuthGuard,
  Roles,
  RolesGuard,
  type AuthenticatedRequest,
} from "../auth/auth.guards.js";
import { WorkspaceService } from "./workspace.service.js";

function extractClientIp(req: AuthenticatedRequest): string {
  return req.ip ?? req.socket?.remoteAddress ?? "127.0.0.1";
}

function isCookieSecure(): boolean {
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  return (process.env.NODE_ENV ?? "development") === "production";
}

@Controller("api/v1")
@UseGuards(AuthGuard, RolesGuard)
export class WorkspaceController {
  constructor(@Inject(WorkspaceService) private readonly workspaceService: WorkspaceService) {}

  @Post("workspaces")
  @AllowPreauth()
  async createWorkspace(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = CreateWorkspaceSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Tên hoặc slug workspace không hợp lệ",
      });
    }
    const result = await this.workspaceService.createWorkspace({
      userId: req.auth!.sub,
      currentSessionId: req.auth!.sid,
      dto: parsed.data,
      ipAddress: extractClientIp(req),
    });

    const secure = isCookieSecure();
    res.cookie("nexushub_refresh", result.cookies.refreshToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/api/v1/auth",
      maxAge: result.cookies.maxAgeSeconds * 1000,
    });
    res.cookie("nexushub_csrf", result.cookies.csrfToken, {
      httpOnly: false,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: result.cookies.maxAgeSeconds * 1000,
    });

    return {
      workspace: result.workspace,
      accessToken: result.accessToken,
      expiresInSeconds: result.expiresInSeconds,
      csrfToken: result.cookies.csrfToken,
    };
  }

  @Post("invites/accept")
  @HttpCode(200)
  @AllowPreauth()
  async acceptInvite(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const parsed = AcceptInviteSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.INVITE_INVALID,
        message: "Token lời mời không hợp lệ",
      });
    }
    return this.workspaceService.acceptInvite({
      rawToken: parsed.data.token,
      userId: req.auth!.sub,
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getWorkspace(@Param("wsId") wsId: string, @Req() req: AuthenticatedRequest) {
    return this.workspaceService.getWorkspaceOverview(UuidSchema.parse(wsId), req.auth!.role!);
  }

  @Get("workspaces/:wsId/members")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async listMembers(@Param("wsId") wsId: string) {
    const members = await this.workspaceService.listMembers(UuidSchema.parse(wsId));
    return { members };
  }

  @Post("workspaces/:wsId/invites")
  @Roles("OWNER", "ADMIN")
  async createInvite(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateInviteSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu tạo link mời không hợp lệ",
      });
    }
    return this.workspaceService.createInvite({
      workspaceId: UuidSchema.parse(wsId),
      actorUserId: req.auth!.sub,
      dto: parsed.data,
      ipAddress: extractClientIp(req),
    });
  }

  @Post("workspaces/:wsId/members/:userId/revoke")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN")
  async revokeMember(
    @Param("wsId") wsId: string,
    @Param("userId") targetUserId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.workspaceService.revokeMember({
      workspaceId: UuidSchema.parse(wsId),
      actorUserId: req.auth!.sub,
      targetUserId: UuidSchema.parse(targetUserId),
      ipAddress: extractClientIp(req),
    });
    return { status: "revoked" };
  }

  @Post("workspaces/:wsId/channels")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async createChannel(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateChannelSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu kênh không hợp lệ",
      });
    }
    return this.workspaceService.createChannel({
      workspaceId: UuidSchema.parse(wsId),
      actorUserId: req.auth!.sub,
      name: parsed.data.name,
      type: parsed.data.type,
    });
  }

  @Get("workspaces/:wsId/channels")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async listChannels(@Param("wsId") wsId: string, @Req() req: AuthenticatedRequest) {
    const channels = await this.workspaceService.listVisibleChannels(
      UuidSchema.parse(wsId),
      req.auth!.sub,
      req.auth!.role!,
    );
    return { channels };
  }

  @Get("workspaces/:wsId/channels/:channelId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getChannel(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.getChannelForUser(
      UuidSchema.parse(wsId),
      UuidSchema.parse(channelId),
      req.auth!.sub,
      req.auth!.role!,
    );
  }

  @Get("workspaces/:wsId/search")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async searchPlaceholder(
    @Param("wsId") wsId: string,
    @Query("q") q: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.searchResourcesPlaceholder(
      UuidSchema.parse(wsId),
      req.auth!.sub,
      req.auth!.role!,
      q ?? "",
    );
  }

  @Get("workspaces/:wsId/wiki/pages/:pageId/backlinks")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async backlinksPlaceholder(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.workspaceService.backlinksPlaceholder(
      UuidSchema.parse(wsId),
      req.auth!.sub,
      req.auth!.role!,
      UuidSchema.parse(pageId),
    );
  }
}
