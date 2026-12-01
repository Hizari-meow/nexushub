import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  CreateDocumentSchema,
  CreateNamedVersionSchema,
  ErrorCode,
  SetDocAclSchema,
  UpdateDocSettingsSchema,
  UuidSchema,
} from "@nexushub/shared";
import { AuthGuard, Roles, RolesGuard, type AuthenticatedRequest } from "../auth/auth.guards.js";
import { DocsService } from "./docs.service.js";

function extractClientIp(req: AuthenticatedRequest): string {
  return req.ip ?? req.socket?.remoteAddress ?? "127.0.0.1";
}

@Controller("api/v1")
@UseGuards(AuthGuard, RolesGuard)
export class DocsController {
  constructor(@Inject(DocsService) private readonly docsService: DocsService) {}

  @Get("workspaces/:wsId/docs")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async listDocs(@Param("wsId") wsId: string, @Req() req: AuthenticatedRequest) {
    return {
      items: await this.docsService.listDocs({
        workspaceId: UuidSchema.parse(wsId),
        userId: req.auth!.sub,
        wsRole: req.auth!.role!,
      }),
    };
  }

  @Post("workspaces/:wsId/docs")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async createDoc(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateDocumentSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Tiêu đề hoặc cấu hình quyền tài liệu không hợp lệ",
      });
    }
    return this.docsService.createDoc({
      workspaceId: UuidSchema.parse(wsId),
      ownerId: req.auth!.sub,
      title: parsed.data.title,
      aclMode: parsed.data.aclMode,
      defaultRole: parsed.data.defaultRole,
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId/docs/:docId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getDoc(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.docsService.getDoc({
      workspaceId: UuidSchema.parse(wsId),
      docId: UuidSchema.parse(docId),
      userId: req.auth!.sub,
      wsRole: req.auth!.role!,
    });
  }

  @Patch("workspaces/:wsId/docs/:docId")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async updateDocSettings(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = UpdateDocSettingsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Cài đặt tài liệu không hợp lệ",
      });
    }
    return this.docsService.updateDocSettings({
      workspaceId: UuidSchema.parse(wsId),
      docId: UuidSchema.parse(docId),
      actorUserId: req.auth!.sub,
      actorWsRole: req.auth!.role!,
      title: parsed.data.title,
      aclMode: parsed.data.aclMode,
      defaultRole: parsed.data.defaultRole,
    });
  }

  @Put("workspaces/:wsId/docs/:docId/acls")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async setDocAcl(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = SetDocAclSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dữ liệu phân quyền tài liệu không hợp lệ",
      });
    }
    return this.docsService.setDocAcl({
      workspaceId: UuidSchema.parse(wsId),
      docId: UuidSchema.parse(docId),
      actorUserId: req.auth!.sub,
      actorWsRole: req.auth!.role!,
      targetUserId: parsed.data.userId,
      role: parsed.data.role,
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId/docs/:docId/versions")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async listNamedVersions(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return {
      items: await this.docsService.listNamedVersions({
        workspaceId: UuidSchema.parse(wsId),
        docId: UuidSchema.parse(docId),
        userId: req.auth!.sub,
        wsRole: req.auth!.role!,
      }),
    };
  }

  @Get("workspaces/:wsId/docs/:docId/versions/:versionId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getNamedVersionPreview(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Param("versionId") versionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.docsService.getNamedVersionPreview({
      workspaceId: UuidSchema.parse(wsId),
      docId: UuidSchema.parse(docId),
      versionId: UuidSchema.parse(versionId),
      userId: req.auth!.sub,
      wsRole: req.auth!.role!,
    });
  }

  @Post("workspaces/:wsId/docs/:docId/versions")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async createNamedVersion(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateNamedVersionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Tên phiên bản không hợp lệ",
      });
    }
    return this.docsService.createNamedVersion({
      workspaceId: UuidSchema.parse(wsId),
      docId: UuidSchema.parse(docId),
      actorUserId: req.auth!.sub,
      actorWsRole: req.auth!.role!,
      name: parsed.data.name,
    });
  }

  @Post("workspaces/:wsId/docs/:docId/versions/:versionId/restore")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async restoreNamedVersion(
    @Param("wsId") wsId: string,
    @Param("docId") docId: string,
    @Param("versionId") versionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.docsService.restoreNamedVersion({
      workspaceId: UuidSchema.parse(wsId),
      docId: UuidSchema.parse(docId),
      versionId: UuidSchema.parse(versionId),
      actorUserId: req.auth!.sub,
      actorWsRole: req.auth!.role!,
    });
  }
}
