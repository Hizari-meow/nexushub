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
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  ChannelMemberAddSchema,
  CreateDmSchema,
  EditMessageSchema,
  ErrorCode,
  MuteChannelSchema,
  SendMessageSchema,
  ToggleReactionSchema,
  UpdateReadCursorSchema,
  UuidSchema,
} from "@nexushub/shared";
import { AuthGuard, Roles, RolesGuard, type AuthenticatedRequest } from "../auth/auth.guards.js";
import { ChatService } from "./chat.service.js";

function extractClientIp(req: AuthenticatedRequest): string {
  return req.ip ?? req.socket?.remoteAddress ?? "127.0.0.1";
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: "Tham số seq không hợp lệ",
    });
  }
  return parsed;
}

@Controller("api/v1")
@UseGuards(AuthGuard, RolesGuard)
export class ChatController {
  constructor(@Inject(ChatService) private readonly chatService: ChatService) {}

  @Post("workspaces/:wsId/dms")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async createDm(
    @Param("wsId") wsId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = CreateDmSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "targetUserId không hợp lệ",
      });
    }
    return this.chatService.createOrGetDm({
      workspaceId: UuidSchema.parse(wsId),
      actorUserId: req.auth!.sub,
      targetUserId: parsed.data.targetUserId,
    });
  }

  @Post("workspaces/:wsId/channels/:channelId/join")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER")
  async joinPublicChannel(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.chatService.joinPublicChannel({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      userId: req.auth!.sub,
    });
  }

  @Post("workspaces/:wsId/channels/:channelId/members")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async addMember(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = ChannelMemberAddSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "userId không hợp lệ",
      });
    }
    return this.chatService.addChannelMember({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      actorUserId: req.auth!.sub,
      actorRole: req.auth!.role!,
      targetUserId: parsed.data.userId,
    });
  }

  @Delete("workspaces/:wsId/channels/:channelId/members/:userId")
  @Roles("OWNER", "ADMIN", "MEMBER")
  async removeMember(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Param("userId") targetUserId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.chatService.removeChannelMember({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      actorUserId: req.auth!.sub,
      actorRole: req.auth!.role!,
      targetUserId: UuidSchema.parse(targetUserId),
      ipAddress: extractClientIp(req),
    });
  }

  @Get("workspaces/:wsId/channels/:channelId/messages")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getMessages(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Query("beforeSeq") beforeSeqRaw: string | undefined,
    @Query("afterSeq") afterSeqRaw: string | undefined,
    @Query("limit") limitRaw: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const limitNum = limitRaw ? Number(limitRaw) : 50;
    const limit = Number.isInteger(limitNum) && limitNum >= 1 && limitNum <= 100 ? limitNum : 50;
    return this.chatService.getMessages({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
      beforeSeq: parseOptionalInt(beforeSeqRaw),
      afterSeq: parseOptionalInt(afterSeqRaw),
      limit,
    });
  }

  @Post("workspaces/:wsId/channels/:channelId/messages")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async sendMessage(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = SendMessageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Nội dung tin nhắn hoặc clientMessageId không hợp lệ",
      });
    }
    return this.chatService.sendMessage({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      senderId: req.auth!.sub,
      senderRole: req.auth!.role!,
      content: parsed.data.content,
      clientMessageId: parsed.data.clientMessageId,
      parentMessageId: parsed.data.parentMessageId,
      alsoSendToChannel: parsed.data.alsoSendToChannel,
      mentionedUserIds: parsed.data.mentionedUserIds,
      mentionChannel: parsed.data.mentionChannel,
    });
  }

  @Patch("workspaces/:wsId/channels/:channelId/messages/:messageId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async editMessage(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Param("messageId") messageId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = EditMessageSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Nội dung chỉnh sửa không hợp lệ",
      });
    }
    return this.chatService.editMessage({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      messageId: UuidSchema.parse(messageId),
      actorUserId: req.auth!.sub,
      actorRole: req.auth!.role!,
      content: parsed.data.content,
    });
  }

  @Delete("workspaces/:wsId/channels/:channelId/messages/:messageId")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async deleteMessage(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Param("messageId") messageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.chatService.deleteMessage({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      messageId: UuidSchema.parse(messageId),
      actorUserId: req.auth!.sub,
      actorRole: req.auth!.role!,
    });
  }

  @Post("workspaces/:wsId/channels/:channelId/messages/:messageId/reactions")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async addReaction(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Param("messageId") messageId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = ToggleReactionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Emoji không hợp lệ",
      });
    }
    return this.chatService.addReaction({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      messageId: UuidSchema.parse(messageId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
      emoji: parsed.data.emoji,
    });
  }

  @Delete("workspaces/:wsId/channels/:channelId/messages/:messageId/reactions/:emoji")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async removeReaction(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Param("messageId") messageId: string,
    @Param("emoji") emoji: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = ToggleReactionSchema.safeParse({ emoji: decodeURIComponent(emoji) });
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Emoji không hợp lệ",
      });
    }
    return this.chatService.removeReaction({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      messageId: UuidSchema.parse(messageId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
      emoji: parsed.data.emoji,
    });
  }

  @Get("workspaces/:wsId/channels/:channelId/messages/:messageId/replies")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getThreadReplies(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Param("messageId") messageId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.chatService.getThreadReplies({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      parentMessageId: UuidSchema.parse(messageId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
    });
  }

  @Get("workspaces/:wsId/channels/:channelId/members")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async listChannelMembers(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return {
      items: await this.chatService.listChannelMembers({
        workspaceId: UuidSchema.parse(wsId),
        channelId: UuidSchema.parse(channelId),
        userId: req.auth!.sub,
        role: req.auth!.role!,
      }),
    };
  }

  @Get("workspaces/:wsId/channels/:channelId/presence")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getChannelPresence(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.chatService.getChannelPresencePull({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
    });
  }

  @Post("workspaces/:wsId/channels/:channelId/read")
  @HttpCode(200)
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async markChannelRead(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = UpdateReadCursorSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "lastReadSeq không hợp lệ",
      });
    }
    return this.chatService.markChannelRead({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
      lastReadSeq: parsed.data.lastReadSeq,
    });
  }

  @Patch("workspaces/:wsId/channels/:channelId/mute")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async setChannelMute(
    @Param("wsId") wsId: string,
    @Param("channelId") channelId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = MuteChannelSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "isMuted không hợp lệ",
      });
    }
    return this.chatService.setChannelMute({
      workspaceId: UuidSchema.parse(wsId),
      channelId: UuidSchema.parse(channelId),
      userId: req.auth!.sub,
      role: req.auth!.role!,
      isMuted: parsed.data.isMuted,
    });
  }

  @Get("workspaces/:wsId/unread-summary")
  @Roles("OWNER", "ADMIN", "MEMBER", "GUEST")
  async getUnreadSummary(@Param("wsId") wsId: string, @Req() req: AuthenticatedRequest) {
    return {
      items: await this.chatService.getUnreadSummary({
        workspaceId: UuidSchema.parse(wsId),
        userId: req.auth!.sub,
        role: req.auth!.role!,
      }),
    };
  }
}
