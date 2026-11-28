import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  ChannelMemberAddSchema,
  CreateDmSchema,
  ErrorCode,
  SendMessageSchema,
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
    });
  }
}
