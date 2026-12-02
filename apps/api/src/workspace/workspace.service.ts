import crypto from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { Redis } from "ioredis";
import {
  ErrorCode,
  LARGE_CHANNEL_THRESHOLD,
  MAX_WORKSPACE_MEMBERS,
  type CreateInviteInput,
  type CreateWorkspaceInput,
  type WorkspaceRole,
} from "@nexushub/shared";
import {
  AuthService,
  type SessionCookiesOutput,
  type WorkspaceSummary,
} from "../auth/auth.service.js";
import { PasswordService } from "../auth/password.service.js";
import { TokenService } from "../auth/token.service.js";
import { DatabaseService } from "../database/database.service.js";
import { API_REDIS } from "../health/health.constants.js";

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base.length >= 2 ? base : "ws"}-${suffix}`;
}

@Injectable()
export class WorkspaceService {
  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(PasswordService) private readonly passwordService: PasswordService,
    @Inject(TokenService) private readonly tokenService: TokenService,
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(API_REDIS) private readonly redis: Redis,
  ) {}

  async createWorkspace(input: {
    userId: string;
    currentSessionId: string;
    dto: CreateWorkspaceInput;
    ipAddress: string;
  }): Promise<{
    workspace: WorkspaceSummary;
    accessToken: string;
    expiresInSeconds: number;
    cookies: SessionCookiesOutput;
  }> {
    const wsId = crypto.randomUUID();
    const generalChannelId = crypto.randomUUID();
    const slug = input.dto.slug ?? slugify(input.dto.name);

    try {
      await this.dbService.withTenant(wsId, async ({ client }) => {
        await client.query(
          `INSERT INTO workspaces (id, slug, name, max_members) VALUES ($1, $2, $3, $4)`,
          [wsId, slug, input.dto.name.trim(), MAX_WORKSPACE_MEMBERS],
        );
        await client.query(
          `INSERT INTO workspace_memberships (id, workspace_id, user_id, role, status)
           VALUES ($1, $2, $3, 'OWNER', 'ACTIVE')`,
          [crypto.randomUUID(), wsId, input.userId],
        );
        await client.query(
          `INSERT INTO channels (id, workspace_id, type, name) VALUES ($1, $2, 'PUBLIC', 'general')`,
          [generalChannelId, wsId],
        );
        await client.query(
          `INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)`,
          [generalChannelId, wsId],
        );
        await client.query(
          `INSERT INTO channel_members (workspace_id, channel_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')`,
          [wsId, generalChannelId, input.userId],
        );
        await client.query(
          `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, ip_address)
           VALUES ($1, $2, 'WORKSPACE_CREATED', 'workspace', $3, $4)`,
          [wsId, input.userId, wsId, input.ipAddress],
        );
      });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        throw new ConflictException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Slug workspace đã tồn tại",
        });
      }
      throw err;
    }

    const selected = await this.authService.selectWorkspace({
      userId: input.userId,
      currentSessionId: input.currentSessionId,
      workspaceId: wsId,
      ipAddress: input.ipAddress,
    });

    return {
      workspace: selected.workspace,
      accessToken: selected.accessToken,
      expiresInSeconds: selected.expiresInSeconds,
      cookies: selected.cookies,
    };
  }

  async getWorkspaceOverview(workspaceId: string, role: WorkspaceRole) {
    const ws = await this.dbService.withTenant(workspaceId, async ({ client }) => {
      const res = await client.query<{
        id: string;
        slug: string;
        name: string;
        max_members: number;
        created_at: Date;
      }>(`SELECT id, slug, name, max_members, created_at FROM workspaces WHERE id = $1 LIMIT 1`, [
        workspaceId,
      ]);
      return res.rows[0] ?? null;
    });
    if (!ws) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Không tìm thấy Workspace",
      });
    }
    return {
      id: ws.id,
      slug: ws.slug,
      name: ws.name,
      maxMembers: ws.max_members,
      createdAt: ws.created_at,
      myRole: role,
    };
  }

  async listMembers(workspaceId: string) {
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const res = await client.query<{
        user_id: string;
        email: string;
        display_name: string;
        role: WorkspaceRole;
        status: string;
        joined_at: Date;
      }>(
        `SELECT m.user_id, u.email, u.display_name, m.role, m.status, m.joined_at
         FROM workspace_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = $1
         ORDER BY m.joined_at ASC`,
        [workspaceId],
      );
      return res.rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        displayName: r.display_name,
        role: r.role,
        status: r.status,
        joinedAt: r.joined_at,
      }));
    });
  }

  async createInvite(input: {
    workspaceId: string;
    actorUserId: string;
    dto: CreateInviteInput;
    ipAddress: string;
  }): Promise<{ inviteId: string; token: string; role: string; expiresAt: Date }> {
    const rawToken = this.tokenService.generateOpaqueToken(32);
    const tokenHash = this.passwordService.sha256Hex(rawToken);
    const inviteId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + input.dto.expiresInHours * 3600 * 1000);

    await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await client.query(
        `INSERT INTO workspace_invites (id, workspace_id, email, role, scoped_resource_grants, token_hash, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [
          inviteId,
          input.workspaceId,
          input.dto.email ? input.dto.email.trim().toLowerCase() : null,
          input.dto.role,
          JSON.stringify(input.dto.scopedResourceGrants),
          tokenHash,
          input.actorUserId,
          expiresAt,
        ],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'INVITE_CREATED', 'workspace_invite', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          inviteId,
          JSON.stringify({ role: input.dto.role }),
          input.ipAddress,
        ],
      );
    });

    return { inviteId, token: rawToken, role: input.dto.role, expiresAt };
  }

  async acceptInvite(input: {
    rawToken: string;
    userId: string;
    ipAddress: string;
  }): Promise<{ workspaceId: string; role: WorkspaceRole }> {
    const tokenHash = this.passwordService.sha256Hex(input.rawToken);

    // Dùng auth_lookup_user chỉ để tìm workspace_id và email user từ token_hash chưa dùng
    const lookup = await this.dbService.withAuthTx(async ({ client }) => {
      const invRes = await client.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM workspace_invites WHERE token_hash = $1 LIMIT 1`,
        [tokenHash],
      );
      const userRes = await client.query<{ email: string }>(
        `SELECT email FROM users WHERE id = $1 LIMIT 1`,
        [input.userId],
      );
      return {
        workspaceId: invRes.rows[0]?.workspace_id ?? null,
        userEmail: userRes.rows[0]?.email?.toLowerCase() ?? null,
      };
    });

    if (!lookup.workspaceId || !lookup.userEmail) {
      throw new BadRequestException({
        code: ErrorCode.INVITE_INVALID,
        message: "Link mời không hợp lệ hoặc đã hết hạn",
      });
    }

    const wsId = lookup.workspaceId;
    const role = await this.dbService.withTenant(wsId, async ({ client }) => {
      // Đánh dấu dùng một lần nguyên tử (chống đua 2 request dùng cùng token)
      const invRes = await client.query<{
        id: string;
        email: string | null;
        role: WorkspaceRole;
        scoped_resource_grants: {
          channelIds?: string[];
          docIds?: string[];
          wikiSpaceIds?: string[];
        };
        created_by: string;
      }>(
        `UPDATE workspace_invites
         SET accepted_at = now(), accepted_by = $1
         WHERE workspace_id = $2 AND token_hash = $3 AND accepted_at IS NULL AND expires_at > now()
         RETURNING id, email, role, scoped_resource_grants, created_by`,
        [input.userId, wsId, tokenHash],
      );
      const inv = invRes.rows[0];
      if (!inv) {
        throw new BadRequestException({
          code: ErrorCode.INVITE_INVALID,
          message: "Link mời đã được sử dụng hoặc hết hạn",
        });
      }

      if (inv.email && inv.email.toLowerCase() !== lookup.userEmail) {
        throw new ForbiddenException({
          code: ErrorCode.INVITE_INVALID,
          message: "Link mời này dành cho địa chỉ email khác",
        });
      }

      const countRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM workspace_memberships WHERE workspace_id = $1 AND status = 'ACTIVE'`,
        [wsId],
      );
      if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_WORKSPACE_MEMBERS) {
        throw new ForbiddenException({
          code: ErrorCode.WORKSPACE_MEMBER_LIMIT_EXCEEDED,
          message: "Workspace đã đạt giới hạn thành viên tối đa",
        });
      }

      await client.query(
        `INSERT INTO workspace_memberships (id, workspace_id, user_id, role, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         ON CONFLICT (workspace_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, status = 'ACTIVE'`,
        [crypto.randomUUID(), wsId, input.userId, inv.role],
      );

      if (inv.role === "GUEST") {
        const grants = inv.scoped_resource_grants;
        for (const channelId of grants.channelIds ?? []) {
          await client.query(
            `INSERT INTO guest_resource_grants (workspace_id, user_id, resource_type, resource_id, granted_by)
             VALUES ($1, $2, 'CHANNEL', $3, $4)
             ON CONFLICT DO NOTHING`,
            [wsId, input.userId, channelId, inv.created_by],
          );
          await client.query(
            `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
             VALUES ($1, $2, $3, 'MEMBER')
             ON CONFLICT DO NOTHING`,
            [wsId, channelId, input.userId],
          );
        }
        for (const docId of grants.docIds ?? []) {
          await client.query(
            `INSERT INTO guest_resource_grants (workspace_id, user_id, resource_type, resource_id, granted_by)
             VALUES ($1, $2, 'DOC', $3, $4)
             ON CONFLICT DO NOTHING`,
            [wsId, input.userId, docId, inv.created_by],
          );
        }
        for (const wikiSpaceId of grants.wikiSpaceIds ?? []) {
          await client.query(
            `INSERT INTO guest_resource_grants (workspace_id, user_id, resource_type, resource_id, granted_by)
             VALUES ($1, $2, 'WIKI_SPACE', $3, $4)
             ON CONFLICT DO NOTHING`,
            [wsId, input.userId, wikiSpaceId, inv.created_by],
          );
        }
      } else {
        // Thành viên thường tự động tham gia #general
        const genRes = await client.query<{ id: string }>(
          `SELECT id FROM channels WHERE workspace_id = $1 AND name = 'general' AND type = 'PUBLIC' LIMIT 1`,
          [wsId],
        );
        if (genRes.rows[0]) {
          await client.query(
            `INSERT INTO channel_members (workspace_id, channel_id, user_id, role)
             VALUES ($1, $2, $3, 'MEMBER')
             ON CONFLICT DO NOTHING`,
            [wsId, genRes.rows[0].id, input.userId],
          );
        }
      }

      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'INVITE_ACCEPTED', 'workspace_invite', $3, $4::jsonb, $5)`,
        [wsId, input.userId, inv.id, JSON.stringify({ role: inv.role }), input.ipAddress],
      );

      return inv.role;
    });

    return { workspaceId: wsId, role };
  }

  async revokeMember(input: {
    workspaceId: string;
    actorUserId: string;
    targetUserId: string;
    transferOwnerToUserId?: string;
    ipAddress: string;
  }): Promise<{ transferredWikiPageCount: number; archivedWikiPageCount: number }> {
    if (input.actorUserId === input.targetUserId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Không thể tự thu hồi quyền của chính mình",
      });
    }
    return this.deactivateMemberInternal(input);
  }

  async leaveWorkspace(input: {
    workspaceId: string;
    userId: string;
    transferOwnerToUserId?: string;
    ipAddress: string;
  }): Promise<{ transferredWikiPageCount: number; archivedWikiPageCount: number }> {
    return this.deactivateMemberInternal({
      workspaceId: input.workspaceId,
      actorUserId: input.userId,
      targetUserId: input.userId,
      transferOwnerToUserId: input.transferOwnerToUserId,
      ipAddress: input.ipAddress,
    });
  }

  private async deactivateMemberInternal(input: {
    workspaceId: string;
    actorUserId: string;
    targetUserId: string;
    transferOwnerToUserId?: string;
    ipAddress: string;
  }): Promise<{ transferredWikiPageCount: number; archivedWikiPageCount: number }> {
    const { revokedSessionIds, transferredWikiPageCount, archivedWikiPageCount } =
      await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
        const ownedWikiRes = await client.query<{ id: string }>(
          `SELECT id
           FROM documents
           WHERE workspace_id = $1
             AND type = 'WIKI_PAGE'
             AND owner_id = $2
             AND deleted_at IS NULL`,
          [input.workspaceId, input.targetUserId],
        );

        let transferredCount = 0;
        let archivedCount = 0;
        if (ownedWikiRes.rows.length > 0) {
          let replacementOwnerId: string | null = null;
          if (input.transferOwnerToUserId) {
            if (input.transferOwnerToUserId === input.targetUserId) {
              throw new BadRequestException({
                code: ErrorCode.VALIDATION_ERROR,
                message: "Người nhận chuyển quyền sở hữu phải khác thành viên bị gỡ",
              });
            }
            const explicitTarget = await client.query<{ user_id: string }>(
              `SELECT user_id
               FROM workspace_memberships
               WHERE workspace_id = $1 AND user_id = $2 AND status = 'ACTIVE' AND role <> 'GUEST'
               LIMIT 1`,
              [input.workspaceId, input.transferOwnerToUserId],
            );
            replacementOwnerId = explicitTarget.rows[0]?.user_id ?? null;
            if (!replacementOwnerId) {
              throw new BadRequestException({
                code: ErrorCode.VALIDATION_ERROR,
                message:
                  "Người nhận chuyển quyền sở hữu wiki không hợp lệ, không hoạt động hoặc là Guest",
              });
            }
          } else {
            // Ưu tiên chuyển cho OWNER workspace trước, sau đó ADMIN, rồi MEMBER (tuyệt đối không chọn GUEST)
            const suggested = await client.query<{ user_id: string }>(
              `SELECT user_id
               FROM workspace_memberships
               WHERE workspace_id = $1
                 AND user_id <> $2
                 AND status = 'ACTIVE'
                 AND role IN ('OWNER', 'ADMIN', 'MEMBER')
               ORDER BY
                 CASE role WHEN 'OWNER' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END,
                 CASE WHEN user_id = $3 THEN 0 ELSE 1 END,
                 joined_at ASC
               LIMIT 1`,
              [input.workspaceId, input.targetUserId, input.actorUserId],
            );
            replacementOwnerId = suggested.rows[0]?.user_id ?? null;
          }

          if (replacementOwnerId) {
            const transferred = await client.query<{ id: string }>(
              `UPDATE documents
               SET owner_id = $3, updated_at = now()
               WHERE workspace_id = $1
                 AND owner_id = $2
                 AND type = 'WIKI_PAGE'
                 AND deleted_at IS NULL
               RETURNING id`,
              [input.workspaceId, input.targetUserId, replacementOwnerId],
            );
            transferredCount = transferred.rows.length;

            await client.query(
              `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
               VALUES ($1, $2, 'WIKI_OWNERSHIP_AUTO_TRANSFERRED', 'user', $3, $4::jsonb, $5)`,
              [
                input.workspaceId,
                input.actorUserId,
                input.targetUserId,
                JSON.stringify({
                  fromUserId: input.targetUserId,
                  toUserId: replacementOwnerId,
                  transferredCount,
                }),
                input.ipAddress,
              ],
            );
          } else {
            // Không còn thành viên hợp lệ nào khác (vd workspace chỉ còn 1 thành viên hoặc chỉ còn Guest):
            // hạ toàn bộ trang PUBLISHED đang sở hữu về ARCHIVED để tránh mồ côi owner và cho phép vô hiệu hoá.
            const archived = await client.query<{ document_id: string }>(
              `UPDATE wiki_pages wp
               SET status = 'ARCHIVED',
                   archived_at = COALESCE(wp.archived_at, now()),
                   is_stale = FALSE,
                   updated_at = now()
               FROM documents d
               WHERE wp.workspace_id = $1
                 AND d.workspace_id = wp.workspace_id
                 AND d.id = wp.document_id
                 AND d.owner_id = $2
                 AND d.type = 'WIKI_PAGE'
                 AND d.deleted_at IS NULL
                 AND wp.status = 'PUBLISHED'
               RETURNING wp.document_id`,
              [input.workspaceId, input.targetUserId],
            );
            archivedCount = archived.rows.length;

            await client.query(
              `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
               VALUES ($1, $2, 'WIKI_PAGES_ARCHIVED_ON_SOLE_OWNER_REMOVAL', 'user', $3, $4::jsonb, $5)`,
              [
                input.workspaceId,
                input.actorUserId,
                input.targetUserId,
                JSON.stringify({
                  userId: input.targetUserId,
                  archivedCount,
                }),
                input.ipAddress,
              ],
            );
          }
        }

        const upd = await client.query<{ role: WorkspaceRole }>(
          `UPDATE workspace_memberships
           SET status = 'DISABLED'
           WHERE workspace_id = $1 AND user_id = $2 AND status = 'ACTIVE'
           RETURNING role`,
          [input.workspaceId, input.targetUserId],
        );
        if (upd.rows.length === 0) {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: "Không tìm thấy thành viên đang hoạt động",
          });
        }

        const sessRes = await client.query<{ id: string }>(
          `UPDATE refresh_sessions
           SET revoked_at = now()
           WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL
           RETURNING id`,
          [input.workspaceId, input.targetUserId],
        );

        await client.query(
          `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
           VALUES ($1, $2, $3, 'user', $4, $5::jsonb, $6)`,
          [
            input.workspaceId,
            input.actorUserId,
            input.actorUserId === input.targetUserId ? "MEMBER_LEFT_WORKSPACE" : "MEMBER_REVOKED",
            input.targetUserId,
            JSON.stringify({
              transferredWikiPageCount: transferredCount,
              archivedWikiPageCount: archivedCount,
            }),
            input.ipAddress,
          ],
        );
        return {
          revokedSessionIds: sessRes.rows.map((r) => r.id),
          transferredWikiPageCount: transferredCount,
          archivedWikiPageCount: archivedCount,
        };
      });

    await Promise.all([
      this.redis.set(`revoked:user:${input.workspaceId}:${input.targetUserId}`, "1", "EX", 15 * 60),
      ...revokedSessionIds.map((sid) =>
        this.redis.set(`revoked:session:${sid}`, "1", "EX", 15 * 60),
      ),
    ]);

    // Phát ctrl:revoke lên Gateway để cắt ngay mọi WS của user bị thu hồi (NFR-06 <= 2s)
    await this.redis.publish(
      `ws:${input.workspaceId}:ctrl`,
      JSON.stringify({
        v: 1,
        type: "ctrl:revoke",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: {
          reason: "USER_REVOKED",
          workspaceId: input.workspaceId,
          userId: input.targetUserId,
          revokedAtMs: Date.now(),
        },
      }),
    );

    return { transferredWikiPageCount, archivedWikiPageCount };
  }

  async createChannel(input: {
    workspaceId: string;
    actorUserId: string;
    name: string;
    type: "PUBLIC" | "PRIVATE";
  }) {
    const channelId = crypto.randomUUID();
    await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await client.query(
        `INSERT INTO channels (id, workspace_id, type, name) VALUES ($1, $2, $3, $4)`,
        [channelId, input.workspaceId, input.type, input.name.trim()],
      );
      await client.query(
        `INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)`,
        [channelId, input.workspaceId],
      );
      await client.query(
        `INSERT INTO channel_members (workspace_id, channel_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')`,
        [input.workspaceId, channelId, input.actorUserId],
      );
    });
    return {
      id: channelId,
      name: input.name.trim(),
      type: input.type,
      memberCount: 1,
      isLargeChannel: false,
    };
  }

  async listVisibleChannels(workspaceId: string, userId: string, role: WorkspaceRole) {
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      if (role === "GUEST") {
        // Guest CHỈ thấy kênh được gán tường minh trong guest_resource_grants + channel_members
        const res = await client.query<{
          id: string;
          name: string;
          type: string;
          is_member: boolean;
          last_seq: string;
          member_count: number;
        }>(
          `SELECT c.id, c.name, c.type, true AS is_member, COALESCE(cs.last_seq, 0)::text AS last_seq,
                  COALESCE(
                    (SELECT SUM(b.member_count)::int
                     FROM channel_member_buckets b
                     WHERE b.workspace_id = c.workspace_id AND b.channel_id = c.id),
                    c.member_count
                  ) AS member_count
           FROM guest_resource_grants g
           JOIN channels c ON c.id = g.resource_id AND c.workspace_id = g.workspace_id
           LEFT JOIN channel_sequences cs ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id
           WHERE g.workspace_id = $1 AND g.user_id = $2 AND g.resource_type = 'CHANNEL'
           ORDER BY c.created_at ASC`,
          [workspaceId, userId],
        );
        return res.rows.map((r) => {
          const memberCount = Number(r.member_count ?? 0);
          return {
            id: r.id,
            name: r.name,
            type: r.type,
            isMember: r.is_member,
            lastSeq: Number(r.last_seq),
            memberCount,
            isLargeChannel: memberCount > LARGE_CHANNEL_THRESHOLD,
          };
        });
      }

      const res = await client.query<{
        id: string;
        name: string;
        type: string;
        is_member: boolean;
        last_seq: string;
        member_count: number;
      }>(
        `SELECT DISTINCT ON (c.id)
                c.id,
                c.name,
                c.type,
                (cm.user_id IS NOT NULL) AS is_member,
                COALESCE(cs.last_seq, 0)::text AS last_seq,
                COALESCE(
                  (SELECT SUM(b.member_count)::int
                   FROM channel_member_buckets b
                   WHERE b.workspace_id = c.workspace_id AND b.channel_id = c.id),
                  c.member_count
                ) AS member_count
         FROM channels c
         LEFT JOIN channel_members cm
           ON cm.workspace_id = c.workspace_id AND cm.channel_id = c.id AND cm.user_id = $2
         LEFT JOIN channel_sequences cs
           ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id
         WHERE c.workspace_id = $1 AND (c.type = 'PUBLIC' OR cm.user_id IS NOT NULL)
         ORDER BY c.id ASC`,
        [workspaceId, userId],
      );
      return res.rows.map((r) => {
        const memberCount = Number(r.member_count ?? 0);
        return {
          id: r.id,
          name: r.name,
          type: r.type,
          isMember: r.is_member,
          lastSeq: Number(r.last_seq),
          memberCount,
          isLargeChannel: memberCount > LARGE_CHANNEL_THRESHOLD,
        };
      });
    });
  }

  async getChannelForUser(
    workspaceId: string,
    channelId: string,
    userId: string,
    role: WorkspaceRole,
  ) {
    const channel = await this.dbService.withTenant(workspaceId, async ({ client }) => {
      if (role === "GUEST") {
        const res = await client.query<{
          id: string;
          name: string;
          type: string;
          member_count: number;
        }>(
          `SELECT c.id, c.name, c.type,
                  COALESCE(
                    (SELECT SUM(b.member_count)::int
                     FROM channel_member_buckets b
                     WHERE b.workspace_id = c.workspace_id AND b.channel_id = c.id),
                    c.member_count
                  ) AS member_count
           FROM guest_resource_grants g
           JOIN channels c ON c.id = g.resource_id AND c.workspace_id = g.workspace_id
           WHERE g.workspace_id = $1 AND g.user_id = $2 AND g.resource_type = 'CHANNEL' AND c.id = $3
           LIMIT 1`,
          [workspaceId, userId, channelId],
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          id: r.id,
          name: r.name,
          type: r.type,
          memberCount: Number(r.member_count ?? 0),
          isLargeChannel: Number(r.member_count ?? 0) > LARGE_CHANNEL_THRESHOLD,
        };
      }

      const res = await client.query<{
        id: string;
        name: string;
        type: string;
        member_count: number;
      }>(
        `SELECT c.id, c.name, c.type,
                COALESCE(
                  (SELECT SUM(b.member_count)::int
                   FROM channel_member_buckets b
                   WHERE b.workspace_id = c.workspace_id AND b.channel_id = c.id),
                  c.member_count
                ) AS member_count
         FROM channels c
         LEFT JOIN channel_members cm
           ON cm.workspace_id = c.workspace_id AND cm.channel_id = c.id AND cm.user_id = $2
         WHERE c.workspace_id = $1 AND c.id = $3 AND (c.type = 'PUBLIC' OR cm.user_id IS NOT NULL)
         LIMIT 1`,
        [workspaceId, userId, channelId],
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        id: r.id,
        name: r.name,
        type: r.type,
        memberCount: Number(r.member_count ?? 0),
        isLargeChannel: Number(r.member_count ?? 0) > LARGE_CHANNEL_THRESHOLD,
      };
    });

    if (!channel) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Không tìm thấy tài nguyên",
      });
    }
    return channel;
  }

  /**
   * Placeholder Search cho GĐ2b: chứng minh mọi truy vấn tìm kiếm tương lai đều lọc theo
   * guest_resource_grants & quyền thành viên ngay ở tầng DB (không lộ tài nguyên hoặc totalHits thô).
   */
  async searchResourcesPlaceholder(
    workspaceId: string,
    userId: string,
    role: WorkspaceRole,
    query: string,
  ) {
    const visibleChannels = await this.listVisibleChannels(workspaceId, userId, role);
    const q = query.trim().toLowerCase();
    const matched = visibleChannels.filter((c) => !q || c.name.toLowerCase().includes(q));
    return {
      items: matched.map((c) => ({ resourceType: "CHANNEL", id: c.id, title: c.name })),
      returnedCount: matched.length,
    };
  }
}
