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
import {
  ErrorCode,
  SendMessageSchema,
  UuidSchema,
  WorkspaceRoleSchema,
  type WorkspaceRole,
} from "@nexushub/shared";
import { ChatService } from "./chat.service.js";

export function resolveInternalApiSecret(): string {
  const secret = process.env.INTERNAL_API_SECRET;
  if (secret && secret.length >= 16) return secret;
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "development" || nodeEnv === "test") {
    return "nexushub_dev_internal_api_secret_key";
  }
  throw new Error("INTERNAL_API_SECRET (min 16 chars) is required outside development/test");
}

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

@Controller("internal/v1/chat")
export class InternalChatController {
  constructor(@Inject(ChatService) private readonly chatService: ChatService) {}

  @Post("messages")
  @HttpCode(200)
  async sendMessageInternal(
    @Headers("x-internal-secret") secret: string | undefined,
    @Body()
    body: {
      workspaceId?: string;
      channelId?: string;
      senderId?: string;
      senderRole?: WorkspaceRole;
      content?: string;
      clientMessageId?: string;
      parentMessageId?: string;
      alsoSendToChannel?: boolean;
      mentionedUserIds?: string[];
      mentionChannel?: boolean;
    },
  ) {
    assertInternalSecret(secret);
    const workspaceId = UuidSchema.parse(body.workspaceId);
    const channelId = UuidSchema.parse(body.channelId);
    const senderId = UuidSchema.parse(body.senderId);
    const senderRole = WorkspaceRoleSchema.parse(body.senderRole);
    const parsed = SendMessageSchema.safeParse({
      content: body.content,
      clientMessageId: body.clientMessageId,
      parentMessageId: body.parentMessageId,
      alsoSendToChannel: body.alsoSendToChannel,
      mentionedUserIds: body.mentionedUserIds,
      mentionChannel: body.mentionChannel,
    });
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Invalid message payload",
      });
    }
    return this.chatService.sendMessage({
      workspaceId,
      channelId,
      senderId,
      senderRole,
      content: parsed.data.content,
      clientMessageId: parsed.data.clientMessageId,
      parentMessageId: parsed.data.parentMessageId,
      alsoSendToChannel: parsed.data.alsoSendToChannel,
      mentionedUserIds: parsed.data.mentionedUserIds,
      mentionChannel: parsed.data.mentionChannel,
    });
  }

  @Get("messages/:messageId")
  async getMessageInternal(
    @Headers("x-internal-secret") secret: string | undefined,
    @Param("messageId") messageId: string,
    @Query("workspaceId") workspaceId: string | undefined,
  ) {
    assertInternalSecret(secret);
    return this.chatService.getMessageByIdInternal(
      UuidSchema.parse(workspaceId),
      UuidSchema.parse(messageId),
    );
  }

  @Post("messages/batch-range")
  @HttpCode(200)
  async getMessagesBatchRangeInternal(
    @Headers("x-internal-secret") secret: string | undefined,
    @Body()
    body: {
      workspaceId?: string;
      channelId?: string;
      minSeq?: number;
      maxSeq?: number;
    },
  ) {
    assertInternalSecret(secret);
    const workspaceId = UuidSchema.parse(body.workspaceId);
    const channelId = UuidSchema.parse(body.channelId);
    const minSeq = Number(body.minSeq);
    const maxSeq = Number(body.maxSeq);
    if (!Number.isInteger(minSeq) || !Number.isInteger(maxSeq) || minSeq < 1 || maxSeq < minSeq) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Dải seq batch-range không hợp lệ",
      });
    }
    const items = await this.chatService.getMessagesByRangeInternal(
      workspaceId,
      channelId,
      minSeq,
      maxSeq,
    );
    return { items };
  }

  @Get("channels/:channelId/access")
  async checkChannelAccess(
    @Headers("x-internal-secret") secret: string | undefined,
    @Param("channelId") channelId: string,
    @Query("workspaceId") workspaceId: string | undefined,
    @Query("userId") userId: string | undefined,
    @Query("role") roleRaw: string | undefined,
  ) {
    assertInternalSecret(secret);
    return this.chatService.checkChannelAccessInternal({
      workspaceId: UuidSchema.parse(workspaceId),
      channelId: UuidSchema.parse(channelId),
      userId: UuidSchema.parse(userId),
      role: WorkspaceRoleSchema.parse(roleRaw),
    });
  }

  @Post("seq-snapshot")
  @HttpCode(200)
  async seqSnapshot(
    @Headers("x-internal-secret") secret: string | undefined,
    @Body() body: { workspaceId?: string; channelIds?: string[] },
  ) {
    assertInternalSecret(secret);
    const wsId = UuidSchema.parse(body.workspaceId);
    const channelIds = Array.isArray(body.channelIds)
      ? body.channelIds.map((id) => UuidSchema.parse(id))
      : [];
    const channelSeqs = await this.chatService.getChannelSeqSnapshotInternal(wsId, channelIds);
    return { channelSeqs };
  }

  @Post("subscriptions/revalidate")
  @HttpCode(200)
  async revalidateSubscriptions(
    @Headers("x-internal-secret") secret: string | undefined,
    @Body()
    body: {
      workspaceId?: string;
      checks?: Array<{ userId?: string; channelIds?: string[] }>;
    },
  ) {
    assertInternalSecret(secret);
    const wsId = UuidSchema.parse(body.workspaceId);
    const checks = Array.isArray(body.checks)
      ? body.checks.map((c) => ({
          userId: UuidSchema.parse(c.userId),
          channelIds: Array.isArray(c.channelIds)
            ? c.channelIds.map((ch) => UuidSchema.parse(ch))
            : [],
        }))
      : [];
    return this.chatService.revalidateSubscriptionsInternal(wsId, checks);
  }
}
