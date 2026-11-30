import crypto from "node:crypto";
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import { ErrorCode, UuidSchema, WorkspaceRoleSchema } from "@nexushub/shared";
import { resolveInternalApiSecret } from "../chat/internal-chat.controller.js";
import { DocsService } from "./docs.service.js";

function assertInternalSecret(provided: string | undefined): void {
  const expected = resolveInternalApiSecret();
  const bufA = crypto
    .createHash("sha256")
    .update(provided ?? "", "utf8")
    .digest();
  const bufB = crypto.createHash("sha256").update(expected, "utf8").digest();
  if (!provided || !crypto.timingSafeEqual(bufA, bufB)) {
    throw new ForbiddenException({
      code: ErrorCode.FORBIDDEN,
      message: "Invalid internal service credential",
    });
  }
}

@Controller("internal/v1/docs")
export class InternalDocsController {
  constructor(@Inject(DocsService) private readonly docsService: DocsService) {}

  @Get(":docId/acl")
  async checkAcl(
    @Headers("x-internal-secret") secret: string | undefined,
    @Param("docId") docId: string,
    @Query("workspaceId") workspaceId: string | undefined,
    @Query("userId") userId: string | undefined,
    @Query("wsRole") wsRoleRaw: string | undefined,
  ) {
    assertInternalSecret(secret);
    const parsedWsRole = wsRoleRaw ? WorkspaceRoleSchema.safeParse(wsRoleRaw) : null;
    return this.docsService.checkDocAccessInternal({
      workspaceId: UuidSchema.parse(workspaceId),
      docId: UuidSchema.parse(docId),
      userId: UuidSchema.parse(userId),
      ...(parsedWsRole?.success ? { wsRole: parsedWsRole.data } : {}),
    });
  }

  @Get(":docId/state")
  async getDocState(
    @Headers("x-internal-secret") secret: string | undefined,
    @Param("docId") docId: string,
    @Query("workspaceId") workspaceId: string | undefined,
  ) {
    assertInternalSecret(secret);
    return this.docsService.getDocStateInternal(
      UuidSchema.parse(workspaceId),
      UuidSchema.parse(docId),
    );
  }

  @Post(":docId/yjs-updates")
  @HttpCode(200)
  async appendYjsUpdates(
    @Headers("x-internal-secret") secret: string | undefined,
    @Param("docId") docId: string,
    @Body() body: { workspaceId?: string; updateBase64?: string; userId?: string },
  ) {
    assertInternalSecret(secret);
    if (!body.updateBase64) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Thiếu updateBase64",
      });
    }
    return this.docsService.appendYjsUpdateInternal({
      workspaceId: UuidSchema.parse(body.workspaceId),
      docId: UuidSchema.parse(docId),
      updateBase64: body.updateBase64,
      ...(body.userId ? { userId: UuidSchema.parse(body.userId) } : {}),
    });
  }

  @Post("subscriptions/revalidate")
  @HttpCode(200)
  async revalidateSubscriptions(
    @Headers("x-internal-secret") secret: string | undefined,
    @Body()
    body: {
      workspaceId?: string;
      checks?: Array<{ userId: string; docIds: string[] }>;
    },
  ) {
    assertInternalSecret(secret);
    const workspaceId = UuidSchema.parse(body.workspaceId);
    const checks = (body.checks ?? []).map((c) => ({
      userId: UuidSchema.parse(c.userId),
      docIds: (c.docIds ?? []).map((id) => UuidSchema.parse(id)),
    }));
    return this.docsService.revalidateDocSubscriptionsInternal(workspaceId, checks);
  }
}
