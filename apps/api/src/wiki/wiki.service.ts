import crypto from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import type { Redis } from "ioredis";
import * as Y from "yjs";
import {
  ErrorCode,
  mergeUpdatesInChunks,
  type DocRole,
  type WikiPageStatus,
  type WikiSpaceAclMode,
  type WikiSpaceRole,
  type WorkspaceRole,
} from "@nexushub/shared";
import { DatabaseService } from "../database/database.service.js";
import { computeEffectiveDocRoleFromRow, DocsService } from "../docs/docs.service.js";
import { API_REDIS } from "../health/health.constants.js";

export interface WikiSpaceDto {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  aclMode: WikiSpaceAclMode;
  verifyIntervalDays: number;
  createdBy: string;
  mySpaceRole: WikiSpaceRole | null;
  canAdmin: boolean;
  canEdit: boolean;
  pageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WikiPageTreeItem {
  id: string;
  spaceId: string;
  workspaceId: string;
  title: string;
  parentDocumentId: string | null;
  sortOrder: number;
  childCount: number;
  status: WikiPageStatus;
  ownerId: string;
  ownerName: string;
  aclMode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
  defaultRole: "EDITOR" | "COMMENTER" | "VIEWER";
  myRole: DocRole;
  publishedAt: string | null;
  verifiedAt: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifyDueAt: string | null;
  isStale: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WikiBacklinkItem {
  sourceDocumentId: string;
  sourceSpaceId: string;
  sourceSpaceName: string;
  sourceTitle: string;
  sourceStatus: WikiPageStatus;
  createdAt: string;
}

function toSpaceSlug(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const prefix = base.length >= 2 ? base : "space";
  return `${prefix}-${crypto.randomUUID().slice(0, 6)}`;
}

@Injectable()
export class WikiService {
  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(API_REDIS) private readonly redis: Redis,
    @Inject(DocsService) private readonly docsService: DocsService,
  ) {}

  private async publishDocRevokeSignals(
    workspaceId: string,
    targets: Array<{
      userId: string;
      docId: string;
      reason: "DOC_ROLE_CHANGED" | "DOC_ACCESS_REVOKED";
      newRole: DocRole;
    }>,
  ): Promise<void> {
    if (targets.length === 0) return;
    await Promise.all(
      targets.map((t) =>
        this.redis.publish(
          `ws:${workspaceId}:ctrl`,
          JSON.stringify({
            v: 1,
            type: "ctrl:revoke",
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: {
              reason: t.reason,
              workspaceId,
              docId: t.docId,
              userId: t.userId,
              newRole: t.newRole,
              revokedAtMs: Date.now(),
            },
          }),
        ),
      ),
    );
  }

  private async ensureSpaceVisibleTx(
    client: PoolClient,
    workspaceId: string,
    spaceId: string,
    userId: string,
    wsRole: WorkspaceRole,
  ): Promise<{
    space: {
      id: string;
      slug: string;
      name: string;
      description: string;
      aclMode: WikiSpaceAclMode;
      verifyIntervalDays: number;
      createdBy: string;
      createdAt: Date;
      updatedAt: Date;
    };
    mySpaceRole: WikiSpaceRole | null;
    canAdmin: boolean;
    canEdit: boolean;
  }> {
    const res = await client.query<{
      id: string;
      slug: string;
      name: string;
      description: string;
      acl_mode: WikiSpaceAclMode;
      verify_interval_days: number;
      created_by: string;
      created_at: Date;
      updated_at: Date;
      member_role: WikiSpaceRole | null;
      has_space_guest_grant: boolean;
      has_any_page_access: boolean;
    }>(
      `SELECT s.id, s.slug, s.name, s.description, s.acl_mode, s.verify_interval_days,
              s.created_by, s.created_at, s.updated_at,
              wsm.role AS member_role,
              (sg.resource_id IS NOT NULL) AS has_space_guest_grant,
              CASE
                WHEN $4::text <> 'GUEST' AND (s.acl_mode = 'WORKSPACE' OR wsm.role IS NOT NULL)
                THEN FALSE
                ELSE EXISTS (
                  SELECT 1
                  FROM wiki_pages wp
                  JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
                  LEFT JOIN guest_resource_grants gd
                    ON gd.workspace_id = d.workspace_id
                   AND gd.user_id = $3
                   AND gd.resource_type = 'DOC'
                   AND gd.resource_id = d.id
                  WHERE wp.workspace_id = s.workspace_id
                    AND wp.space_id = s.id
                    AND d.deleted_at IS NULL
                    AND (d.owner_id = $3 OR gd.resource_id IS NOT NULL)
                )
              END AS has_any_page_access
       FROM wiki_spaces s
       LEFT JOIN wiki_space_members wsm
         ON wsm.workspace_id = s.workspace_id AND wsm.space_id = s.id AND wsm.user_id = $3
       LEFT JOIN guest_resource_grants sg
         ON sg.workspace_id = s.workspace_id
        AND sg.user_id = $3
        AND sg.resource_type = 'WIKI_SPACE'
        AND sg.resource_id = s.id
       WHERE s.workspace_id = $1 AND s.id = $2
       LIMIT 1`,
      [workspaceId, spaceId, userId, wsRole],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Không tìm thấy không gian wiki",
      });
    }

    if (wsRole === "GUEST") {
      const guestVisible =
        (row.acl_mode === "WORKSPACE" && row.has_space_guest_grant) || row.has_any_page_access;
      if (!guestVisible) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy không gian wiki",
        });
      }
      return {
        space: {
          id: row.id,
          slug: row.slug,
          name: row.name,
          description: row.description,
          aclMode: row.acl_mode,
          verifyIntervalDays: Number(row.verify_interval_days),
          createdBy: row.created_by,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        },
        mySpaceRole: null,
        canAdmin: false,
        canEdit: false,
      };
    }

    if (row.acl_mode === "RESTRICTED" && !row.member_role && !row.has_any_page_access) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Không tìm thấy không gian wiki",
      });
    }

    const canAdmin =
      row.member_role === "ADMIN" ||
      (row.acl_mode === "WORKSPACE" && (wsRole === "OWNER" || wsRole === "ADMIN"));
    const canEdit =
      canAdmin ||
      row.member_role === "EDITOR" ||
      (row.acl_mode === "WORKSPACE" && row.member_role !== "VIEWER");

    return {
      space: {
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        aclMode: row.acl_mode,
        verifyIntervalDays: Number(row.verify_interval_days),
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      mySpaceRole: row.member_role,
      canAdmin,
      canEdit,
    };
  }

  async listSpaces(input: {
    workspaceId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<WikiSpaceDto[]> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const res = await client.query<{
        id: string;
        workspace_id: string;
        slug: string;
        name: string;
        description: string;
        acl_mode: WikiSpaceAclMode;
        verify_interval_days: number;
        created_by: string;
        created_at: Date;
        updated_at: Date;
        member_role: WikiSpaceRole | null;
        has_space_guest_grant: boolean;
        has_any_page_grant: boolean;
        has_owned_page: boolean;
        page_count: string;
      }>(
        `SELECT s.id, s.workspace_id, s.slug, s.name, s.description, s.acl_mode,
                s.verify_interval_days, s.created_by, s.created_at, s.updated_at,
                wsm.role AS member_role,
                (sg.resource_id IS NOT NULL) AS has_space_guest_grant,
                EXISTS (
                  SELECT 1 FROM wiki_pages wp
                  JOIN guest_resource_grants gd
                    ON gd.workspace_id = wp.workspace_id
                   AND gd.user_id = $2
                   AND gd.resource_type = 'DOC'
                   AND gd.resource_id = wp.document_id
                  WHERE wp.workspace_id = s.workspace_id AND wp.space_id = s.id
                ) AS has_any_page_grant,
                EXISTS (
                  SELECT 1 FROM wiki_pages wp
                  JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
                  WHERE wp.workspace_id = s.workspace_id AND wp.space_id = s.id
                    AND d.owner_id = $2 AND d.deleted_at IS NULL
                ) AS has_owned_page,
                (
                  SELECT count(*)
                  FROM wiki_pages wp
                  JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
                  WHERE wp.workspace_id = s.workspace_id AND wp.space_id = s.id
                    AND d.deleted_at IS NULL AND wp.status <> 'ARCHIVED'
                )::text AS page_count
         FROM wiki_spaces s
         LEFT JOIN wiki_space_members wsm
           ON wsm.workspace_id = s.workspace_id AND wsm.space_id = s.id AND wsm.user_id = $2
         LEFT JOIN guest_resource_grants sg
           ON sg.workspace_id = s.workspace_id
          AND sg.user_id = $2
          AND sg.resource_type = 'WIKI_SPACE'
          AND sg.resource_id = s.id
         WHERE s.workspace_id = $1
         ORDER BY s.created_at ASC`,
        [input.workspaceId, input.userId],
      );

      const items: WikiSpaceDto[] = [];
      for (const r of res.rows) {
        if (input.wsRole === "GUEST") {
          const ok =
            (r.acl_mode === "WORKSPACE" && r.has_space_guest_grant) || r.has_any_page_grant;
          if (!ok) continue;
        } else if (r.acl_mode === "RESTRICTED" && !r.member_role && !r.has_owned_page) {
          continue;
        }

        const canAdmin =
          input.wsRole !== "GUEST" &&
          (r.member_role === "ADMIN" ||
            (r.acl_mode === "WORKSPACE" && (input.wsRole === "OWNER" || input.wsRole === "ADMIN")));
        const canEdit =
          input.wsRole !== "GUEST" &&
          (canAdmin ||
            r.member_role === "EDITOR" ||
            (r.acl_mode === "WORKSPACE" && r.member_role !== "VIEWER"));

        items.push({
          id: r.id,
          workspaceId: r.workspace_id,
          slug: r.slug,
          name: r.name,
          description: r.description,
          aclMode: r.acl_mode,
          verifyIntervalDays: Number(r.verify_interval_days),
          createdBy: r.created_by,
          mySpaceRole: r.member_role,
          canAdmin,
          canEdit,
          pageCount: Number(r.page_count),
          createdAt: r.created_at.toISOString(),
          updatedAt: r.updated_at.toISOString(),
        });
      }
      return items;
    });
  }

  async createSpace(input: {
    workspaceId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    name: string;
    slug?: string;
    description: string;
    aclMode: WikiSpaceAclMode;
    verifyIntervalDays: number;
    ipAddress: string;
  }): Promise<WikiSpaceDto> {
    if (input.wsRole === "GUEST") {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Khách mời không có quyền tạo không gian wiki",
      });
    }
    const spaceId = crypto.randomUUID();
    const slug = input.slug?.trim().toLowerCase() || toSpaceSlug(input.name);

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ins = await client.query<{ created_at: Date; updated_at: Date }>(
        `INSERT INTO wiki_spaces (id, workspace_id, slug, name, description, acl_mode, verify_interval_days, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING created_at, updated_at`,
        [
          spaceId,
          input.workspaceId,
          slug,
          input.name.trim(),
          input.description.trim(),
          input.aclMode,
          input.verifyIntervalDays,
          input.actorUserId,
        ],
      );
      await client.query(
        `INSERT INTO wiki_space_members (workspace_id, space_id, user_id, role, granted_by)
         VALUES ($1, $2, $3, 'ADMIN', $3)
         ON CONFLICT (workspace_id, space_id, user_id) DO UPDATE SET role = 'ADMIN'`,
        [input.workspaceId, spaceId, input.actorUserId],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'WIKI_SPACE_CREATED', 'wiki_space', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          spaceId,
          JSON.stringify({
            slug,
            aclMode: input.aclMode,
            verifyIntervalDays: input.verifyIntervalDays,
          }),
          input.ipAddress,
        ],
      );

      return {
        id: spaceId,
        workspaceId: input.workspaceId,
        slug,
        name: input.name.trim(),
        description: input.description.trim(),
        aclMode: input.aclMode,
        verifyIntervalDays: input.verifyIntervalDays,
        createdBy: input.actorUserId,
        mySpaceRole: "ADMIN",
        canAdmin: true,
        canEdit: true,
        pageCount: 0,
        createdAt: ins.rows[0]!.created_at.toISOString(),
        updatedAt: ins.rows[0]!.updated_at.toISOString(),
      };
    });
  }

  async updateSpace(input: {
    workspaceId: string;
    spaceId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    name?: string;
    description?: string;
    aclMode?: WikiSpaceAclMode;
    verifyIntervalDays?: number;
  }): Promise<{
    id: string;
    name: string;
    description: string;
    aclMode: WikiSpaceAclMode;
    verifyIntervalDays: number;
  }> {
    const out = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ctx = await this.ensureSpaceVisibleTx(
        client,
        input.workspaceId,
        input.spaceId,
        input.actorUserId,
        input.wsRole,
      );
      if (!ctx.canAdmin) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ quản trị viên không gian wiki mới được sửa cấu hình",
        });
      }

      const nextName = input.name?.trim() ?? ctx.space.name;
      const nextDesc = input.description?.trim() ?? ctx.space.description;
      const nextAclMode = input.aclMode ?? ctx.space.aclMode;
      const nextInterval = input.verifyIntervalDays ?? ctx.space.verifyIntervalDays;

      await client.query(
        `UPDATE wiki_spaces
         SET name = $3, description = $4, acl_mode = $5, verify_interval_days = $6, updated_at = now()
         WHERE workspace_id = $1 AND id = $2`,
        [input.workspaceId, input.spaceId, nextName, nextDesc, nextAclMode, nextInterval],
      );

      const affectedDocs =
        nextAclMode !== ctx.space.aclMode
          ? (
              await client.query<{ document_id: string }>(
                `SELECT wp.document_id
                 FROM wiki_pages wp
                 JOIN documents d ON d.id = wp.document_id
                 WHERE wp.workspace_id = $1 AND wp.space_id = $2 AND d.deleted_at IS NULL`,
                [input.workspaceId, input.spaceId],
              )
            ).rows.map((r) => r.document_id)
          : [];

      const memberIds =
        affectedDocs.length > 0
          ? (
              await client.query<{ user_id: string }>(
                `SELECT user_id FROM workspace_memberships WHERE workspace_id = $1 AND status = 'ACTIVE'`,
                [input.workspaceId],
              )
            ).rows.map((r) => r.user_id)
          : [];

      return {
        id: input.spaceId,
        name: nextName,
        description: nextDesc,
        aclMode: nextAclMode,
        verifyIntervalDays: nextInterval,
        affectedDocs,
        memberIds,
      };
    });

    if (out.affectedDocs.length > 0) {
      const signals: Array<{
        userId: string;
        docId: string;
        reason: "DOC_ROLE_CHANGED" | "DOC_ACCESS_REVOKED";
        newRole: DocRole;
      }> = [];
      for (const docId of out.affectedDocs) {
        for (const uid of out.memberIds) {
          const check = await this.docsService.checkDocAccessInternal({
            workspaceId: input.workspaceId,
            docId,
            userId: uid,
          });
          signals.push({
            userId: uid,
            docId,
            reason: check.role === "NONE" ? "DOC_ACCESS_REVOKED" : "DOC_ROLE_CHANGED",
            newRole: check.role,
          });
        }
      }
      await this.publishDocRevokeSignals(input.workspaceId, signals);
    }

    return {
      id: out.id,
      name: out.name,
      description: out.description,
      aclMode: out.aclMode,
      verifyIntervalDays: out.verifyIntervalDays,
    };
  }

  async listSpaceMembers(input: {
    workspaceId: string;
    spaceId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<Array<{ userId: string; displayName: string; email: string; role: WikiSpaceRole }>> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.ensureSpaceVisibleTx(
        client,
        input.workspaceId,
        input.spaceId,
        input.userId,
        input.wsRole,
      );
      if (input.wsRole === "GUEST") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Khách mời không được xem danh sách thành viên không gian",
        });
      }
      const res = await client.query<{
        user_id: string;
        display_name: string;
        email: string;
        role: WikiSpaceRole;
      }>(
        `SELECT wsm.user_id, u.display_name, u.email, wsm.role
         FROM wiki_space_members wsm
         JOIN users u ON u.id = wsm.user_id
         WHERE wsm.workspace_id = $1 AND wsm.space_id = $2
         ORDER BY wsm.created_at ASC`,
        [input.workspaceId, input.spaceId],
      );
      return res.rows.map((r) => ({
        userId: r.user_id,
        displayName: r.display_name,
        email: r.email,
        role: r.role,
      }));
    });
  }

  async setSpaceMember(input: {
    workspaceId: string;
    spaceId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    targetUserId: string;
    role: WikiSpaceRole;
    ipAddress: string;
  }): Promise<{ spaceId: string; userId: string; role: WikiSpaceRole }> {
    const docIds = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ctx = await this.ensureSpaceVisibleTx(
        client,
        input.workspaceId,
        input.spaceId,
        input.actorUserId,
        input.wsRole,
      );
      if (!ctx.canAdmin) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ quản trị viên không gian mới được cấp quyền thành viên",
        });
      }

      const mRes = await client.query<{ status: string; role: WorkspaceRole }>(
        `SELECT status, role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
        [input.workspaceId, input.targetUserId],
      );
      const member = mRes.rows[0];
      if (!member || member.status !== "ACTIVE" || member.role === "GUEST") {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Thành viên đích không hoạt động hoặc là tài khoản khách",
        });
      }

      await client.query(
        `INSERT INTO wiki_space_members (workspace_id, space_id, user_id, role, granted_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (workspace_id, space_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, updated_at = now()`,
        [input.workspaceId, input.spaceId, input.targetUserId, input.role, input.actorUserId],
      );

      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'WIKI_SPACE_MEMBER_SET', 'wiki_space', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          input.spaceId,
          JSON.stringify({ targetUserId: input.targetUserId, role: input.role }),
          input.ipAddress,
        ],
      );

      const docsRes = await client.query<{ document_id: string }>(
        `SELECT wp.document_id
         FROM wiki_pages wp
         JOIN documents d ON d.id = wp.document_id
         WHERE wp.workspace_id = $1 AND wp.space_id = $2 AND d.deleted_at IS NULL`,
        [input.workspaceId, input.spaceId],
      );
      return docsRes.rows.map((r) => r.document_id);
    });

    await this.revalidateSpaceUserDocs(input.workspaceId, input.targetUserId, docIds);
    return { spaceId: input.spaceId, userId: input.targetUserId, role: input.role };
  }

  async removeSpaceMember(input: {
    workspaceId: string;
    spaceId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    targetUserId: string;
    ipAddress: string;
  }): Promise<{ spaceId: string; userId: string }> {
    const docIds = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ctx = await this.ensureSpaceVisibleTx(
        client,
        input.workspaceId,
        input.spaceId,
        input.actorUserId,
        input.wsRole,
      );
      if (!ctx.canAdmin) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ quản trị viên không gian mới được gỡ thành viên",
        });
      }

      await client.query(
        `DELETE FROM wiki_space_members WHERE workspace_id = $1 AND space_id = $2 AND user_id = $3`,
        [input.workspaceId, input.spaceId, input.targetUserId],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'WIKI_SPACE_MEMBER_REMOVED', 'wiki_space', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          input.spaceId,
          JSON.stringify({ targetUserId: input.targetUserId }),
          input.ipAddress,
        ],
      );

      const docsRes = await client.query<{ document_id: string }>(
        `SELECT wp.document_id
         FROM wiki_pages wp
         JOIN documents d ON d.id = wp.document_id
         WHERE wp.workspace_id = $1 AND wp.space_id = $2 AND d.deleted_at IS NULL`,
        [input.workspaceId, input.spaceId],
      );
      return docsRes.rows.map((r) => r.document_id);
    });

    await this.revalidateSpaceUserDocs(input.workspaceId, input.targetUserId, docIds);
    return { spaceId: input.spaceId, userId: input.targetUserId };
  }

  private async revalidateSpaceUserDocs(
    workspaceId: string,
    targetUserId: string,
    docIds: string[],
  ): Promise<void> {
    if (docIds.length === 0) return;
    const signals: Array<{
      userId: string;
      docId: string;
      reason: "DOC_ROLE_CHANGED" | "DOC_ACCESS_REVOKED";
      newRole: DocRole;
    }> = [];
    for (const docId of docIds) {
      const effective = await this.docsService.checkDocAccessInternal({
        workspaceId,
        docId,
        userId: targetUserId,
      });
      signals.push({
        userId: targetUserId,
        docId,
        reason: effective.role === "NONE" ? "DOC_ACCESS_REVOKED" : "DOC_ROLE_CHANGED",
        newRole: effective.role,
      });
    }
    await this.publishDocRevokeSignals(workspaceId, signals);
  }

  async getSpaceTree(input: {
    workspaceId: string;
    spaceId: string;
    userId: string;
    wsRole: WorkspaceRole;
    includeArchived?: boolean;
    parentId?: string;
    limit?: number;
    offset?: number;
  }) {
    const includeArchived = Boolean(input.includeArchived);
    const parentMode = input.parentId === "root" ? "root" : input.parentId ? "child" : "all";
    const parentUuid = parentMode === "child" ? input.parentId! : null;
    const limit =
      input.limit !== undefined ? Math.max(1, Math.min(20_000, Math.floor(input.limit))) : null;
    const offset = input.offset !== undefined ? Math.max(0, Math.floor(input.offset)) : 0;

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ctx = await this.ensureSpaceVisibleTx(
        client,
        input.workspaceId,
        input.spaceId,
        input.userId,
        input.wsRole,
      );

      const whereClauses = [
        `wp.workspace_id = $1`,
        `wp.space_id = $2`,
        `d.deleted_at IS NULL`,
        `($3::boolean = TRUE OR wp.status <> 'ARCHIVED')`,
      ];
      const baseParams: unknown[] = [input.workspaceId, input.spaceId, includeArchived];

      if (parentMode === "root") {
        whereClauses.push(`wp.parent_document_id IS NULL`);
      } else if (parentMode === "child") {
        baseParams.push(parentUuid);
        whereClauses.push(`wp.parent_document_id = $${baseParams.length}::uuid`);
      }

      const whereSql = whereClauses.join("\n            AND ");
      const isPaginatedOrFiltered = limit !== null || parentMode !== "all";
      let totalCount = 0;
      if (isPaginatedOrFiltered) {
        const countRes = await client.query<{ c: string }>(
          `SELECT count(*)::text AS c
           FROM wiki_pages wp
           JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
           WHERE ${whereSql}`,
          baseParams,
        );
        totalCount = Number(countRes.rows[0]?.c ?? 0);
      }

      const pageParams = [...baseParams];
      let limitSql = "";
      if (limit !== null) {
        pageParams.push(limit + 1);
        const limIdx = pageParams.length;
        pageParams.push(offset);
        const offIdx = pageParams.length;
        limitSql = `\n         LIMIT $${limIdx} OFFSET $${offIdx}`;
      }

      const res = await client.query<{
        id: string;
        workspace_id: string;
        space_id: string;
        title: string;
        parent_document_id: string | null;
        sort_order: number;
        status: WikiPageStatus;
        owner_id: string;
        acl_mode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
        default_role: "EDITOR" | "COMMENTER" | "VIEWER";
        published_at: Date | null;
        verified_at: Date | null;
        verified_by: string | null;
        verify_due_at: Date | null;
        is_stale: boolean;
        archived_at: Date | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT d.id, d.workspace_id, wp.space_id, d.title, wp.parent_document_id, wp.sort_order,
                wp.status, d.owner_id, d.acl_mode, d.default_role,
                wp.published_at, wp.verified_at, wp.verified_by,
                wp.verify_due_at, wp.is_stale, wp.archived_at, wp.created_at, d.updated_at
         FROM wiki_pages wp
         JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
         WHERE ${whereSql}
         ORDER BY wp.sort_order ASC, wp.created_at ASC${limitSql}`,
        pageParams,
      );

      const hasMore = limit !== null && res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
      if (!isPaginatedOrFiltered) {
        totalCount = rows.length;
      }

      const childCountMap = new Map<string, number>();
      if (isPaginatedOrFiltered && rows.length > 0) {
        const childCntRes = await client.query<{ parent_document_id: string; cnt: number }>(
          `SELECT wp.parent_document_id, count(*)::int AS cnt
           FROM wiki_pages wp
           JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
           WHERE wp.workspace_id = $1
             AND wp.space_id = $2
             AND d.deleted_at IS NULL
             AND ($3::boolean = TRUE OR wp.status <> 'ARCHIVED')
             AND wp.parent_document_id = ANY($4::uuid[])
           GROUP BY wp.parent_document_id`,
          [input.workspaceId, input.spaceId, includeArchived, rows.map((r) => r.id)],
        );
        for (const c of childCntRes.rows) {
          childCountMap.set(c.parent_document_id, Number(c.cnt));
        }
      } else {
        for (const r of rows) {
          if (r.parent_document_id) {
            childCountMap.set(
              r.parent_document_id,
              (childCountMap.get(r.parent_document_id) ?? 0) + 1,
            );
          }
        }
      }

      // Tải riêng ACL của user, guest grants (nếu là GUEST) và display_name theo lô distinct UUID
      // trong cùng withTenantTx để giữ FORCE RLS và không phát sinh N+1 query.
      const aclRes = await client.query<{ document_id: string; role: DocRole }>(
        `SELECT document_id, role FROM doc_acls WHERE workspace_id = $1 AND user_id = $2`,
        [input.workspaceId, input.userId],
      );
      const explicitAclMap = new Map<string, DocRole>();
      for (const a of aclRes.rows) explicitAclMap.set(a.document_id, a.role);

      const guestDocGrantSet = new Set<string>();
      let hasSpaceGuestGrant = false;
      if (input.wsRole === "GUEST") {
        const gRes = await client.query<{ resource_type: string; resource_id: string }>(
          `SELECT resource_type, resource_id
           FROM guest_resource_grants
           WHERE workspace_id = $1 AND user_id = $2`,
          [input.workspaceId, input.userId],
        );
        for (const g of gRes.rows) {
          if (g.resource_type === "DOC") guestDocGrantSet.add(g.resource_id);
          if (g.resource_type === "WIKI_SPACE" && g.resource_id === input.spaceId) {
            hasSpaceGuestGrant = true;
          }
        }
      }

      const distinctUserIds = new Set<string>();
      for (const r of rows) {
        distinctUserIds.add(r.owner_id);
        if (r.verified_by) distinctUserIds.add(r.verified_by);
      }
      const userNameMap = new Map<string, string>();
      if (distinctUserIds.size > 0) {
        const usersRes = await client.query<{ id: string; display_name: string }>(
          `SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])`,
          [Array.from(distinctUserIds)],
        );
        for (const u of usersRes.rows) userNameMap.set(u.id, u.display_name);
      }

      const pages: WikiPageTreeItem[] = [];
      for (const r of rows) {
        const myRole = computeEffectiveDocRoleFromRow({
          userId: input.userId,
          wsRole: input.wsRole,
          ownerId: r.owner_id,
          aclMode: r.acl_mode,
          defaultRole: r.default_role,
          explicitRole: explicitAclMap.get(r.id) ?? null,
          hasGuestGrant: guestDocGrantSet.has(r.id),
          wikiStatus: r.status,
          spaceAclMode: ctx.space.aclMode,
          spaceMemberRole: ctx.mySpaceRole,
          hasSpaceGuestGrant,
        });
        if (myRole === "NONE") continue;
        pages.push({
          id: r.id,
          spaceId: r.space_id,
          workspaceId: r.workspace_id,
          title: r.title,
          parentDocumentId: r.parent_document_id,
          sortOrder: Number(r.sort_order ?? 0),
          childCount: childCountMap.get(r.id) ?? 0,
          status: r.status,
          ownerId: r.owner_id,
          ownerName: userNameMap.get(r.owner_id) ?? "Thành viên",
          aclMode: r.acl_mode,
          defaultRole: r.default_role,
          myRole,
          publishedAt: r.published_at ? r.published_at.toISOString() : null,
          verifiedAt: r.verified_at ? r.verified_at.toISOString() : null,
          verifiedBy: r.verified_by,
          verifiedByName: r.verified_by ? (userNameMap.get(r.verified_by) ?? null) : null,
          verifyDueAt: r.verify_due_at ? r.verify_due_at.toISOString() : null,
          isStale: Boolean(r.is_stale),
          archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
          createdAt: r.created_at.toISOString(),
          updatedAt: r.updated_at.toISOString(),
        });
      }

      return {
        space: {
          id: ctx.space.id,
          slug: ctx.space.slug,
          name: ctx.space.name,
          description: ctx.space.description,
          aclMode: ctx.space.aclMode,
          verifyIntervalDays: ctx.space.verifyIntervalDays,
          mySpaceRole: ctx.mySpaceRole,
          canAdmin: ctx.canAdmin,
          canEdit: ctx.canEdit,
        },
        pages,
        totalCount,
        hasMore,
        nextOffset: hasMore ? offset + rows.length : null,
      };
    });
  }

  private async assertEligibleWikiOwnerTx(
    client: PoolClient,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const res = await client.query<{ status: string; role: WorkspaceRole }>(
      `SELECT status, role
       FROM workspace_memberships
       WHERE workspace_id = $1 AND user_id = $2
       LIMIT 1`,
      [workspaceId, userId],
    );
    const member = res.rows[0];
    if (!member || member.status !== "ACTIVE" || member.role === "GUEST") {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Chủ sở hữu trang wiki phải là thành viên hoạt động (không phải khách mời)",
      });
    }
  }

  async createPage(input: {
    workspaceId: string;
    spaceId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    title: string;
    parentDocumentId?: string | null;
    status: "DRAFT" | "PUBLISHED";
    ownerId?: string;
    ipAddress: string;
  }) {
    const docId = crypto.randomUUID();
    const targetOwnerId = input.ownerId ?? input.actorUserId;

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ctx = await this.ensureSpaceVisibleTx(
        client,
        input.workspaceId,
        input.spaceId,
        input.actorUserId,
        input.wsRole,
      );
      if (!ctx.canEdit) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không có quyền tạo trang trong không gian wiki này",
        });
      }

      await this.assertEligibleWikiOwnerTx(client, input.workspaceId, targetOwnerId);

      const parentId = input.parentDocumentId ?? null;
      if (parentId) {
        const parentRes = await client.query<{ document_id: string }>(
          `SELECT wp.document_id
           FROM wiki_pages wp
           JOIN documents d ON d.id = wp.document_id
           WHERE wp.workspace_id = $1 AND wp.space_id = $2 AND wp.document_id = $3 AND d.deleted_at IS NULL
           LIMIT 1`,
          [input.workspaceId, input.spaceId, parentId],
        );
        if (parentRes.rows.length === 0) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Trang cha không tồn tại trong cùng không gian wiki",
          });
        }
      }

      const orderRes = await client.query<{ next_order: number }>(
        `SELECT COALESCE(MAX(sort_order) + 1, 0)::int AS next_order
         FROM wiki_pages
         WHERE workspace_id = $1 AND space_id = $2 AND parent_document_id IS NOT DISTINCT FROM $3`,
        [input.workspaceId, input.spaceId, parentId],
      );
      const sortOrder = orderRes.rows[0]?.next_order ?? 0;

      await client.query(
        `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role)
         VALUES ($1, $2, $3, 'WIKI_PAGE', $4, 'INHERIT_SPACE', 'EDITOR')`,
        [docId, input.workspaceId, input.title.trim(), targetOwnerId],
      );

      const isPublished = input.status === "PUBLISHED";
      await client.query(
        `INSERT INTO wiki_pages (
           document_id, workspace_id, space_id, parent_document_id, sort_order,
           status, published_at, verified_at, verified_by, verify_due_at, is_stale
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6,
           CASE WHEN $6 = 'PUBLISHED' THEN now() ELSE NULL END,
           CASE WHEN $6 = 'PUBLISHED' THEN now() ELSE NULL END,
           CASE WHEN $6 = 'PUBLISHED' THEN $7::uuid ELSE NULL END,
           CASE WHEN $6 = 'PUBLISHED' THEN now() + make_interval(days => $8::int) ELSE NULL END,
           FALSE
         )`,
        [
          docId,
          input.workspaceId,
          input.spaceId,
          parentId,
          sortOrder,
          input.status,
          isPublished ? input.actorUserId : null,
          ctx.space.verifyIntervalDays,
        ],
      );

      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'WIKI_PAGE_CREATED', 'wiki_page', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          docId,
          JSON.stringify({
            spaceId: input.spaceId,
            status: input.status,
            parentDocumentId: parentId,
          }),
          input.ipAddress,
        ],
      );

      return {
        id: docId,
        spaceId: input.spaceId,
        title: input.title.trim(),
        status: input.status,
        ownerId: targetOwnerId,
      };
    });
  }

  private async getVisibleBacklinksTx(
    client: PoolClient,
    input: { workspaceId: string; targetDocId: string; userId: string; wsRole: WorkspaceRole },
  ): Promise<WikiBacklinkItem[]> {
    const res = await client.query<{
      source_document_id: string;
      source_space_id: string;
      source_space_name: string;
      source_title: string;
      source_status: WikiPageStatus;
      link_created_at: Date;
      src_owner_id: string;
      src_acl_mode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
      src_default_role: "EDITOR" | "COMMENTER" | "VIEWER";
      explicit_role: DocRole | null;
      has_guest_grant: boolean;
      space_acl_mode: WikiSpaceAclMode;
      space_member_role: WikiSpaceRole | null;
      has_space_guest_grant: boolean;
    }>(
      `SELECT l.source_document_id,
              wp.space_id AS source_space_id,
              sp.name AS source_space_name,
              d.title AS source_title,
              wp.status AS source_status,
              l.created_at AS link_created_at,
              d.owner_id AS src_owner_id,
              d.acl_mode AS src_acl_mode,
              d.default_role AS src_default_role,
              a.role AS explicit_role,
              (gd.resource_id IS NOT NULL) AS has_guest_grant,
              sp.acl_mode AS space_acl_mode,
              wsm.role AS space_member_role,
              (sg.resource_id IS NOT NULL) AS has_space_guest_grant
       FROM wiki_page_links l
       JOIN documents d ON d.id = l.source_document_id AND d.workspace_id = l.workspace_id
       JOIN wiki_pages wp ON wp.document_id = d.id AND wp.workspace_id = d.workspace_id
       JOIN wiki_spaces sp ON sp.id = wp.space_id AND sp.workspace_id = wp.workspace_id
       LEFT JOIN doc_acls a
         ON a.workspace_id = d.workspace_id AND a.document_id = d.id AND a.user_id = $3
       LEFT JOIN guest_resource_grants gd
         ON gd.workspace_id = d.workspace_id
        AND gd.user_id = $3
        AND gd.resource_type = 'DOC'
        AND gd.resource_id = d.id
       LEFT JOIN wiki_space_members wsm
         ON wsm.workspace_id = sp.workspace_id AND wsm.space_id = sp.id AND wsm.user_id = $3
       LEFT JOIN guest_resource_grants sg
         ON sg.workspace_id = d.workspace_id
        AND sg.user_id = $3
        AND sg.resource_type = 'WIKI_SPACE'
        AND sg.resource_id = sp.id
       WHERE l.workspace_id = $1
         AND l.target_document_id = $2
         AND d.deleted_at IS NULL
         AND wp.status <> 'ARCHIVED'
       ORDER BY l.created_at DESC`,
      [input.workspaceId, input.targetDocId, input.userId],
    );

    const visible: WikiBacklinkItem[] = [];
    for (const r of res.rows) {
      const role = computeEffectiveDocRoleFromRow({
        userId: input.userId,
        wsRole: input.wsRole,
        ownerId: r.src_owner_id,
        aclMode: r.src_acl_mode,
        defaultRole: r.src_default_role,
        explicitRole: r.explicit_role,
        hasGuestGrant: r.has_guest_grant,
        wikiStatus: r.source_status,
        spaceAclMode: r.space_acl_mode,
        spaceMemberRole: r.space_member_role,
        hasSpaceGuestGrant: r.has_space_guest_grant,
      });
      if (role === "NONE") continue;
      visible.push({
        sourceDocumentId: r.source_document_id,
        sourceSpaceId: r.source_space_id,
        sourceSpaceName: r.source_space_name,
        sourceTitle: r.source_title,
        sourceStatus: r.source_status,
        createdAt: r.link_created_at.toISOString(),
      });
    }
    return visible;
  }

  async getPage(input: {
    workspaceId: string;
    pageId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }) {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.userId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }

      const metaRes = await client.query<{
        space_id: string;
        space_name: string;
        space_acl_mode: WikiSpaceAclMode;
        verify_interval_days: number;
        parent_document_id: string | null;
        sort_order: number;
        status: WikiPageStatus;
        published_at: Date | null;
        verified_at: Date | null;
        verified_by: string | null;
        verified_by_name: string | null;
        verify_due_at: Date | null;
        is_stale: boolean;
        archived_at: Date | null;
        owner_name: string;
      }>(
        `SELECT wp.space_id, sp.name AS space_name, sp.acl_mode AS space_acl_mode,
                sp.verify_interval_days, wp.parent_document_id, wp.sort_order, wp.status,
                wp.published_at, wp.verified_at, wp.verified_by,
                uv.display_name AS verified_by_name,
                wp.verify_due_at, wp.is_stale, wp.archived_at,
                COALESCE(uo.display_name, 'Thành viên') AS owner_name
         FROM wiki_pages wp
         JOIN wiki_spaces sp ON sp.id = wp.space_id AND sp.workspace_id = wp.workspace_id
         JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
         LEFT JOIN users uo ON uo.id = d.owner_id
         LEFT JOIN users uv ON uv.id = wp.verified_by
         WHERE wp.workspace_id = $1 AND wp.document_id = $2
         LIMIT 1`,
        [input.workspaceId, input.pageId],
      );
      const m = metaRes.rows[0];
      if (!m) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }

      const snapRes = await client.query<{ snapshot_version: number; state_blob: Buffer }>(
        `SELECT snapshot_version, state_blob
         FROM doc_snapshots WHERE workspace_id = $1 AND document_id = $2
         ORDER BY snapshot_version DESC LIMIT 1`,
        [input.workspaceId, input.pageId],
      );
      const tailRes = await client.query<{ update_blob: Buffer }>(
        `SELECT update_blob FROM doc_yjs_updates
         WHERE workspace_id = $1 AND document_id = $2 ORDER BY id ASC`,
        [input.workspaceId, input.pageId],
      );
      const crumbRes = await client.query<{ document_id: string; title: string; depth: number }>(
        `WITH RECURSIVE bc AS (
           SELECT wp.document_id, wp.parent_document_id, d.title, 0 AS depth
           FROM wiki_pages wp
           JOIN documents d ON d.id = wp.document_id
           WHERE wp.workspace_id = $1 AND wp.document_id = $2
           UNION ALL
           SELECT p.document_id, p.parent_document_id, pd.title, bc.depth + 1
           FROM wiki_pages p
           JOIN documents pd ON pd.id = p.document_id
           JOIN bc ON p.document_id = bc.parent_document_id
           WHERE p.workspace_id = $1 AND bc.depth < 25
         )
         SELECT document_id, title, depth FROM bc ORDER BY depth DESC`,
        [input.workspaceId, input.pageId],
      );
      const backlinks = await this.getVisibleBacklinksTx(client, {
        workspaceId: input.workspaceId,
        targetDocId: input.pageId,
        userId: input.userId,
        wsRole: input.wsRole,
      });

      const parts: Uint8Array[] = [];
      if (snapRes.rows[0]?.state_blob && snapRes.rows[0].state_blob.length > 0) {
        parts.push(new Uint8Array(snapRes.rows[0].state_blob));
      }
      for (const t of tailRes.rows) {
        if (t.update_blob.length > 0) parts.push(new Uint8Array(t.update_blob));
      }
      const stateBuf =
        parts.length === 0
          ? Buffer.alloc(0)
          : Buffer.from(mergeUpdatesInChunks(parts, Y.mergeUpdates));

      const canManage =
        input.wsRole !== "GUEST" &&
        (doc.ownerId === input.userId ||
          doc.spaceMemberRole === "ADMIN" ||
          (m.space_acl_mode === "WORKSPACE" &&
            (input.wsRole === "OWNER" || input.wsRole === "ADMIN")));

      return {
        id: doc.id,
        workspaceId: input.workspaceId,
        spaceId: m.space_id,
        spaceName: m.space_name,
        spaceAclMode: m.space_acl_mode,
        verifyIntervalDays: Number(m.verify_interval_days),
        title: doc.title,
        parentDocumentId: m.parent_document_id,
        sortOrder: Number(m.sort_order ?? 0),
        status: m.status,
        ownerId: doc.ownerId,
        ownerName: m.owner_name,
        aclMode: doc.aclMode,
        defaultRole: doc.defaultRole,
        snapshotVersion: Number(snapRes.rows[0]?.snapshot_version ?? 0),
        myRole: role,
        canManage,
        publishedAt: m.published_at ? m.published_at.toISOString() : null,
        verifiedAt: m.verified_at ? m.verified_at.toISOString() : null,
        verifiedBy: m.verified_by,
        verifiedByName: m.verified_by_name,
        verifyDueAt: m.verify_due_at ? m.verify_due_at.toISOString() : null,
        isStale: Boolean(m.is_stale),
        archivedAt: m.archived_at ? m.archived_at.toISOString() : null,
        updatedAt: doc.updatedAt.toISOString(),
        stateBase64: stateBuf.toString("base64"),
        breadcrumbs: crumbRes.rows.map((b) => ({ id: b.document_id, title: b.title })),
        backlinks,
        backlinksCount: backlinks.length,
      };
    });
  }

  async getBacklinks(input: {
    workspaceId: string;
    pageId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<{
    targetId: string;
    backlinks: WikiBacklinkItem[];
    backlinksCount: number;
    visibleCount: number;
  }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.userId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }

      const backlinks = await this.getVisibleBacklinksTx(client, {
        workspaceId: input.workspaceId,
        targetDocId: input.pageId,
        userId: input.userId,
        wsRole: input.wsRole,
      });
      return {
        targetId: input.pageId,
        backlinks,
        backlinksCount: backlinks.length,
        visibleCount: backlinks.length,
      };
    });
  }

  async setExplicitPageLinks(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    targetDocumentIds: string[];
  }): Promise<{ targetIds: string[] }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.actorUserId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }
      if (role !== "OWNER" && role !== "EDITOR") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không có quyền sửa liên kết của trang này",
        });
      }

      const filtered = Array.from(
        new Set(input.targetDocumentIds.filter((id) => id !== input.pageId)),
      );
      await client.query(
        `DELETE FROM wiki_page_links WHERE workspace_id = $1 AND source_document_id = $2`,
        [input.workspaceId, input.pageId],
      );
      if (filtered.length === 0) return { targetIds: [] };

      const ins = await client.query<{ target_document_id: string }>(
        `INSERT INTO wiki_page_links (workspace_id, source_document_id, target_document_id)
         SELECT $1, $2, wp.document_id
         FROM wiki_pages wp
         JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
         WHERE wp.workspace_id = $1
           AND wp.document_id = ANY($3::uuid[])
           AND wp.document_id <> $2
           AND d.deleted_at IS NULL
         ON CONFLICT DO NOTHING
         RETURNING target_document_id`,
        [input.workspaceId, input.pageId, filtered],
      );
      return { targetIds: ins.rows.map((r) => r.target_document_id) };
    });
  }

  async movePage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    parentDocumentId: string | null;
    sortOrder?: number;
  }): Promise<{ id: string; parentDocumentId: string | null; sortOrder: number }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.actorUserId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }
      if (role !== "OWNER" && role !== "EDITOR") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không có quyền di chuyển trang wiki này",
        });
      }
      if (input.parentDocumentId === input.pageId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Trang không thể làm cha của chính nó",
        });
      }

      const curRes = await client.query<{ space_id: string; sort_order: number }>(
        `SELECT space_id, sort_order FROM wiki_pages WHERE workspace_id = $1 AND document_id = $2 LIMIT 1`,
        [input.workspaceId, input.pageId],
      );
      const cur = curRes.rows[0];
      if (!cur) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }

      if (input.parentDocumentId !== null) {
        const parentRes = await client.query<{ space_id: string }>(
          `SELECT wp.space_id
           FROM wiki_pages wp
           JOIN documents d ON d.id = wp.document_id
           WHERE wp.workspace_id = $1 AND wp.document_id = $2 AND d.deleted_at IS NULL
           LIMIT 1`,
          [input.workspaceId, input.parentDocumentId],
        );
        if (!parentRes.rows[0] || parentRes.rows[0].space_id !== cur.space_id) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Trang cha phải nằm trong cùng không gian wiki",
          });
        }

        const cycleRes = await client.query<{ has_cycle: boolean }>(
          `WITH RECURSIVE anc AS (
             SELECT parent_document_id AS pid
             FROM wiki_pages
             WHERE workspace_id = $1 AND document_id = $2
             UNION ALL
             SELECT wp.parent_document_id
             FROM wiki_pages wp
             JOIN anc ON wp.document_id = anc.pid
             WHERE wp.workspace_id = $1 AND wp.parent_document_id IS NOT NULL
           )
           SELECT EXISTS(SELECT 1 FROM anc WHERE pid = $3) AS has_cycle`,
          [input.workspaceId, input.parentDocumentId, input.pageId],
        );
        if (cycleRes.rows[0]?.has_cycle) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Không thể di chuyển trang cha vào bên dưới trang con của chính nó",
          });
        }
      }

      let nextSortOrder = input.sortOrder;
      if (nextSortOrder === undefined) {
        const ordRes = await client.query<{ next_order: number }>(
          `SELECT COALESCE(MAX(sort_order) + 1, 0)::int AS next_order
           FROM wiki_pages
           WHERE workspace_id = $1 AND space_id = $2
             AND parent_document_id IS NOT DISTINCT FROM $3
             AND document_id <> $4`,
          [input.workspaceId, cur.space_id, input.parentDocumentId, input.pageId],
        );
        nextSortOrder = ordRes.rows[0]?.next_order ?? 0;
      }

      await client.query(
        `UPDATE wiki_pages
         SET parent_document_id = $3, sort_order = $4, updated_at = now()
         WHERE workspace_id = $1 AND document_id = $2`,
        [input.workspaceId, input.pageId, input.parentDocumentId, nextSortOrder],
      );

      return {
        id: input.pageId,
        parentDocumentId: input.parentDocumentId,
        sortOrder: nextSortOrder,
      };
    });
  }

  async updatePage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    title?: string;
    ownerId?: string;
    aclMode?: "INHERIT_SPACE" | "RESTRICTED" | "WORKSPACE";
    defaultRole?: "EDITOR" | "COMMENTER" | "VIEWER";
    ipAddress: string;
  }) {
    const updated = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.actorUserId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }
      if (role !== "OWNER" && role !== "EDITOR") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Bạn không có quyền sửa thông tin trang wiki này",
        });
      }

      const nextTitle = input.title?.trim() ?? doc.title;
      const nextOwner = input.ownerId ?? doc.ownerId;
      const nextAclMode = input.aclMode ?? doc.aclMode;
      const nextDefaultRole = input.defaultRole ?? doc.defaultRole;

      const isAdminOrOwner =
        doc.ownerId === input.actorUserId ||
        doc.spaceMemberRole === "ADMIN" ||
        input.wsRole === "OWNER" ||
        input.wsRole === "ADMIN";
      if ((input.ownerId || input.aclMode || input.defaultRole) && !isAdminOrOwner) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ chủ sở hữu hoặc quản trị viên mới được đổi chủ sở hữu hoặc quyền trang",
        });
      }

      if (input.ownerId) {
        await this.assertEligibleWikiOwnerTx(client, input.workspaceId, input.ownerId);
      }

      await client.query(
        `UPDATE documents
         SET title = $3, owner_id = $4, acl_mode = $5, default_role = $6, updated_at = now()
         WHERE workspace_id = $1 AND id = $2`,
        [input.workspaceId, input.pageId, nextTitle, nextOwner, nextAclMode, nextDefaultRole],
      );

      if (nextOwner !== doc.ownerId) {
        await client.query(
          `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
           VALUES ($1, $2, 'WIKI_PAGE_OWNER_CHANGED', 'wiki_page', $3, $4::jsonb, $5)`,
          [
            input.workspaceId,
            input.actorUserId,
            input.pageId,
            JSON.stringify({ fromUserId: doc.ownerId, toUserId: nextOwner }),
            input.ipAddress,
          ],
        );
      }

      const activeMemberIds =
        nextAclMode !== doc.aclMode
          ? (
              await client.query<{ user_id: string }>(
                `SELECT user_id FROM workspace_memberships WHERE workspace_id = $1 AND status = 'ACTIVE'`,
                [input.workspaceId],
              )
            ).rows.map((r) => r.user_id)
          : [];

      return {
        id: input.pageId,
        title: nextTitle,
        ownerId: nextOwner,
        aclMode: nextAclMode,
        defaultRole: nextDefaultRole,
        activeMemberIds,
      };
    });

    if (updated.activeMemberIds.length > 0) {
      const signals: Array<{
        userId: string;
        docId: string;
        reason: "DOC_ROLE_CHANGED" | "DOC_ACCESS_REVOKED";
        newRole: DocRole;
      }> = [];
      for (const uid of updated.activeMemberIds) {
        const eff = await this.docsService.checkDocAccessInternal({
          workspaceId: input.workspaceId,
          docId: input.pageId,
          userId: uid,
        });
        signals.push({
          userId: uid,
          docId: input.pageId,
          reason: eff.role === "NONE" ? "DOC_ACCESS_REVOKED" : "DOC_ROLE_CHANGED",
          newRole: eff.role,
        });
      }
      await this.publishDocRevokeSignals(input.workspaceId, signals);
    }

    return {
      id: updated.id,
      title: updated.title,
      ownerId: updated.ownerId,
      aclMode: updated.aclMode,
      defaultRole: updated.defaultRole,
    };
  }

  private async updateLifecycleStatus(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    mode: "publish" | "verify" | "archive" | "unarchive";
    ipAddress: string;
  }) {
    const out = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.actorUserId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }

      const pageRes = await client.query<{
        status: WikiPageStatus;
        verify_interval_days: number;
      }>(
        `SELECT wp.status, sp.verify_interval_days
         FROM wiki_pages wp
         JOIN wiki_spaces sp ON sp.id = wp.space_id AND sp.workspace_id = wp.workspace_id
         WHERE wp.workspace_id = $1 AND wp.document_id = $2
         LIMIT 1`,
        [input.workspaceId, input.pageId],
      );
      const page = pageRes.rows[0];
      if (!page) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }

      const canManage =
        input.wsRole !== "GUEST" &&
        (doc.ownerId === input.actorUserId ||
          doc.spaceMemberRole === "ADMIN" ||
          input.wsRole === "OWNER" ||
          input.wsRole === "ADMIN");
      if (!canManage) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ chủ sở hữu hoặc quản trị viên mới được thực hiện thao tác trạng thái trang",
        });
      }

      if (input.mode === "verify" && page.status !== "PUBLISHED") {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Chỉ có thể xác minh trang đang ở trạng thái PUBLISHED",
        });
      }

      if (input.mode === "publish" || input.mode === "unarchive") {
        const ownerCheck = await client.query<{ status: string }>(
          `SELECT status FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
          [input.workspaceId, doc.ownerId],
        );
        if (!ownerCheck.rows[0] || ownerCheck.rows[0].status !== "ACTIVE") {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Trang xuất bản bắt buộc phải có chủ sở hữu đang hoạt động",
          });
        }
      }

      let resRow: {
        status: WikiPageStatus;
        published_at: Date | null;
        verified_at: Date | null;
        verify_due_at: Date | null;
        is_stale: boolean;
        archived_at: Date | null;
      };

      if (input.mode === "archive") {
        const upd = await client.query<typeof resRow>(
          `UPDATE wiki_pages
           SET status = 'ARCHIVED', archived_at = now(), is_stale = FALSE, updated_at = now()
           WHERE workspace_id = $1 AND document_id = $2
           RETURNING status, published_at, verified_at, verify_due_at, is_stale, archived_at`,
          [input.workspaceId, input.pageId],
        );
        resRow = upd.rows[0]!;
      } else {
        const upd = await client.query<typeof resRow>(
          `UPDATE wiki_pages
           SET status = 'PUBLISHED',
               published_at = COALESCE(published_at, now()),
               verified_at = now(),
               verified_by = $3,
               verify_due_at = now() + make_interval(days => $4::int),
               is_stale = FALSE,
               archived_at = NULL,
               updated_at = now()
           WHERE workspace_id = $1 AND document_id = $2
           RETURNING status, published_at, verified_at, verify_due_at, is_stale, archived_at`,
          [input.workspaceId, input.pageId, input.actorUserId, Number(page.verify_interval_days)],
        );
        resRow = upd.rows[0]!;
      }

      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, $3, 'wiki_page', $4, $5::jsonb, $6)`,
        [
          input.workspaceId,
          input.actorUserId,
          `WIKI_PAGE_${input.mode.toUpperCase()}`,
          input.pageId,
          JSON.stringify({ prevStatus: page.status, newStatus: resRow.status }),
          input.ipAddress,
        ],
      );

      const memberIds =
        input.mode === "archive"
          ? (
              await client.query<{ user_id: string }>(
                `SELECT user_id FROM workspace_memberships WHERE workspace_id = $1 AND status = 'ACTIVE'`,
                [input.workspaceId],
              )
            ).rows.map((r) => r.user_id)
          : [];

      return {
        id: input.pageId,
        status: resRow.status,
        publishedAt: resRow.published_at ? resRow.published_at.toISOString() : null,
        verifiedAt: resRow.verified_at ? resRow.verified_at.toISOString() : null,
        verifyDueAt: resRow.verify_due_at ? resRow.verify_due_at.toISOString() : null,
        isStale: Boolean(resRow.is_stale),
        archivedAt: resRow.archived_at ? resRow.archived_at.toISOString() : null,
        memberIds,
      };
    });

    if (input.mode === "archive" && out.memberIds.length > 0) {
      await this.publishDocRevokeSignals(
        input.workspaceId,
        out.memberIds.map((uid) => ({
          userId: uid,
          docId: input.pageId,
          reason: "DOC_ROLE_CHANGED",
          newRole: "VIEWER",
        })),
      );
    }

    return {
      id: out.id,
      status: out.status,
      publishedAt: out.publishedAt,
      verifiedAt: out.verifiedAt,
      verifyDueAt: out.verifyDueAt,
      isStale: out.isStale,
      archivedAt: out.archivedAt,
    };
  }

  publishPage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    ipAddress: string;
  }) {
    return this.updateLifecycleStatus({ ...input, mode: "publish" });
  }

  verifyPage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    ipAddress: string;
  }) {
    return this.updateLifecycleStatus({ ...input, mode: "verify" });
  }

  archivePage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    ipAddress: string;
  }) {
    return this.updateLifecycleStatus({ ...input, mode: "archive" });
  }

  unarchivePage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    ipAddress: string;
  }) {
    return this.updateLifecycleStatus({ ...input, mode: "unarchive" });
  }

  async deletePage(input: {
    workspaceId: string;
    pageId: string;
    actorUserId: string;
    wsRole: WorkspaceRole;
    reparentChildren: boolean;
    ipAddress: string;
  }): Promise<{ deletedId: string; reparentedChildCount: number }> {
    const res = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.docsService.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.pageId,
        userId: input.actorUserId,
        wsRole: input.wsRole,
      });
      if (!doc || doc.type !== "WIKI_PAGE" || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy trang wiki",
        });
      }
      const canManage =
        input.wsRole !== "GUEST" &&
        (doc.ownerId === input.actorUserId ||
          doc.spaceMemberRole === "ADMIN" ||
          input.wsRole === "OWNER" ||
          input.wsRole === "ADMIN");
      if (!canManage) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ chủ sở hữu hoặc quản trị viên mới được xoá trang wiki",
        });
      }

      const pageRes = await client.query<{ parent_document_id: string | null }>(
        `SELECT parent_document_id FROM wiki_pages WHERE workspace_id = $1 AND document_id = $2 LIMIT 1`,
        [input.workspaceId, input.pageId],
      );
      const grandParentId = pageRes.rows[0]?.parent_document_id ?? null;

      const childrenRes = await client.query<{ document_id: string }>(
        `SELECT document_id FROM wiki_pages WHERE workspace_id = $1 AND parent_document_id = $2`,
        [input.workspaceId, input.pageId],
      );
      if (childrenRes.rows.length > 0 && !input.reparentChildren) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Trang đang có trang con; hãy bật reparentChildren hoặc di chuyển con trước",
        });
      }

      let reparentedCount = 0;
      if (childrenRes.rows.length > 0) {
        const reparentUpd = await client.query(
          `UPDATE wiki_pages
           SET parent_document_id = $3, updated_at = now()
           WHERE workspace_id = $1 AND parent_document_id = $2`,
          [input.workspaceId, input.pageId, grandParentId],
        );
        reparentedCount = reparentUpd.rowCount ?? 0;
      }

      await client.query(
        `DELETE FROM wiki_page_links WHERE workspace_id = $1 AND (source_document_id = $2 OR target_document_id = $2)`,
        [input.workspaceId, input.pageId],
      );
      await client.query(`DELETE FROM wiki_pages WHERE workspace_id = $1 AND document_id = $2`, [
        input.workspaceId,
        input.pageId,
      ]);
      await client.query(
        `UPDATE documents SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
        [input.workspaceId, input.pageId],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'WIKI_PAGE_DELETED', 'wiki_page', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          input.pageId,
          JSON.stringify({ reparentedChildCount: reparentedCount }),
          input.ipAddress,
        ],
      );

      const memberIds = (
        await client.query<{ user_id: string }>(
          `SELECT user_id FROM workspace_memberships WHERE workspace_id = $1 AND status = 'ACTIVE'`,
          [input.workspaceId],
        )
      ).rows.map((r) => r.user_id);

      return { deletedId: input.pageId, reparentedChildCount: reparentedCount, memberIds };
    });

    await this.publishDocRevokeSignals(
      input.workspaceId,
      res.memberIds.map((uid) => ({
        userId: uid,
        docId: input.pageId,
        reason: "DOC_ACCESS_REVOKED",
        newRole: "NONE",
      })),
    );

    return { deletedId: res.deletedId, reparentedChildCount: res.reparentedChildCount };
  }

  async getVerificationQueue(input: {
    workspaceId: string;
    userId: string;
    wsRole: WorkspaceRole;
    scope?: "mine" | "all";
  }) {
    if (input.wsRole === "GUEST") {
      return { items: [] };
    }
    const onlyMine = !(
      input.scope === "all" &&
      (input.wsRole === "OWNER" || input.wsRole === "ADMIN")
    );

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const res = await client.query<{
        id: string;
        space_id: string;
        space_name: string;
        title: string;
        owner_id: string;
        owner_name: string;
        verified_at: Date | null;
        verify_due_at: Date | null;
        is_stale: boolean;
      }>(
        `SELECT d.id, wp.space_id, sp.name AS space_name, d.title, d.owner_id,
                COALESCE(uo.display_name, 'Thành viên') AS owner_name,
                wp.verified_at, wp.verify_due_at, wp.is_stale
         FROM wiki_pages wp
         JOIN documents d ON d.id = wp.document_id AND d.workspace_id = wp.workspace_id
         JOIN wiki_spaces sp ON sp.id = wp.space_id AND sp.workspace_id = wp.workspace_id
         LEFT JOIN users uo ON uo.id = d.owner_id
         WHERE wp.workspace_id = $1
           AND d.deleted_at IS NULL
           AND wp.status = 'PUBLISHED'
           AND ($2::boolean = FALSE OR d.owner_id = $3)
         ORDER BY wp.is_stale DESC, wp.verify_due_at ASC NULLS LAST`,
        [input.workspaceId, onlyMine, input.userId],
      );
      return {
        items: res.rows.map((r) => ({
          id: r.id,
          spaceId: r.space_id,
          spaceName: r.space_name,
          title: r.title,
          ownerId: r.owner_id,
          ownerName: r.owner_name,
          verifiedAt: r.verified_at ? r.verified_at.toISOString() : null,
          verifyDueAt: r.verify_due_at ? r.verify_due_at.toISOString() : null,
          isStale: Boolean(r.is_stale),
        })),
      };
    });
  }

  async getOwnerTransferSuggestions(input: { workspaceId: string; fromUserId: string }) {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ownedCountRes = await client.query<{ c: string }>(
        `SELECT count(*)::text AS c
         FROM documents d
         JOIN wiki_pages wp ON wp.document_id = d.id AND wp.workspace_id = d.workspace_id
         WHERE d.workspace_id = $1 AND d.owner_id = $2 AND d.deleted_at IS NULL`,
        [input.workspaceId, input.fromUserId],
      );
      const candidatesRes = await client.query<{
        user_id: string;
        display_name: string;
        email: string;
        role: WorkspaceRole;
      }>(
        `SELECT wm.user_id, u.display_name, u.email, wm.role
         FROM workspace_memberships wm
         JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1
           AND wm.user_id <> $2
           AND wm.status = 'ACTIVE'
           AND wm.role IN ('OWNER', 'ADMIN', 'MEMBER')
         ORDER BY
           CASE wm.role WHEN 'OWNER' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END,
           wm.joined_at ASC`,
        [input.workspaceId, input.fromUserId],
      );
      return {
        fromUserId: input.fromUserId,
        ownedPageCount: Number(ownedCountRes.rows[0]?.c ?? 0),
        candidates: candidatesRes.rows.map((r) => ({
          userId: r.user_id,
          displayName: r.display_name,
          email: r.email,
          role: r.role,
        })),
      };
    });
  }

  async transferOwnership(input: {
    workspaceId: string;
    actorUserId: string;
    fromUserId: string;
    toUserId: string;
    pageIds?: string[];
    ipAddress: string;
  }): Promise<{ transferredCount: number; pageIds: string[] }> {
    if (input.fromUserId === input.toUserId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Người nhận quyền sở hữu phải khác người chuyển",
      });
    }

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      await this.assertEligibleWikiOwnerTx(client, input.workspaceId, input.toUserId);

      const upd =
        input.pageIds && input.pageIds.length > 0
          ? await client.query<{ id: string }>(
              `UPDATE documents d
               SET owner_id = $3, updated_at = now()
               FROM wiki_pages wp
               WHERE wp.document_id = d.id
                 AND wp.workspace_id = d.workspace_id
                 AND d.workspace_id = $1
                 AND d.owner_id = $2
                 AND d.deleted_at IS NULL
                 AND d.id = ANY($4::uuid[])
               RETURNING d.id`,
              [input.workspaceId, input.fromUserId, input.toUserId, input.pageIds],
            )
          : await client.query<{ id: string }>(
              `UPDATE documents d
               SET owner_id = $3, updated_at = now()
               FROM wiki_pages wp
               WHERE wp.document_id = d.id
                 AND wp.workspace_id = d.workspace_id
                 AND d.workspace_id = $1
                 AND d.owner_id = $2
                 AND d.deleted_at IS NULL
               RETURNING d.id`,
              [input.workspaceId, input.fromUserId, input.toUserId],
            );

      const pageIds = upd.rows.map((r) => r.id);
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'WIKI_OWNERSHIP_TRANSFERRED', 'wiki_page', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          input.fromUserId,
          JSON.stringify({
            fromUserId: input.fromUserId,
            toUserId: input.toUserId,
            transferredCount: pageIds.length,
          }),
          input.ipAddress,
        ],
      );

      return { transferredCount: pageIds.length, pageIds };
    });
  }
}
