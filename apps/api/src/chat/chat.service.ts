import crypto from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import type { Redis } from "ioredis";
import { getActiveTraceParent } from "@nexushub/observability";
import {
  ErrorCode,
  LARGE_CHANNEL_THRESHOLD,
  MAX_CHANNEL_MEMBERS,
  OUTBOX_WAKEUP_CHANNEL,
  type ChatMessageItem,
  type ChatReactionSummary,
  type UnreadChannelSummaryItem,
  type WorkspaceRole,
} from "@nexushub/shared";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { DatabaseService } from "../database/database.service.js";
import { API_REDIS } from "../health/health.constants.js";

export interface SendMessageResult {
  status: "CREATED" | "DUPLICATE";
  messageId: string;
  seq: number;
  createdAt: string;
}

interface RawMessageRow {
  id: string;
  workspace_id: string;
  channel_id: string;
  seq: string;
  client_message_id: string;
  sender_id: string;
  sender_display_name: string;
  content: string;
  parent_message_id: string | null;
  also_send_to_channel: boolean;
  reply_count: number;
  mention_channel: boolean;
  edited_at: Date | null;
  edit_version: number;
  reaction_version: number;
  deleted_at: Date | null;
  created_at: Date;
}

const MESSAGE_SELECT_COLS = `
  m.id, m.workspace_id, m.channel_id, m.seq::text AS seq, m.client_message_id,
  m.sender_id, u.display_name AS sender_display_name, m.content,
  m.parent_message_id, m.also_send_to_channel, m.reply_count, m.mention_channel,
  m.edited_at, m.edit_version, m.reaction_version, m.deleted_at, m.created_at
`;

@Injectable()
export class ChatService {
  private readonly fallbackRateLimiter: RateLimitService;

  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(API_REDIS) private readonly redis: Redis,
    @Optional() @Inject(RateLimitService) rateLimitService?: RateLimitService,
  ) {
    this.fallbackRateLimiter = rateLimitService ?? new RateLimitService(redis);
  }

  private async lookupIdempotency(
    workspaceId: string,
    channelId: string,
    senderId: string,
    clientMessageId: string,
  ): Promise<{ messageId: string; seq: number; createdAt: string } | null> {
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const res = await client.query<{
        message_id: string;
        seq: string;
        created_at: Date;
      }>(
        `SELECT message_id, seq::text AS seq, created_at
         FROM message_idempotency_keys
         WHERE workspace_id = $1 AND channel_id = $2 AND sender_id = $3 AND client_message_id = $4
         LIMIT 1`,
        [workspaceId, channelId, senderId, clientMessageId],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        messageId: row.message_id,
        seq: Number(row.seq),
        createdAt: row.created_at.toISOString(),
      };
    });
  }

  private async hydrateMessages(
    client: PoolClient,
    workspaceId: string,
    rows: RawMessageRow[],
  ): Promise<ChatMessageItem[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);

    const [reactRes, mentionRes] = await Promise.all([
      client.query<{ message_id: string; emoji: string; user_id: string }>(
        `SELECT message_id, emoji, user_id
         FROM message_reactions
         WHERE workspace_id = $1 AND message_id = ANY($2::uuid[])
         ORDER BY created_at ASC`,
        [workspaceId, ids],
      ),
      client.query<{ message_id: string; mentioned_user_id: string }>(
        `SELECT message_id, mentioned_user_id
         FROM message_mentions
         WHERE workspace_id = $1 AND message_id = ANY($2::uuid[])`,
        [workspaceId, ids],
      ),
    ]);

    const reactionsByMsg = new Map<string, Map<string, string[]>>();
    for (const r of reactRes.rows) {
      let emojiMap = reactionsByMsg.get(r.message_id);
      if (!emojiMap) {
        emojiMap = new Map<string, string[]>();
        reactionsByMsg.set(r.message_id, emojiMap);
      }
      const list = emojiMap.get(r.emoji) ?? [];
      list.push(r.user_id);
      emojiMap.set(r.emoji, list);
    }

    const mentionsByMsg = new Map<string, string[]>();
    for (const m of mentionRes.rows) {
      const list = mentionsByMsg.get(m.message_id) ?? [];
      list.push(m.mentioned_user_id);
      mentionsByMsg.set(m.message_id, list);
    }

    return rows.map((r) => {
      const emojiMap = reactionsByMsg.get(r.id);
      const reactions: ChatReactionSummary[] = emojiMap
        ? Array.from(emojiMap.entries()).map(([emoji, userIds]) => ({
            emoji,
            count: userIds.length,
            userIds,
          }))
        : [];
      const isDeleted = Boolean(r.deleted_at);
      return {
        id: r.id,
        workspaceId: r.workspace_id,
        channelId: r.channel_id,
        seq: Number(r.seq),
        clientMessageId: r.client_message_id,
        senderId: r.sender_id,
        senderDisplayName: r.sender_display_name,
        content: isDeleted ? "" : r.content,
        parentMessageId: r.parent_message_id,
        alsoSendToChannel: r.also_send_to_channel,
        replyCount: Number(r.reply_count ?? 0),
        mentionChannel: isDeleted ? false : r.mention_channel,
        mentionedUserIds: isDeleted ? [] : (mentionsByMsg.get(r.id) ?? []),
        reactions: isDeleted ? [] : reactions,
        editedAt: r.edited_at ? r.edited_at.toISOString() : null,
        editVersion: Number(r.edit_version ?? 0),
        reactionVersion: Number(r.reaction_version ?? 0),
        deletedAt: r.deleted_at ? r.deleted_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      };
    });
  }

  /**
   * Lưu-trước-phát-sau với độ phức tạp câu lệnh SQL hằng số O(1) theo cỡ kênh (NFR-03):
   * 0. Rate limit theo cặp (channel, user) trên Redis trước khi chạm transaction DB
   * 1. Kiểm tra thành viên kênh (+ guest_resource_grants nếu GUEST)
   * 2. Kiểm tra idempotency theo client_message_id (DUPLICATE trả ack cũ, không ghi outbox/wakeup)
   * 3. Nếu có parentMessageId hoặc mentions, kiểm tra quyền/thành viên trước khi khoá channel_sequences
   * 4. Gộp CTE nguyên tử: UPDATE channel_sequences -> INSERT idempotency/messages/mentions -> UPDATE parent reply_count -> INSERT outbox_events
   * 5. Sau COMMIT phát tín hiệu nhẹ outbox:wakeup qua Redis Pub/Sub (Mode 1, ADR-0006)
   */
  async sendMessage(input: {
    workspaceId: string;
    channelId: string;
    senderId: string;
    senderRole: WorkspaceRole;
    content: string;
    clientMessageId: string;
    parentMessageId?: string;
    alsoSendToChannel?: boolean;
    mentionedUserIds?: string[];
    mentionChannel?: boolean;
  }): Promise<SendMessageResult> {
    const rateMax = Number(process.env.CHAT_RATE_LIMIT_MAX ?? 10);
    const rateWindowSec = Number(process.env.CHAT_RATE_LIMIT_WINDOW_SEC ?? 5);
    const rateKey = `ratelimit:chat:send:${input.workspaceId}:${input.channelId}:${input.senderId}`;
    const rl = await this.fallbackRateLimiter.consumeFixedWindow({
      key: rateKey,
      max: rateMax,
      windowSec: rateWindowSec,
      degradedMax: Math.min(rateMax, Math.max(3, Math.floor(rateMax / 2))),
    });
    if (!rl.allowed) {
      throw new HttpException(
        {
          code: ErrorCode.RATE_LIMITED,
          message: `Bạn gửi tin nhắn quá nhanh (tối đa ${rl.limit} tin/${rateWindowSec}s trong kênh này)`,
          retryAfterSeconds: rl.retryAfterSeconds,
          degraded: rl.degraded,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const newMessageId = crypto.randomUUID();
    const traceParent = getActiveTraceParent();
    const uniqueMentions = Array.from(new Set(input.mentionedUserIds ?? []));
    const mentionChannel = Boolean(input.mentionChannel);
    const alsoSendToChannel = Boolean(input.parentMessageId && input.alsoSendToChannel);

    try {
      const result = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
        const memberRes = await client.query<{ role: string; has_guest_grant: boolean }>(
          `SELECT cm.role,
                  (g.resource_id IS NOT NULL) AS has_guest_grant
           FROM channel_members cm
           LEFT JOIN guest_resource_grants g
             ON g.workspace_id = cm.workspace_id
            AND g.user_id = cm.user_id
            AND g.resource_type = 'CHANNEL'
            AND g.resource_id = cm.channel_id
           WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.user_id = $3
           LIMIT 1`,
          [input.workspaceId, input.channelId, input.senderId],
        );

        const mem = memberRes.rows[0];
        if (!mem || (input.senderRole === "GUEST" && !mem.has_guest_grant)) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "Bạn không phải thành viên của kênh này",
          });
        }

        const existingRes = await client.query<{
          message_id: string;
          seq: string;
          created_at: Date;
        }>(
          `SELECT message_id, seq::text AS seq, created_at
           FROM message_idempotency_keys
           WHERE workspace_id = $1 AND channel_id = $2 AND sender_id = $3 AND client_message_id = $4
           LIMIT 1`,
          [input.workspaceId, input.channelId, input.senderId, input.clientMessageId],
        );
        if (existingRes.rows[0]) {
          return {
            status: "DUPLICATE" as const,
            messageId: existingRes.rows[0].message_id,
            seq: Number(existingRes.rows[0].seq),
            createdAt: existingRes.rows[0].created_at.toISOString(),
          };
        }

        // Chính sách @channel: chỉ ADMIN kênh hoặc OWNER/ADMIN Workspace (cấm MEMBER/GUEST)
        if (mentionChannel) {
          const canMentionAll =
            input.senderRole === "OWNER" || input.senderRole === "ADMIN" || mem.role === "ADMIN";
          if (!canMentionAll) {
            throw new ForbiddenException({
              code: ErrorCode.FORBIDDEN,
              message: "Chỉ Quản trị viên kênh hoặc Admin Workspace mới được dùng @channel",
            });
          }
        }

        // Ràng buộc @user: tất cả người được nhắc phải là thành viên hợp lệ trong kênh
        if (uniqueMentions.length > 0) {
          const validMentionsRes = await client.query<{ cnt: string }>(
            `SELECT count(DISTINCT cm.user_id)::text AS cnt
             FROM channel_members cm
             JOIN workspace_memberships wm
               ON wm.workspace_id = cm.workspace_id AND wm.user_id = cm.user_id
             LEFT JOIN guest_resource_grants g
               ON g.workspace_id = cm.workspace_id
              AND g.user_id = cm.user_id
              AND g.resource_type = 'CHANNEL'
              AND g.resource_id = cm.channel_id
             WHERE cm.workspace_id = $1
               AND cm.channel_id = $2
               AND cm.user_id = ANY($3::uuid[])
               AND wm.status = 'ACTIVE'
               AND (wm.role <> 'GUEST' OR g.resource_id IS NOT NULL)`,
            [input.workspaceId, input.channelId, uniqueMentions],
          );
          if (Number(validMentionsRes.rows[0]?.cnt ?? 0) !== uniqueMentions.length) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Chỉ được @mention thành viên hợp lệ trong kênh",
            });
          }
        }

        if (input.parentMessageId) {
          const parentRes = await client.query<{
            id: string;
            parent_message_id: string | null;
            deleted_at: Date | null;
          }>(
            `SELECT id, parent_message_id, deleted_at
             FROM messages
             WHERE workspace_id = $1 AND channel_id = $2 AND id = $3
             LIMIT 1`,
            [input.workspaceId, input.channelId, input.parentMessageId],
          );
          const parent = parentRes.rows[0];
          if (!parent || parent.deleted_at) {
            throw new NotFoundException({
              code: ErrorCode.NOT_FOUND,
              message: "Không tìm thấy tin nhắn gốc để trả lời thread",
            });
          }
          if (parent.parent_message_id) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Không hỗ trợ lồng thread nhiều tầng",
            });
          }
        }

        const eventType = input.parentMessageId ? "chat.thread_reply" : "chat.message";
        const cteParams: unknown[] = [
          input.workspaceId,
          input.channelId,
          input.senderId,
          input.clientMessageId,
          newMessageId,
          input.content,
          traceParent,
          eventType,
        ];

        let extraParentCte = "";
        let outboxPayloadExpr = `jsonb_build_object('channelId', $2::text, 'messageId', $5::text, 'seq', seq_update.last_seq)`;
        let msgParentExpr = `NULL::uuid`;
        let msgAlsoExpr = `false`;

        if (input.parentMessageId) {
          const parentIdx = cteParams.length + 1;
          const alsoIdx = cteParams.length + 2;
          cteParams.push(input.parentMessageId, alsoSendToChannel);
          extraParentCte = `,
           parent_update AS (
             UPDATE messages
             SET reply_count = reply_count + 1
             WHERE workspace_id = $1 AND id = $${parentIdx}
             RETURNING id
           )`;
          outboxPayloadExpr = `jsonb_build_object('channelId', $2::text, 'messageId', $5::text, 'seq', seq_update.last_seq, 'parentMessageId', $${parentIdx}::text, 'alsoSendToChannel', $${alsoIdx}::boolean)`;
          msgParentExpr = `$${parentIdx}::uuid`;
          msgAlsoExpr = `$${alsoIdx}::boolean`;
        }

        let extraMentionCte = "";
        if (uniqueMentions.length > 0) {
          const mentionsIdx = cteParams.length + 1;
          cteParams.push(uniqueMentions);
          extraMentionCte = `,
           mentions_insert AS (
             INSERT INTO message_mentions (workspace_id, channel_id, message_id, message_created_at, mentioned_user_id, seq)
             SELECT $1, $2, $5, msg_insert.created_at, m_uid, seq_update.last_seq
             FROM seq_update
             CROSS JOIN msg_insert
             CROSS JOIN unnest($${mentionsIdx}::uuid[]) AS m_uid
             ON CONFLICT DO NOTHING
             RETURNING mentioned_user_id
           )`;
        }

        const msgMentionChExpr = mentionChannel ? `true` : `false`;

        // Gộp CTE nguyên tử: lock channel_sequences giữ trong duy nhất 1 round-trip SQL cuối transaction
        const writeRes = await client.query<{ last_seq: string; created_at: Date }>(
          `WITH seq_update AS (
             UPDATE channel_sequences
             SET last_seq = last_seq + 1, last_message_at = now()
             WHERE workspace_id = $1 AND channel_id = $2
             RETURNING last_seq
           ),
           idem_insert AS (
             INSERT INTO message_idempotency_keys (workspace_id, channel_id, sender_id, client_message_id, message_id, seq)
             SELECT $1, $2, $3, $4, $5, seq_update.last_seq
             FROM seq_update
             RETURNING seq
           ),
           msg_insert AS (
             INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content, parent_message_id, also_send_to_channel, mention_channel)
             SELECT $5, $1, $2, seq_update.last_seq, $4, $3, $6, ${msgParentExpr}, ${msgAlsoExpr}, ${msgMentionChExpr}
             FROM seq_update
             RETURNING created_at
           ),
           outbox_insert AS (
             INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
             SELECT $1, 'channel', $2, $8,
                    ${outboxPayloadExpr},
                    $7
             FROM seq_update
             RETURNING id
           )${extraParentCte}${extraMentionCte}
           SELECT su.last_seq::text AS last_seq, mi.created_at
           FROM seq_update su
           CROSS JOIN msg_insert mi
           CROSS JOIN idem_insert ii
           CROSS JOIN outbox_insert oi`,
          cteParams,
        );
        const written = writeRes.rows[0];
        if (!written) {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: "Không tìm thấy kênh chat",
          });
        }

        return {
          status: "CREATED" as const,
          messageId: newMessageId,
          seq: Number(written.last_seq),
          createdAt: written.created_at.toISOString(),
        };
      });

      if (result.status === "CREATED") {
        await this.redis.publish(OUTBOX_WAKEUP_CHANNEL, "1").catch(() => undefined);
      }
      return result;
    } catch (err) {
      // Đua nhiều request trùng client_message_id đồng thời: giao dịch trước đã rollback sạch cả last_seq
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") {
        const dup = await this.lookupIdempotency(
          input.workspaceId,
          input.channelId,
          input.senderId,
          input.clientMessageId,
        );
        if (dup) {
          return {
            status: "DUPLICATE",
            messageId: dup.messageId,
            seq: dup.seq,
            createdAt: dup.createdAt,
          };
        }
      }
      throw err;
    }
  }

  async getMessages(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
    beforeSeq?: number;
    afterSeq?: number;
    limit: number;
  }): Promise<{
    items: ChatMessageItem[];
    hasMore: boolean;
    nextBeforeSeq: number | null;
    channelLastSeq: number;
  }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const accessRes = await client.query<{ role: string; has_guest_grant: boolean }>(
        `SELECT cm.role, (g.resource_id IS NOT NULL) AS has_guest_grant
         FROM channel_members cm
         LEFT JOIN guest_resource_grants g
           ON g.workspace_id = cm.workspace_id
          AND g.user_id = cm.user_id
          AND g.resource_type = 'CHANNEL'
          AND g.resource_id = cm.channel_id
         WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.user_id = $3
         LIMIT 1`,
        [input.workspaceId, input.channelId, input.userId],
      );
      const access = accessRes.rows[0];
      if (!access || (input.role === "GUEST" && !access.has_guest_grant)) {
        if (input.role === "GUEST") {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: "Không tìm thấy tài nguyên",
          });
        }
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không còn quyền đọc lịch sử kênh này",
        });
      }

      const seqRes = await client.query<{ last_seq: string }>(
        `SELECT last_seq::text AS last_seq FROM channel_sequences WHERE workspace_id = $1 AND channel_id = $2 LIMIT 1`,
        [input.workspaceId, input.channelId],
      );
      const channelLastSeq = Number(seqRes.rows[0]?.last_seq ?? 0);

      if (input.afterSeq !== undefined) {
        const res = await client.query<RawMessageRow>(
          `SELECT ${MESSAGE_SELECT_COLS}
           FROM messages m
           JOIN users u ON u.id = m.sender_id
           WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.seq > $3
           ORDER BY m.seq ASC
           LIMIT $4`,
          [input.workspaceId, input.channelId, input.afterSeq, input.limit],
        );
        return {
          items: await this.hydrateMessages(client, input.workspaceId, res.rows),
          hasMore: res.rows.length === input.limit,
          nextBeforeSeq: null,
          channelLastSeq,
        };
      }

      const params: Array<string | number> = [input.workspaceId, input.channelId];
      let beforeClause = "";
      if (input.beforeSeq !== undefined) {
        params.push(input.beforeSeq);
        beforeClause = `AND m.seq < $${params.length}`;
      }
      params.push(input.limit + 1);
      const limitParam = `$${params.length}`;

      const res = await client.query<RawMessageRow>(
        `SELECT ${MESSAGE_SELECT_COLS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.channel_id = $2 ${beforeClause}
         ORDER BY m.seq DESC
         LIMIT ${limitParam}`,
        params,
      );

      const hasMore = res.rows.length > input.limit;
      const sliced = hasMore ? res.rows.slice(0, input.limit) : res.rows;
      const ascItems = await this.hydrateMessages(client, input.workspaceId, sliced.reverse());

      return {
        items: ascItems,
        hasMore,
        nextBeforeSeq: hasMore && ascItems[0] ? ascItems[0].seq : null,
        channelLastSeq,
      };
    });
  }

  async createOrGetDm(input: {
    workspaceId: string;
    actorUserId: string;
    targetUserId: string;
  }): Promise<{ id: string; name: string; type: "DM" }> {
    const dmPairKey = [input.actorUserId, input.targetUserId].sort().join(":");

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const targetMem = await client.query<{ display_name: string; status: string }>(
        `SELECT u.display_name, m.status
         FROM workspace_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = $1 AND m.user_id = $2
         LIMIT 1`,
        [input.workspaceId, input.targetUserId],
      );
      if (!targetMem.rows[0] || targetMem.rows[0].status !== "ACTIVE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy thành viên hợp lệ trong Workspace",
        });
      }

      const existing = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM channels
         WHERE workspace_id = $1 AND type = 'DM' AND dm_pair_key = $2
         LIMIT 1`,
        [input.workspaceId, dmPairKey],
      );
      if (existing.rows[0]) {
        // Đảm bảo cả 2 user vẫn nằm trong channel_members nếu từng bị gỡ
        await client.query(
          `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
           VALUES ($1, $2, $3, 'MEMBER'), ($1, $2, $4, 'MEMBER')
           ON CONFLICT DO NOTHING`,
          [input.workspaceId, existing.rows[0].id, input.actorUserId, input.targetUserId],
        );
        return { id: existing.rows[0].id, name: existing.rows[0].name, type: "DM" };
      }

      const channelId = crypto.randomUUID();
      const dmName = `dm-${targetMem.rows[0].display_name.slice(0, 32)}`;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO channels (id, workspace_id, type, name, dm_pair_key)
         VALUES ($1, $2, 'DM', $3, $4)
         ON CONFLICT (workspace_id, dm_pair_key) WHERE type = 'DM' AND dm_pair_key IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [channelId, input.workspaceId, dmName, dmPairKey],
      );

      let finalId = ins.rows[0]?.id;
      if (!finalId) {
        const retryExisting = await client.query<{ id: string }>(
          `SELECT id FROM channels WHERE workspace_id = $1 AND type = 'DM' AND dm_pair_key = $2 LIMIT 1`,
          [input.workspaceId, dmPairKey],
        );
        finalId = retryExisting.rows[0]!.id;
      } else {
        await client.query(
          `INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)
           ON CONFLICT DO NOTHING`,
          [finalId, input.workspaceId],
        );
      }

      await client.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         VALUES ($1, $2, $3, 'MEMBER'), ($1, $2, $4, 'MEMBER')
         ON CONFLICT DO NOTHING`,
        [input.workspaceId, finalId, input.actorUserId, input.targetUserId],
      );

      return { id: finalId, name: dmName, type: "DM" };
    });
  }

  async joinPublicChannel(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
  }): Promise<{ channelId: string; joined: true }> {
    await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const chRes = await client.query<{ type: string }>(
        `SELECT type FROM channels WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
        [input.workspaceId, input.channelId],
      );
      const ch = chRes.rows[0];
      if (!ch || ch.type !== "PUBLIC") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ có thể tự tham gia kênh công khai",
        });
      }

      const cntRes = await client.query<{ cnt: string }>(
        `SELECT COALESCE(SUM(member_count), 0)::text AS cnt
         FROM channel_member_buckets
         WHERE workspace_id = $1 AND channel_id = $2`,
        [input.workspaceId, input.channelId],
      );
      if (Number(cntRes.rows[0]?.cnt ?? 0) >= MAX_CHANNEL_MEMBERS) {
        throw new ForbiddenException({
          code: ErrorCode.CHANNEL_MEMBER_LIMIT_EXCEEDED,
          message: "Kênh đã đạt giới hạn thành viên tối đa",
        });
      }

      await client.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         VALUES ($1, $2, $3, 'MEMBER')
         ON CONFLICT DO NOTHING`,
        [input.workspaceId, input.channelId, input.userId],
      );
    });
    return { channelId: input.channelId, joined: true };
  }

  async addChannelMember(input: {
    workspaceId: string;
    channelId: string;
    actorUserId: string;
    actorRole: WorkspaceRole;
    targetUserId: string;
  }): Promise<{ channelId: string; userId: string }> {
    await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const chRes = await client.query<{ type: string }>(
        `SELECT type FROM channels WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
        [input.workspaceId, input.channelId],
      );
      if (!chRes.rows[0] || chRes.rows[0].type === "DM") {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Không thể thêm thành viên vào kênh DM",
        });
      }

      const actorChanRes = await client.query<{ role: string }>(
        `SELECT role FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3 LIMIT 1`,
        [input.workspaceId, input.channelId, input.actorUserId],
      );
      const isWsAdmin = input.actorRole === "OWNER" || input.actorRole === "ADMIN";
      if (!isWsAdmin && actorChanRes.rows[0]?.role !== "ADMIN") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không có quyền thêm thành viên vào kênh này",
        });
      }

      const targetWsMem = await client.query<{ role: string; status: string }>(
        `SELECT role, status FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
        [input.workspaceId, input.targetUserId],
      );
      if (!targetWsMem.rows[0] || targetWsMem.rows[0].status !== "ACTIVE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Thành viên không tồn tại trong Workspace",
        });
      }

      await client.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
         VALUES ($1, $2, $3, 'MEMBER')
         ON CONFLICT DO NOTHING`,
        [input.workspaceId, input.channelId, input.targetUserId],
      );
      if (targetWsMem.rows[0].role === "GUEST") {
        await client.query(
          `INSERT INTO guest_resource_grants (workspace_id, user_id, resource_type, resource_id, granted_by)
           VALUES ($1, $2, 'CHANNEL', $3, $4)
           ON CONFLICT DO NOTHING`,
          [input.workspaceId, input.targetUserId, input.channelId, input.actorUserId],
        );
      }
    });
    return { channelId: input.channelId, userId: input.targetUserId };
  }

  async removeChannelMember(input: {
    workspaceId: string;
    channelId: string;
    actorUserId: string;
    actorRole: WorkspaceRole;
    targetUserId: string;
    ipAddress: string;
  }): Promise<{ status: "removed" }> {
    await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const isSelf = input.actorUserId === input.targetUserId;
      const isWsAdmin = input.actorRole === "OWNER" || input.actorRole === "ADMIN";
      if (!isSelf && !isWsAdmin) {
        const actorChan = await client.query<{ role: string }>(
          `SELECT role FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3 LIMIT 1`,
          [input.workspaceId, input.channelId, input.actorUserId],
        );
        if (actorChan.rows[0]?.role !== "ADMIN") {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "Bạn không có quyền gỡ thành viên khỏi kênh này",
          });
        }
      }

      await client.query(
        `DELETE FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`,
        [input.workspaceId, input.channelId, input.targetUserId],
      );
      await client.query(
        `DELETE FROM guest_resource_grants
         WHERE workspace_id = $1 AND user_id = $2 AND resource_type = 'CHANNEL' AND resource_id = $3`,
        [input.workspaceId, input.targetUserId, input.channelId],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'CHANNEL_MEMBER_REMOVED', 'channel', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          input.channelId,
          JSON.stringify({ targetUserId: input.targetUserId }),
          input.ipAddress,
        ],
      );
    });

    await this.redis.publish(
      `ws:${input.workspaceId}:ctrl`,
      JSON.stringify({
        v: 1,
        type: "ctrl:revoke",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: {
          reason: "CHANNEL_ACCESS_REVOKED",
          workspaceId: input.workspaceId,
          channelId: input.channelId,
          userId: input.targetUserId,
        },
      }),
    );

    return { status: "removed" };
  }

  async getMessageByIdInternal(workspaceId: string, messageId: string): Promise<ChatMessageItem> {
    const item = await this.dbService.withTenant(workspaceId, async ({ client }) => {
      const res = await client.query<RawMessageRow>(
        `SELECT ${MESSAGE_SELECT_COLS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.id = $2
         LIMIT 1`,
        [workspaceId, messageId],
      );
      const items = await this.hydrateMessages(client, workspaceId, res.rows);
      return items[0] ?? null;
    });
    if (!item) {
      throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Message not found" });
    }
    return item;
  }

  /**
   * Đọc theo lô theo (workspaceId, channelId, dải seq) phục vụ Gateway gộp hydrate.
   */
  async getMessagesByRangeInternal(
    workspaceId: string,
    channelId: string,
    minSeq: number,
    maxSeq: number,
  ): Promise<ChatMessageItem[]> {
    const safeMax = Math.min(maxSeq, minSeq + 200);
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const res = await client.query<RawMessageRow>(
        `SELECT ${MESSAGE_SELECT_COLS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.seq BETWEEN $3 AND $4
         ORDER BY m.seq ASC`,
        [workspaceId, channelId, minSeq, safeMax],
      );
      return this.hydrateMessages(client, workspaceId, res.rows);
    });
  }

  async checkChannelAccessInternal(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
  }): Promise<{
    allowed: boolean;
    currentLastSeq: number;
    memberCount: number;
    isLargeChannel: boolean;
    presenceMode: "push" | "pull";
  }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const res = await client.query<{
        has_guest_grant: boolean;
        last_seq: string | null;
        member_count: number;
      }>(
        `SELECT (g.resource_id IS NOT NULL) AS has_guest_grant,
                cs.last_seq::text AS last_seq,
                COALESCE(
                  (SELECT SUM(b.member_count)::int
                   FROM channel_member_buckets b
                   WHERE b.workspace_id = cm.workspace_id AND b.channel_id = cm.channel_id),
                  c.member_count
                ) AS member_count
         FROM channel_members cm
         JOIN channels c
           ON c.workspace_id = cm.workspace_id AND c.id = cm.channel_id
         LEFT JOIN channel_sequences cs
           ON cs.workspace_id = cm.workspace_id AND cs.channel_id = cm.channel_id
         LEFT JOIN guest_resource_grants g
           ON g.workspace_id = cm.workspace_id
          AND g.user_id = cm.user_id
          AND g.resource_type = 'CHANNEL'
          AND g.resource_id = cm.channel_id
         WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.user_id = $3
         LIMIT 1`,
        [input.workspaceId, input.channelId, input.userId],
      );
      const row = res.rows[0];
      if (!row || (input.role === "GUEST" && !row.has_guest_grant)) {
        return {
          allowed: false,
          currentLastSeq: 0,
          memberCount: 0,
          isLargeChannel: false,
          presenceMode: "push",
        };
      }
      const memberCount = Number(row.member_count ?? 0);
      const isLargeChannel = memberCount > LARGE_CHANNEL_THRESHOLD;
      return {
        allowed: true,
        currentLastSeq: Number(row.last_seq ?? 0),
        memberCount,
        isLargeChannel,
        presenceMode: isLargeChannel ? "pull" : "push",
      };
    });
  }

  /**
   * Kéo trạng thái hiện diện (pull-mode) cho kênh lớn hoặc đọc snapshot tức thời không fan-out push.
   * Độ phức tạp SQL O(1) (chỉ assertChannelAccess + đọc member_count trên channels).
   */
  async getChannelPresencePull(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
  }): Promise<{
    channelId: string;
    memberCount: number;
    isLargeChannel: boolean;
    presenceMode: "push" | "pull";
    onlineCount: number;
    sampleUserIds: string[];
    truncated: boolean;
  }> {
    const { memberCount } = await this.dbService.withTenant(
      input.workspaceId,
      async ({ client }) => {
        await this.assertChannelAccess(
          client,
          input.workspaceId,
          input.channelId,
          input.userId,
          input.role,
        );
        const res = await client.query<{ member_count: number }>(
          `SELECT COALESCE(
                    (SELECT SUM(b.member_count)::int
                     FROM channel_member_buckets b
                     WHERE b.workspace_id = c.workspace_id AND b.channel_id = c.id),
                    c.member_count
                  ) AS member_count
           FROM channels c WHERE c.workspace_id = $1 AND c.id = $2 LIMIT 1`,
          [input.workspaceId, input.channelId],
        );
        return { memberCount: Number(res.rows[0]?.member_count ?? 0) };
      },
    );

    const isLargeChannel = memberCount > LARGE_CHANNEL_THRESHOLD;
    const presenceKey = `presence:ch:${input.channelId}`;
    const now = Date.now();
    await this.redis.zremrangebyscore(presenceKey, "-inf", now).catch(() => 0);
    const [onlineCount, sampleUserIds] = await Promise.all([
      this.redis.zcard(presenceKey).catch(() => 0),
      this.redis.zrange(presenceKey, 0, 49).catch(() => []),
    ]);

    return {
      channelId: input.channelId,
      memberCount,
      isLargeChannel,
      presenceMode: isLargeChannel ? "pull" : "push",
      onlineCount,
      sampleUserIds,
      truncated: onlineCount > sampleUserIds.length,
    };
  }

  async getChannelSeqSnapshotInternal(
    workspaceId: string,
    channelIds: string[],
  ): Promise<Record<string, number>> {
    if (channelIds.length === 0) return {};
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const res = await client.query<{ channel_id: string; last_seq: string }>(
        `SELECT channel_id, last_seq::text AS last_seq
         FROM channel_sequences
         WHERE workspace_id = $1 AND channel_id = ANY($2::uuid[])`,
        [workspaceId, channelIds],
      );
      const map: Record<string, number> = {};
      for (const row of res.rows) {
        map[row.channel_id] = Number(row.last_seq);
      }
      return map;
    });
  }

  async revalidateSubscriptionsInternal(
    workspaceId: string,
    checks: Array<{ userId: string; channelIds: string[] }>,
  ): Promise<{ activeUserIds: string[]; allowedByUser: Record<string, string[]> }> {
    const userIds = Array.from(new Set(checks.map((c) => c.userId)));
    if (userIds.length === 0) {
      return { activeUserIds: [], allowedByUser: {} };
    }
    const allChannelIds = Array.from(new Set(checks.flatMap((c) => c.channelIds)));

    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const wmRes = await client.query<{ user_id: string }>(
        `SELECT user_id
         FROM workspace_memberships
         WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND status = 'ACTIVE'`,
        [workspaceId, userIds],
      );
      const activeUserIds = wmRes.rows.map((r) => r.user_id);
      const allowedByUser: Record<string, string[]> = {};
      for (const uid of activeUserIds) {
        allowedByUser[uid] = [];
      }

      if (allChannelIds.length === 0 || activeUserIds.length === 0) {
        return { activeUserIds, allowedByUser };
      }

      const cmRes = await client.query<{ user_id: string; channel_id: string }>(
        `SELECT cm.user_id, cm.channel_id
         FROM channel_members cm
         JOIN workspace_memberships wm
           ON wm.workspace_id = cm.workspace_id AND wm.user_id = cm.user_id
         LEFT JOIN guest_resource_grants g
           ON g.workspace_id = cm.workspace_id
          AND g.user_id = cm.user_id
          AND g.resource_type = 'CHANNEL'
          AND g.resource_id = cm.channel_id
         WHERE cm.workspace_id = $1
           AND cm.user_id = ANY($2::uuid[])
           AND cm.channel_id = ANY($3::uuid[])
           AND wm.status = 'ACTIVE'
           AND (wm.role <> 'GUEST' OR g.resource_id IS NOT NULL)`,
        [workspaceId, activeUserIds, allChannelIds],
      );

      for (const row of cmRes.rows) {
        const list = allowedByUser[row.user_id];
        if (list) list.push(row.channel_id);
      }

      return { activeUserIds, allowedByUser };
    });
  }

  private async assertChannelAccess(
    client: PoolClient,
    workspaceId: string,
    channelId: string,
    userId: string,
    role: WorkspaceRole,
  ): Promise<{ channelRole: string }> {
    const res = await client.query<{ role: string; has_guest_grant: boolean }>(
      `SELECT cm.role, (g.resource_id IS NOT NULL) AS has_guest_grant
       FROM channel_members cm
       LEFT JOIN guest_resource_grants g
         ON g.workspace_id = cm.workspace_id
        AND g.user_id = cm.user_id
        AND g.resource_type = 'CHANNEL'
        AND g.resource_id = cm.channel_id
       WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND cm.user_id = $3
       LIMIT 1`,
      [workspaceId, channelId, userId],
    );
    const row = res.rows[0];
    if (!row || (role === "GUEST" && !row.has_guest_grant)) {
      if (role === "GUEST") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài nguyên",
        });
      }
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Bạn không phải thành viên của kênh này",
      });
    }
    return { channelRole: row.role };
  }

  async editMessage(input: {
    workspaceId: string;
    channelId: string;
    messageId: string;
    actorUserId: string;
    actorRole: WorkspaceRole;
    content: string;
  }): Promise<ChatMessageItem> {
    const traceParent = getActiveTraceParent();
    const updated = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.actorUserId,
        input.actorRole,
      );
      const msgRes = await client.query<{
        id: string;
        sender_id: string;
        seq: string;
        deleted_at: Date | null;
      }>(
        `SELECT id, sender_id, seq::text AS seq, deleted_at
         FROM messages
         WHERE workspace_id = $1 AND channel_id = $2 AND id = $3
         LIMIT 1
         FOR UPDATE`,
        [input.workspaceId, input.channelId, input.messageId],
      );
      const msg = msgRes.rows[0];
      if (!msg) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tin nhắn",
        });
      }
      if (msg.deleted_at) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Không thể sửa tin nhắn đã bị xoá",
        });
      }
      if (msg.sender_id !== input.actorUserId) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ tác giả mới có quyền chỉnh sửa tin nhắn",
        });
      }

      const updRes = await client.query<{ seq: string; edited_at: Date; edit_version: number }>(
        `UPDATE messages
         SET content = $1, edited_at = now(), edit_version = edit_version + 1
         WHERE workspace_id = $2 AND id = $3 AND deleted_at IS NULL
         RETURNING seq::text AS seq, edited_at, edit_version`,
        [input.content, input.workspaceId, input.messageId],
      );
      const seq = Number(updRes.rows[0]!.seq);
      const editedAt = updRes.rows[0]!.edited_at.toISOString();
      const editVersion = Number(updRes.rows[0]!.edit_version);

      await client.query(
        `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
         VALUES ($1, 'channel', $2, 'chat.message_updated', $3::jsonb, $4)`,
        [
          input.workspaceId,
          input.channelId,
          JSON.stringify({
            channelId: input.channelId,
            messageId: input.messageId,
            seq,
            editedAt,
            editVersion,
          }),
          traceParent,
        ],
      );

      const rowRes = await client.query<RawMessageRow>(
        `SELECT ${MESSAGE_SELECT_COLS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.id = $2
         LIMIT 1`,
        [input.workspaceId, input.messageId],
      );
      const hydrated = await this.hydrateMessages(client, input.workspaceId, rowRes.rows);
      return hydrated[0]!;
    });

    await this.redis.publish(OUTBOX_WAKEUP_CHANNEL, "1").catch(() => undefined);
    return updated;
  }

  async deleteMessage(input: {
    workspaceId: string;
    channelId: string;
    messageId: string;
    actorUserId: string;
    actorRole: WorkspaceRole;
  }): Promise<{ messageId: string; seq: number; deletedAt: string }> {
    const traceParent = getActiveTraceParent();
    const out = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { channelRole } = await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.actorUserId,
        input.actorRole,
      );
      const msgRes = await client.query<{
        id: string;
        sender_id: string;
        seq: string;
        deleted_at: Date | null;
      }>(
        `SELECT id, sender_id, seq::text AS seq, deleted_at
         FROM messages
         WHERE workspace_id = $1 AND channel_id = $2 AND id = $3
         LIMIT 1`,
        [input.workspaceId, input.channelId, input.messageId],
      );
      const msg = msgRes.rows[0];
      if (!msg) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tin nhắn",
        });
      }
      const isPrivileged =
        input.actorRole === "OWNER" || input.actorRole === "ADMIN" || channelRole === "ADMIN";
      if (msg.sender_id !== input.actorUserId && (!isPrivileged || input.actorRole === "GUEST")) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không có quyền xoá tin nhắn này",
        });
      }

      if (msg.deleted_at) {
        return {
          messageId: input.messageId,
          seq: Number(msg.seq),
          deletedAt: msg.deleted_at.toISOString(),
          changed: false,
        };
      }

      const updRes = await client.query<{ seq: string; deleted_at: Date }>(
        `UPDATE messages
         SET deleted_at = now(), content = '', mention_channel = false
         WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL
         RETURNING seq::text AS seq, deleted_at`,
        [input.workspaceId, input.messageId],
      );
      const seq = Number(updRes.rows[0]!.seq);
      const deletedAt = updRes.rows[0]!.deleted_at.toISOString();

      // Xoá mention chưa đọc gắn với tin đã xoá mềm để số đếm mention giảm đồng bộ ngay
      await client.query(
        `DELETE FROM message_mentions WHERE workspace_id = $1 AND message_id = $2`,
        [input.workspaceId, input.messageId],
      );

      await client.query(
        `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
         VALUES ($1, 'channel', $2, 'chat.message_deleted', $3::jsonb, $4)`,
        [
          input.workspaceId,
          input.channelId,
          JSON.stringify({
            channelId: input.channelId,
            messageId: input.messageId,
            seq,
            deletedAt,
          }),
          traceParent,
        ],
      );

      return { messageId: input.messageId, seq, deletedAt, changed: true };
    });

    if (out.changed) {
      await this.redis.publish(OUTBOX_WAKEUP_CHANNEL, "1").catch(() => undefined);
    }
    return { messageId: out.messageId, seq: out.seq, deletedAt: out.deletedAt };
  }

  async addReaction(input: {
    workspaceId: string;
    channelId: string;
    messageId: string;
    userId: string;
    role: WorkspaceRole;
    emoji: string;
  }): Promise<{ added: boolean; seq: number; reactionVersion: number }> {
    const traceParent = getActiveTraceParent();
    const res = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.userId,
        input.role,
      );
      // Khoá dòng messages trước để tuần tự hoá reaction_version và tránh deadlock khi sửa/xoá đồng thời
      const msgRes = await client.query<{
        seq: string;
        deleted_at: Date | null;
        reaction_version: number;
      }>(
        `SELECT seq::text AS seq, deleted_at, reaction_version
         FROM messages
         WHERE workspace_id = $1 AND channel_id = $2 AND id = $3
         LIMIT 1
         FOR UPDATE`,
        [input.workspaceId, input.channelId, input.messageId],
      );
      const msg = msgRes.rows[0];
      if (!msg) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tin nhắn",
        });
      }
      if (msg.deleted_at) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Không thể thả biểu cảm vào tin nhắn đã bị xoá",
        });
      }
      const seq = Number(msg.seq);

      const ins = await client.query<{ emoji: string }>(
        `INSERT INTO message_reactions (workspace_id, channel_id, message_id, message_created_at, user_id, emoji)
         SELECT $1, m.channel_id, m.id, m.created_at, $2, $3
         FROM messages m
         WHERE m.workspace_id = $1 AND m.channel_id = $4 AND m.id = $5 AND m.deleted_at IS NULL
         ON CONFLICT DO NOTHING
         RETURNING emoji`,
        [input.workspaceId, input.userId, input.emoji, input.channelId, input.messageId],
      );
      const added = ins.rows.length > 0;
      let reactionVersion = Number(msg.reaction_version ?? 0);
      if (added) {
        const rvRes = await client.query<{ reaction_version: number }>(
          `UPDATE messages SET reaction_version = reaction_version + 1 WHERE workspace_id = $1 AND id = $2 RETURNING reaction_version`,
          [input.workspaceId, input.messageId],
        );
        reactionVersion = Number(rvRes.rows[0]!.reaction_version);
        await client.query(
          `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
           VALUES ($1, 'channel', $2, 'chat.reaction_added', $3::jsonb, $4)`,
          [
            input.workspaceId,
            input.channelId,
            JSON.stringify({
              channelId: input.channelId,
              messageId: input.messageId,
              seq,
              emoji: input.emoji,
              userId: input.userId,
              reactionVersion,
            }),
            traceParent,
          ],
        );
      }
      return { added, seq, reactionVersion };
    });

    if (res.added) {
      await this.redis.publish(OUTBOX_WAKEUP_CHANNEL, "1").catch(() => undefined);
    }
    return res;
  }

  async removeReaction(input: {
    workspaceId: string;
    channelId: string;
    messageId: string;
    userId: string;
    role: WorkspaceRole;
    emoji: string;
  }): Promise<{ removed: boolean; seq: number; reactionVersion: number }> {
    const traceParent = getActiveTraceParent();
    const res = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.userId,
        input.role,
      );
      const msgRes = await client.query<{ seq: string; reaction_version: number }>(
        `SELECT seq::text AS seq, reaction_version
         FROM messages
         WHERE workspace_id = $1 AND channel_id = $2 AND id = $3
         LIMIT 1
         FOR UPDATE`,
        [input.workspaceId, input.channelId, input.messageId],
      );
      const msg = msgRes.rows[0];
      if (!msg) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tin nhắn",
        });
      }
      const seq = Number(msg.seq);

      const del = await client.query<{ emoji: string }>(
        `DELETE FROM message_reactions
         WHERE workspace_id = $1 AND message_id = $2 AND user_id = $3 AND emoji = $4
         RETURNING emoji`,
        [input.workspaceId, input.messageId, input.userId, input.emoji],
      );
      const removed = del.rows.length > 0;
      let reactionVersion = Number(msg.reaction_version ?? 0);
      if (removed) {
        const rvRes = await client.query<{ reaction_version: number }>(
          `UPDATE messages SET reaction_version = reaction_version + 1 WHERE workspace_id = $1 AND id = $2 RETURNING reaction_version`,
          [input.workspaceId, input.messageId],
        );
        reactionVersion = Number(rvRes.rows[0]!.reaction_version);
        await client.query(
          `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
           VALUES ($1, 'channel', $2, 'chat.reaction_removed', $3::jsonb, $4)`,
          [
            input.workspaceId,
            input.channelId,
            JSON.stringify({
              channelId: input.channelId,
              messageId: input.messageId,
              seq,
              emoji: input.emoji,
              userId: input.userId,
              reactionVersion,
            }),
            traceParent,
          ],
        );
      }
      return { removed, seq, reactionVersion };
    });

    if (res.removed) {
      await this.redis.publish(OUTBOX_WAKEUP_CHANNEL, "1").catch(() => undefined);
    }
    return res;
  }

  async getThreadReplies(input: {
    workspaceId: string;
    channelId: string;
    parentMessageId: string;
    userId: string;
    role: WorkspaceRole;
  }): Promise<{ parent: ChatMessageItem; items: ChatMessageItem[] }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.userId,
        input.role,
      );
      const parentRes = await client.query<RawMessageRow>(
        `SELECT ${MESSAGE_SELECT_COLS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.id = $3
         LIMIT 1`,
        [input.workspaceId, input.channelId, input.parentMessageId],
      );
      if (parentRes.rows.length === 0) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy thread",
        });
      }
      const repliesRes = await client.query<RawMessageRow>(
        `SELECT ${MESSAGE_SELECT_COLS}
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.parent_message_id = $3
         ORDER BY m.seq ASC
         LIMIT 200`,
        [input.workspaceId, input.channelId, input.parentMessageId],
      );
      const hydrated = await this.hydrateMessages(client, input.workspaceId, [
        parentRes.rows[0]!,
        ...repliesRes.rows,
      ]);
      return { parent: hydrated[0]!, items: hydrated.slice(1) };
    });
  }

  async listChannelMembers(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
  }): Promise<Array<{ id: string; displayName: string; role: string }>> {
    if (input.role === "GUEST") {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Không tìm thấy tài nguyên",
      });
    }
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.userId,
        input.role,
      );
      const res = await client.query<{ id: string; display_name: string; role: string }>(
        `SELECT u.id, u.display_name, cm.role
         FROM channel_members cm
         JOIN users u ON u.id = cm.user_id
         JOIN workspace_memberships wm ON wm.workspace_id = cm.workspace_id AND wm.user_id = cm.user_id
         WHERE cm.workspace_id = $1 AND cm.channel_id = $2 AND wm.status = 'ACTIVE'
         ORDER BY u.display_name ASC
         LIMIT 100`,
        [input.workspaceId, input.channelId],
      );
      return res.rows.map((r) => ({ id: r.id, displayName: r.display_name, role: r.role }));
    });
  }

  async markChannelRead(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
    lastReadSeq: number;
  }): Promise<{ lastReadSeq: number }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.userId,
        input.role,
      );
      const seqRes = await client.query<{ last_seq: string }>(
        `SELECT last_seq::text AS last_seq FROM channel_sequences WHERE workspace_id = $1 AND channel_id = $2 LIMIT 1`,
        [input.workspaceId, input.channelId],
      );
      const channelLastSeq = Number(seqRes.rows[0]?.last_seq ?? 0);
      const clamped = Math.min(input.lastReadSeq, channelLastSeq);

      const upsert = await client.query<{ last_read_seq: string }>(
        `INSERT INTO read_cursors (workspace_id, channel_id, user_id, last_read_seq, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (workspace_id, channel_id, user_id)
         DO UPDATE SET last_read_seq = GREATEST(read_cursors.last_read_seq, EXCLUDED.last_read_seq),
                       updated_at = now()
         RETURNING last_read_seq::text AS last_read_seq`,
        [input.workspaceId, input.channelId, input.userId, clamped],
      );
      return { lastReadSeq: Number(upsert.rows[0]!.last_read_seq) };
    });
  }

  async setChannelMute(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
    isMuted: boolean;
  }): Promise<{ isMuted: boolean }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertChannelAccess(
        client,
        input.workspaceId,
        input.channelId,
        input.userId,
        input.role,
      );
      const upsert = await client.query<{ is_muted: boolean }>(
        `INSERT INTO read_cursors (workspace_id, channel_id, user_id, is_muted, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (workspace_id, channel_id, user_id)
         DO UPDATE SET is_muted = EXCLUDED.is_muted, updated_at = now()
         RETURNING is_muted`,
        [input.workspaceId, input.channelId, input.userId, input.isMuted],
      );
      return { isMuted: upsert.rows[0]!.is_muted };
    });
  }

  async getUnreadSummary(input: {
    workspaceId: string;
    userId: string;
    role: WorkspaceRole;
  }): Promise<UnreadChannelSummaryItem[]> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const guestJoinClause =
        input.role === "GUEST"
          ? `JOIN guest_resource_grants g
               ON g.workspace_id = cm.workspace_id
              AND g.user_id = cm.user_id
              AND g.resource_type = 'CHANNEL'
              AND g.resource_id = cm.channel_id`
          : "";

      const res = await client.query<{
        channel_id: string;
        name: string;
        type: "PUBLIC" | "PRIVATE" | "DM";
        last_seq: string | null;
        last_read_seq: string | null;
        is_muted: boolean | null;
        unread_count: string;
        mention_count: string;
      }>(
        `SELECT
           c.id AS channel_id,
           c.name,
           c.type,
           COALESCE(cs.last_seq, 0)::text AS last_seq,
           COALESCE(rc.last_read_seq, 0)::text AS last_read_seq,
           COALESCE(rc.is_muted, false) AS is_muted,
           (
             SELECT count(*)
             FROM messages m
             WHERE m.workspace_id = c.workspace_id
               AND m.channel_id = c.id
               AND m.seq > COALESCE(rc.last_read_seq, 0)
               AND m.deleted_at IS NULL
               AND (m.parent_message_id IS NULL OR m.also_send_to_channel = true)
               AND m.sender_id <> $2
           )::text AS unread_count,
           (
             SELECT count(*)
             FROM messages m
             LEFT JOIN message_mentions mm
               ON mm.workspace_id = m.workspace_id
              AND mm.message_id = m.id
              AND mm.mentioned_user_id = $2
             WHERE m.workspace_id = c.workspace_id
               AND m.channel_id = c.id
               AND m.seq > COALESCE(rc.last_read_seq, 0)
               AND m.deleted_at IS NULL
               AND m.sender_id <> $2
               AND (
                 mm.mentioned_user_id IS NOT NULL
                 OR (m.mention_channel = true AND (m.parent_message_id IS NULL OR m.also_send_to_channel = true))
               )
           )::text AS mention_count
         FROM channel_members cm
         JOIN channels c ON c.workspace_id = cm.workspace_id AND c.id = cm.channel_id
         ${guestJoinClause}
         LEFT JOIN channel_sequences cs
           ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id
         LEFT JOIN read_cursors rc
           ON rc.workspace_id = c.workspace_id AND rc.channel_id = c.id AND rc.user_id = $2
         WHERE cm.workspace_id = $1 AND cm.user_id = $2
         ORDER BY c.type ASC, c.name ASC`,
        [input.workspaceId, input.userId],
      );

      return res.rows.map((r) => ({
        channelId: r.channel_id,
        name: r.name,
        type: r.type,
        lastSeq: Number(r.last_seq ?? 0),
        lastReadSeq: Number(r.last_read_seq ?? 0),
        isMuted: Boolean(r.is_muted),
        unreadCount: Number(r.unread_count ?? 0),
        mentionCount: Number(r.mention_count ?? 0),
      }));
    });
  }
}
