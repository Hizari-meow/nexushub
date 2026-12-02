import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  CreateWikiPageSchema,
  CreateWikiSpaceSchema,
  ErrorCode,
  MoveWikiPageSchema,
  SetWikiLinksSchema,
  SetWikiSpaceMemberSchema,
  TransferWikiOwnershipSchema,
  UpdateWikiPageSchema,
  UpdateWikiSpaceSchema,
  UuidSchema,
} from "@nexushub/shared";
import { AuthGuard, Roles, RolesGuard, type AuthenticatedRequest } from "../auth/auth.guards.js";
import { WikiService } from "./wiki.service.js";

function extractClientIp(req: AuthenticatedRequest): string {
  return req.ip ?? req.socket?.remoteAddress ?? "127.0.0.1";
}

@Controller("api/v1")
@UseGuards(AuthGuard, RolesGuard)
export class WikiController {
  constructor(@Inject(WikiService) private readonly wikiService: WikiService) {}

  @Get("workspaces/:wsId/wiki/spaces")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async listSpaces(@Param("wsId") wsId: string, @Req() req: AuthenticatedRequest) {
    return {
      items: await this.wikiService.listSpaces({
        workspaceId: UuidSchema.parse(wsId),
        userId: req.auth!.sub,
        wsRole: req.auth!.role!,
      }),
    };
  }

  @Post("workspaces/:wsId/wiki/spaces")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async createSpace(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateWikiSpaceSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu không gian wiki không hợp lệ",
      });
    }
    return this.wikiService.createSpace({
      workspaceId: UuidSchema.parse(wsId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      name: parsed.data.name,
      slug: parsed.data.slug,
      description: parsed.data.description,
      aclMode: parsed.data.aclMode,
      verifyIntervalDays: parsed.data.verifyIntervalDays,
      ipAddress: extractClientIp(req),
    });
  }

  @Patch("workspaces/:wsId/wiki/spaces/:spaceId")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async updateSpace(
    @Param("wsId") wsId: string,
    @Param("spaceId") spaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = UpdateWikiSpaceSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Cấu hình không gian wiki không hợp lệ",
      });
    }
    return this.wikiService.updateSpace({
      workspaceId: UuidSchema.parse(wsId),
      spaceId: UuidSchema.parse(spaceId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      name: parsed.data.name,
      description: parsed.data.description,
      aclMode: parsed.data.aclMode,
      verifyIntervalDays: parsed.data.verifyIntervalDays,
    });
  }

  @Get("workspaces/:wsId/wiki/spaces/:spaceId/members")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async listSpaceMembers(
    @Param("wsId") wsId: string,
    @Param("spaceId") spaceId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return {
      items: await this.wikiService.listSpaceMembers({
        workspaceId: UuidSchema.parse(wsId),
        spaceId: UuidSchema.parse(spaceId),
        userId: req.auth!.sub,
        wsRole: req.auth!.role!,
      }),
    };
  }

  @Put("workspaces/:wsId/wiki/spaces/:spaceId/members")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async setSpaceMember(
    @Param("wsId") wsId: string,
    @Param("spaceId") spaceId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = SetWikiSpaceMemberSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu thành viên không gian wiki không hợp lệ",
      });
    }
    return this.wikiService.setSpaceMember({
      workspaceId: UuidSchema.parse(wsId),
      spaceId: UuidSchema.parse(spaceId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      targetUserId: parsed.data.userId,
      role: parsed.data.role,
      ipAddress: extractClientIp(req),
    });
  }

  @Delete("workspaces/:wsId/wiki/spaces/:spaceId/members/:userId")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async removeSpaceMember(
    @Param("wsId") wsId: string,
    @Param("spaceId") spaceId: string,
    @Param("userId") targetUserId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.removeSpaceMember({
      workspaceId: UuidSchema.parse(wsId),
      spaceId: UuidSchema.parse(spaceId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      targetUserId: UuidSchema.parse(targetUserId),
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId/wiki/spaces/:spaceId/tree")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getSpaceTree(
    @Param("wsId") wsId: string,
    @Param("spaceId") spaceId: string,
    @Query("includeArchived") includeArchived: string | undefined,
    @Query("parentId") parentId: string | undefined,
    @Query("limit") limitRaw: string | undefined,
    @Query("offset") offsetRaw: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsedParent =
      parentId === "root" ? "root" : parentId ? UuidSchema.parse(parentId) : undefined;
    const parsedLimit =
      limitRaw !== undefined && limitRaw !== ""
        ? Math.max(1, Math.min(1000, Number.parseInt(limitRaw, 10) || 200))
        : 200;
    const parsedOffset =
      offsetRaw !== undefined && offsetRaw !== ""
        ? Math.max(0, Number.parseInt(offsetRaw, 10) || 0)
        : 0;

    return this.wikiService.getSpaceTree({
      workspaceId: UuidSchema.parse(wsId),
      spaceId: UuidSchema.parse(spaceId),
      userId: req.auth!.sub,
      wsRole: req.auth!.role!,
      includeArchived: includeArchived === "true",
      parentId: parsedParent,
      limit: parsedLimit,
      offset: parsedOffset,
    });
  }

  @Post("workspaces/:wsId/wiki/pages")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async createPage(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateWikiPageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu trang wiki không hợp lệ",
      });
    }
    return this.wikiService.createPage({
      workspaceId: UuidSchema.parse(wsId),
      spaceId: parsed.data.spaceId,
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      title: parsed.data.title,
      parentDocumentId: parsed.data.parentDocumentId ?? null,
      status: parsed.data.status,
      ownerId: parsed.data.ownerId,
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId/wiki/verification-queue")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getVerificationQueue(
    @Param("wsId") wsId: string,
    @Query("scope") scope: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.getVerificationQueue({
      workspaceId: UuidSchema.parse(wsId),
      userId: req.auth!.sub,
      wsRole: req.auth!.role!,
      scope: scope === "all" ? "all" : "mine",
    });
  }

  @Get("workspaces/:wsId/wiki/owner-transfer-suggestions")
  @Roles("OWNER", "ADMIN")
  async getOwnerTransferSuggestions(
    @Param("wsId") wsId: string,
    @Query("fromUserId") fromUserId: string,
  ) {
    return this.wikiService.getOwnerTransferSuggestions({
      workspaceId: UuidSchema.parse(wsId),
      fromUserId: UuidSchema.parse(fromUserId),
    });
  }

  @Post("workspaces/:wsId/wiki/transfer-ownership")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN")
  async transferOwnership(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = TransferWikiOwnershipSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu chuyển quyền sở hữu wiki không hợp lệ",
      });
    }
    return this.wikiService.transferOwnership({
      workspaceId: UuidSchema.parse(wsId),
      actorUserId: req.auth!.sub,
      fromUserId: parsed.data.fromUserId,
      toUserId: parsed.data.toUserId,
      pageIds: parsed.data.pageIds,
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId/wiki/pages/:pageId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getPage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.getPage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      userId: req.auth!.sub,
      wsRole: req.auth!.role!,
    });
  }

  @Patch("workspaces/:wsId/wiki/pages/:pageId")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async updatePage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = UpdateWikiPageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu cập nhật trang wiki không hợp lệ",
      });
    }
    return this.wikiService.updatePage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      title: parsed.data.title,
      ownerId: parsed.data.ownerId,
      aclMode: parsed.data.aclMode,
      defaultRole: parsed.data.defaultRole,
      ipAddress: extractClientIp(req),
    });
  }

  @Patch("workspaces/:wsId/wiki/pages/:pageId/move")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async movePage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = MoveWikiPageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu di chuyển trang wiki không hợp lệ",
      });
    }
    return this.wikiService.movePage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      parentDocumentId: parsed.data.parentDocumentId,
      sortOrder: parsed.data.sortOrder,
    });
  }

  @Post("workspaces/:wsId/wiki/pages/:pageId/publish")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async publishPage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.publishPage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      ipAddress: extractClientIp(req),
    });
  }

  @Post("workspaces/:wsId/wiki/pages/:pageId/verify")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async verifyPage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.verifyPage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      ipAddress: extractClientIp(req),
    });
  }

  @Post("workspaces/:wsId/wiki/pages/:pageId/archive")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async archivePage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.archivePage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      ipAddress: extractClientIp(req),
    });
  }

  @Post("workspaces/:wsId/wiki/pages/:pageId/unarchive")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async unarchivePage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.unarchivePage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      ipAddress: extractClientIp(req),
    });
  }

  @Delete("workspaces/:wsId/wiki/pages/:pageId")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async deletePage(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Query("reparentChildren") reparentChildren: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.deletePage({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      reparentChildren: reparentChildren !== "false",
      ipAddress: extractClientIp(req),
    });
  }

  @Put("workspaces/:wsId/wiki/pages/:pageId/links")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async setExplicitLinks(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = SetWikiLinksSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Danh sách liên kết wiki không hợp lệ",
      });
    }
    return this.wikiService.setExplicitPageLinks({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      actorUserId: req.auth!.sub,
      wsRole: req.auth!.role!,
      targetDocumentIds: parsed.data.targetDocumentIds,
    });
  }

  @Get("workspaces/:wsId/wiki/pages/:pageId/backlinks")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getBacklinks(
    @Param("wsId") wsId: string,
    @Param("pageId") pageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.wikiService.getBacklinks({
      workspaceId: UuidSchema.parse(wsId),
      pageId: UuidSchema.parse(pageId),
      userId: req.auth!.sub,
      wsRole: req.auth!.role!,
    });
  }
}
