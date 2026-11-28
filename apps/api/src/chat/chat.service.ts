import crypto from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { Redis } from "ioredis";
import { getActiveTraceParent } from "@nexushub/observability";
import {
  ErrorCode,
  MAX_CHANNEL_MEMBERS,
  OUTBOX_WAKEUP_CHANNEL,
  type ChatMessageItem,
  type WorkspaceRole,
} from "@nexushub/shared";
import { DatabaseService } from "../database/database.service.js";
import { API_REDIS } from "../health/health.constants.js";

export interface SendMessageResult {
  status: "CREATED" | "DUPLICATE";
  messageId: string;
  seq: number;
  createdAt: string;
}

@Injectable()
export class ChatService {
  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(API_REDIS) private readonly redis: Redis,
  ) {}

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

  /**
   * Lưu-trước-phát-sau với độ phức tạp câu lệnh SQL hằng số O(1) theo cỡ kênh (NFR-03):
   * 0. Rate limit theo cặp (channel, user) trên Redis trước khi chạm transaction DB
   * 1. Kiểm tra thành viên kênh (+ guest_resource_grants nếu GUEST)
   * 2. Kiểm tra idempotency theo client_message_id (DUPLICATE trả ack cũ, không ghi outbox/wakeup)
   * 3. Gộp CTE nguyên tử: UPDATE channel_sequences -> INSERT message_idempotency_keys -> INSERT messages -> INSERT outbox_events (payload mỏng) trong 1 round-trip SQL nhằm thu hẹp tối đa row-lock
   * 4. Sau COMMIT phát tín hiệu nhẹ outbox:wakeup qua Redis Pub/Sub (Mode 1, ADR-0006)
   */
  async sendMessage(input: {
    workspaceId: string;
    channelId: string;
    senderId: string;
    senderRole: WorkspaceRole;
    content: string;
    clientMessageId: string;
  }): Promise<SendMessageResult> {
    const rateMax = Number(process.env.CHAT_RATE_LIMIT_MAX ?? 10);
    const rateWindowSec = Number(process.env.CHAT_RATE_LIMIT_WINDOW_SEC ?? 5);
    const rateKey = `ratelimit:chat:send:${input.workspaceId}:${input.channelId}:${input.senderId}`;
    const currentCount = await this.redis.incr(rateKey);
    if (currentCount === 1) {
      await this.redis.expire(rateKey, rateWindowSec);
    }
    if (currentCount > rateMax) {
      throw new HttpException(
        {
          code: ErrorCode.RATE_LIMITED,
          message: `Bạn gửi tin nhắn quá nhanh (tối đa ${rateMax} tin/${rateWindowSec}s trong kênh này)`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const newMessageId = crypto.randomUUID();
    const traceParent = getActiveTraceParent();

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

        // Gộp CTE nguyên tử: lock channel_sequences được giữ trong duy nhất 1 round-trip SQL cuối transaction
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
             INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content)
             SELECT $5, $1, $2, seq_update.last_seq, $4, $3, $6
             FROM seq_update
             RETURNING created_at
           ),
           outbox_insert AS (
             INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id)
             SELECT $1, 'channel', $2, 'chat.message',
                    jsonb_build_object('channelId', $2::text, 'messageId', $5::text, 'seq', seq_update.last_seq),
                    $7
             FROM seq_update
             RETURNING id
           )
           SELECT su.last_seq::text AS last_seq, mi.created_at
           FROM seq_update su
           CROSS JOIN msg_insert mi
           CROSS JOIN idem_insert ii
           CROSS JOIN outbox_insert oi`,
          [
            input.workspaceId,
            input.channelId,
            input.senderId,
            input.clientMessageId,
            newMessageId,
            input.content,
            traceParent,
          ],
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
        const res = await client.query<{
          id: string;
          workspace_id: string;
          channel_id: string;
          seq: string;
          client_message_id: string;
          sender_id: string;
          sender_display_name: string;
          content: string;
          created_at: Date;
        }>(
          `SELECT m.id, m.workspace_id, m.channel_id, m.seq::text AS seq, m.client_message_id,
                  m.sender_id, u.display_name AS sender_display_name, m.content, m.created_at
           FROM messages m
           JOIN users u ON u.id = m.sender_id
           WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.seq > $3
           ORDER BY m.seq ASC
           LIMIT $4`,
          [input.workspaceId, input.channelId, input.afterSeq, input.limit],
        );
        return {
          items: res.rows.map((r) => ({
            id: r.id,
            workspaceId: r.workspace_id,
            channelId: r.channel_id,
            seq: Number(r.seq),
            clientMessageId: r.client_message_id,
            senderId: r.sender_id,
            senderDisplayName: r.sender_display_name,
            content: r.content,
            createdAt: r.created_at.toISOString(),
          })),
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

      const res = await client.query<{
        id: string;
        workspace_id: string;
        channel_id: string;
        seq: string;
        client_message_id: string;
        sender_id: string;
        sender_display_name: string;
        content: string;
        created_at: Date;
      }>(
        `SELECT m.id, m.workspace_id, m.channel_id, m.seq::text AS seq, m.client_message_id,
                m.sender_id, u.display_name AS sender_display_name, m.content, m.created_at
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.channel_id = $2 ${beforeClause}
         ORDER BY m.seq DESC
         LIMIT ${limitParam}`,
        params,
      );

      const hasMore = res.rows.length > input.limit;
      const sliced = hasMore ? res.rows.slice(0, input.limit) : res.rows;
      const ascItems = sliced.reverse().map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        channelId: r.channel_id,
        seq: Number(r.seq),
        clientMessageId: r.client_message_id,
        senderId: r.sender_id,
        senderDisplayName: r.sender_display_name,
        content: r.content,
        createdAt: r.created_at.toISOString(),
      }));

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
        `SELECT count(*)::text AS cnt FROM channel_members WHERE workspace_id = $1 AND channel_id = $2`,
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
      const res = await client.query<{
        id: string;
        workspace_id: string;
        channel_id: string;
        seq: string;
        client_message_id: string;
        sender_id: string;
        sender_display_name: string;
        content: string;
        created_at: Date;
      }>(
        `SELECT m.id, m.workspace_id, m.channel_id, m.seq::text AS seq, m.client_message_id,
                m.sender_id, u.display_name AS sender_display_name, m.content, m.created_at
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.id = $2
         LIMIT 1`,
        [workspaceId, messageId],
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        workspaceId: r.workspace_id,
        channelId: r.channel_id,
        seq: Number(r.seq),
        clientMessageId: r.client_message_id,
        senderId: r.sender_id,
        senderDisplayName: r.sender_display_name,
        content: r.content,
        createdAt: r.created_at.toISOString(),
      };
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
      const res = await client.query<{
        id: string;
        workspace_id: string;
        channel_id: string;
        seq: string;
        client_message_id: string;
        sender_id: string;
        sender_display_name: string;
        content: string;
        created_at: Date;
      }>(
        `SELECT m.id, m.workspace_id, m.channel_id, m.seq::text AS seq, m.client_message_id,
                m.sender_id, u.display_name AS sender_display_name, m.content, m.created_at
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.seq BETWEEN $3 AND $4
         ORDER BY m.seq ASC`,
        [workspaceId, channelId, minSeq, safeMax],
      );
      return res.rows.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        channelId: r.channel_id,
        seq: Number(r.seq),
        clientMessageId: r.client_message_id,
        senderId: r.sender_id,
        senderDisplayName: r.sender_display_name,
        content: r.content,
        createdAt: r.created_at.toISOString(),
      }));
    });
  }

  async checkChannelAccessInternal(input: {
    workspaceId: string;
    channelId: string;
    userId: string;
    role: WorkspaceRole;
  }): Promise<{ allowed: boolean; currentLastSeq: number }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const res = await client.query<{ has_guest_grant: boolean; last_seq: string | null }>(
        `SELECT (g.resource_id IS NOT NULL) AS has_guest_grant, cs.last_seq::text AS last_seq
         FROM channel_members cm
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
        return { allowed: false, currentLastSeq: 0 };
      }
      return { allowed: true, currentLastSeq: Number(row.last_seq ?? 0) };
    });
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
}
