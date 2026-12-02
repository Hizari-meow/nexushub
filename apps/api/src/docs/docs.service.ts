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
import type { PoolClient } from "pg";
import type { Redis } from "ioredis";
import * as Y from "yjs";
import {
  ErrorCode,
  extractWikiLinkTargetIdsFromString,
  MAX_DOC_STATE_BYTES,
  mergeUpdatesInChunks,
  type DocRole,
  type WikiPageStatus,
  type WikiSpaceAclMode,
  type WikiSpaceRole,
  type WorkspaceRole,
} from "@nexushub/shared";
import { DatabaseService } from "../database/database.service.js";
import { API_REDIS } from "../health/health.constants.js";

function cloneXmlElement(src: Y.XmlElement): Y.XmlElement {
  const copy = new Y.XmlElement(src.nodeName);
  const attrs = src.getAttributes();
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined) {
      copy.setAttribute(k, v);
    }
  }
  const children = src.toArray();
  const clonedChildren: Array<Y.XmlElement | Y.XmlText> = [];
  for (const child of children) {
    if (child instanceof Y.XmlElement) {
      clonedChildren.push(cloneXmlElement(child));
    } else if (child instanceof Y.XmlText) {
      const textCopy = new Y.XmlText();
      const delta = child.toDelta() as Array<{
        insert: string | Record<string, unknown>;
        attributes?: Record<string, unknown>;
      }>;
      let offset = 0;
      for (const op of delta) {
        if (typeof op.insert === "string") {
          textCopy.insert(offset, op.insert, op.attributes);
          offset += op.insert.length;
        } else {
          textCopy.insertEmbed(offset, op.insert, op.attributes);
          offset += 1;
        }
      }
      clonedChildren.push(textCopy);
    }
  }
  if (clonedChildren.length > 0) {
    copy.insert(0, clonedChildren);
  }
  return copy;
}

export function extractPlainTextFromYDoc(ydoc: Y.Doc): string {
  const frag = ydoc.getXmlFragment("default");
  const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText | Y.XmlHook): string => {
    if (node instanceof Y.XmlHook) {
      return "";
    }
    if (node instanceof Y.XmlText) {
      return String(node.toString());
    }
    return node
      .toArray()
      .map((c) => walk(c))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  };
  return walk(frag).slice(0, 8000);
}

/**
 * Quét toàn bộ link mark (`attrs.link.href`) và văn bản Yjs để rút trích target `document_id`
 * phục vụ cập nhật bảng hai chiều `wiki_page_links`.
 */
export function extractWikiLinkTargetsFromYDoc(ydoc: Y.Doc, selfDocId: string): string[] {
  const targets = new Set<string>();
  const collect = (text: string) => {
    for (const id of extractWikiLinkTargetIdsFromString(text, selfDocId)) {
      targets.add(id);
    }
  };

  const frag = ydoc.getXmlFragment("default");
  const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText | Y.XmlHook) => {
    if (node instanceof Y.XmlHook) return;
    if (node instanceof Y.XmlText) {
      collect(String(node.toString()));
      const delta = node.toDelta() as Array<{
        insert?: unknown;
        attributes?: Record<string, unknown>;
      }>;
      for (const op of delta) {
        const linkAttr = op.attributes?.link as { href?: unknown } | undefined;
        if (linkAttr && typeof linkAttr.href === "string") {
          collect(linkAttr.href);
        }
      }
      return;
    }
    if (node instanceof Y.XmlElement) {
      const attrs = node.getAttributes() as Record<string, unknown>;
      if (typeof attrs.href === "string") {
        collect(attrs.href);
      }
    }
    for (const child of node.toArray()) {
      walk(child);
    }
  };
  walk(frag);
  return Array.from(targets);
}

export function computeEffectiveDocRoleFromRow(input: {
  userId: string;
  wsRole: WorkspaceRole;
  ownerId: string;
  aclMode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
  defaultRole: "EDITOR" | "COMMENTER" | "VIEWER";
  explicitRole: DocRole | null;
  hasGuestGrant: boolean;
  wikiStatus: WikiPageStatus | null;
  spaceAclMode: WikiSpaceAclMode | null;
  spaceMemberRole: WikiSpaceRole | null;
  hasSpaceGuestGrant: boolean;
}): DocRole {
  const mapSpaceRole = (r: WikiSpaceRole | null): DocRole => {
    if (r === "ADMIN") return "OWNER";
    if (r === "EDITOR") return "EDITOR";
    if (r === "VIEWER") return "VIEWER";
    return "NONE";
  };

  if (input.wikiStatus) {
    if (input.wikiStatus === "DRAFT") {
      if (input.wsRole === "GUEST") return "NONE";
      if (input.ownerId === input.userId) return "OWNER";
      if (input.explicitRole) return input.explicitRole;
      if (input.spaceMemberRole === "ADMIN") return "OWNER";
      if (
        input.spaceAclMode !== "RESTRICTED" &&
        (input.wsRole === "OWNER" || input.wsRole === "ADMIN")
      ) {
        return "OWNER";
      }
      return "NONE";
    }

    let baseRole: DocRole;
    if (input.wsRole === "GUEST") {
      if (input.hasGuestGrant) {
        baseRole = input.explicitRole ?? "VIEWER";
      } else if (input.hasSpaceGuestGrant && input.spaceAclMode === "WORKSPACE") {
        baseRole = "VIEWER";
      } else {
        baseRole = "NONE";
      }
    } else if (input.ownerId === input.userId) {
      baseRole = "OWNER";
    } else if (input.explicitRole) {
      baseRole = input.explicitRole;
    } else if (input.aclMode === "RESTRICTED") {
      baseRole = "NONE";
    } else if (input.spaceAclMode === "RESTRICTED") {
      baseRole = mapSpaceRole(input.spaceMemberRole);
    } else if (input.spaceMemberRole) {
      baseRole = mapSpaceRole(input.spaceMemberRole);
    } else if (input.wsRole === "OWNER" || input.wsRole === "ADMIN") {
      baseRole = "OWNER";
    } else {
      baseRole = input.defaultRole;
    }

    if (input.wikiStatus === "ARCHIVED" && (baseRole === "OWNER" || baseRole === "EDITOR")) {
      return "VIEWER";
    }
    return baseRole;
  }

  if (input.wsRole === "GUEST") {
    if (!input.hasGuestGrant || !input.explicitRole) {
      return "NONE";
    }
    return input.explicitRole;
  }

  if (input.ownerId === input.userId) return "OWNER";
  if (input.explicitRole) return input.explicitRole;
  if (input.aclMode === "RESTRICTED") return "NONE";
  if (input.wsRole === "OWNER" || input.wsRole === "ADMIN") return "OWNER";
  return input.defaultRole;
}

export interface DocListItem {
  id: string;
  workspaceId: string;
  title: string;
  type: "STANDALONE" | "WIKI_PAGE";
  ownerId: string;
  aclMode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
  defaultRole: "EDITOR" | "COMMENTER" | "VIEWER";
  snapshotVersion: number;
  myRole: DocRole;
  updatedAt: string;
}

export interface DocDetailResult extends DocListItem {
  stateBase64: string;
  acls: Array<{ userId: string; displayName: string; role: string }>;
}

@Injectable()
export class DocsService {
  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Inject(API_REDIS) private readonly redis: Redis,
  ) {}

  async resolveEffectiveDocRoleTx(
    client: PoolClient,
    input: { workspaceId: string; docId: string; userId: string; wsRole: WorkspaceRole },
  ): Promise<{
    role: DocRole;
    doc: {
      id: string;
      title: string;
      type: "STANDALONE" | "WIKI_PAGE";
      ownerId: string;
      aclMode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
      defaultRole: "EDITOR" | "COMMENTER" | "VIEWER";
      snapshotVersion: number;
      updatedAt: Date;
      wikiSpaceId?: string | null;
      wikiStatus?: WikiPageStatus | null;
      spaceMemberRole?: WikiSpaceRole | null;
    } | null;
  }> {
    const res = await client.query<{
      id: string;
      title: string;
      type: "STANDALONE" | "WIKI_PAGE";
      owner_id: string;
      acl_mode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
      default_role: "EDITOR" | "COMMENTER" | "VIEWER";
      snapshot_version: number;
      updated_at: Date;
      explicit_role: DocRole | null;
      has_guest_grant: boolean;
      wiki_space_id: string | null;
      wiki_status: WikiPageStatus | null;
      space_acl_mode: WikiSpaceAclMode | null;
      space_member_role: WikiSpaceRole | null;
      has_space_guest_grant: boolean;
    }>(
      `SELECT d.id, d.title, d.type, d.owner_id, d.acl_mode, d.default_role, d.snapshot_version, d.updated_at,
              a.role AS explicit_role,
              (g.resource_id IS NOT NULL) AS has_guest_grant,
              wp.space_id AS wiki_space_id,
              wp.status AS wiki_status,
              sp.acl_mode AS space_acl_mode,
              wsm.role AS space_member_role,
              (sg.resource_id IS NOT NULL) AS has_space_guest_grant
       FROM documents d
       LEFT JOIN doc_acls a
         ON a.workspace_id = d.workspace_id AND a.document_id = d.id AND a.user_id = $3
       LEFT JOIN guest_resource_grants g
         ON g.workspace_id = d.workspace_id
        AND g.user_id = $3
        AND g.resource_type = 'DOC'
        AND g.resource_id = d.id
       LEFT JOIN wiki_pages wp
         ON wp.workspace_id = d.workspace_id AND wp.document_id = d.id
       LEFT JOIN wiki_spaces sp
         ON sp.workspace_id = wp.workspace_id AND sp.id = wp.space_id
       LEFT JOIN wiki_space_members wsm
         ON wsm.workspace_id = sp.workspace_id AND wsm.space_id = sp.id AND wsm.user_id = $3
       LEFT JOIN guest_resource_grants sg
         ON sg.workspace_id = d.workspace_id
        AND sg.user_id = $3
        AND sg.resource_type = 'WIKI_SPACE'
        AND sg.resource_id = sp.id
       WHERE d.workspace_id = $1 AND d.id = $2 AND d.deleted_at IS NULL
       LIMIT 1`,
      [input.workspaceId, input.docId, input.userId],
    );

    const row = res.rows[0];
    if (!row) return { role: "NONE", doc: null };

    const doc = {
      id: row.id,
      title: row.title,
      type: row.type,
      ownerId: row.owner_id,
      aclMode: row.acl_mode,
      defaultRole: row.default_role,
      snapshotVersion: Number(row.snapshot_version ?? 0),
      updatedAt: row.updated_at,
      wikiSpaceId: row.wiki_space_id,
      wikiStatus: row.wiki_status,
      spaceMemberRole: row.space_member_role,
    };

    const role = computeEffectiveDocRoleFromRow({
      userId: input.userId,
      wsRole: input.wsRole,
      ownerId: row.owner_id,
      aclMode: row.acl_mode,
      defaultRole: row.default_role,
      explicitRole: row.explicit_role,
      hasGuestGrant: row.has_guest_grant,
      wikiStatus: row.wiki_status,
      spaceAclMode: row.space_acl_mode,
      spaceMemberRole: row.space_member_role,
      hasSpaceGuestGrant: row.has_space_guest_grant,
    });

    return { role, doc };
  }

  async syncWikiLinksTx(
    client: PoolClient,
    workspaceId: string,
    sourceDocId: string,
    ydoc: Y.Doc,
  ): Promise<string[]> {
    const candidateTargets = extractWikiLinkTargetsFromYDoc(ydoc, sourceDocId);
    await client.query(
      `DELETE FROM wiki_page_links WHERE workspace_id = $1 AND source_document_id = $2`,
      [workspaceId, sourceDocId],
    );
    if (candidateTargets.length === 0) return [];

    const inserted = await client.query<{ target_document_id: string }>(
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
      [workspaceId, sourceDocId, candidateTargets],
    );
    return inserted.rows.map((r) => r.target_document_id);
  }

  private async loadMergedStateBufferTx(
    client: PoolClient,
    workspaceId: string,
    docId: string,
  ): Promise<{ snapshotVersion: number; stateBuf: Buffer }> {
    const snapRes = await client.query<{ snapshot_version: number; state_blob: Buffer }>(
      `SELECT snapshot_version, state_blob
       FROM doc_snapshots
       WHERE workspace_id = $1 AND document_id = $2
       ORDER BY snapshot_version DESC
       LIMIT 1`,
      [workspaceId, docId],
    );
    const tailRes = await client.query<{ update_blob: Buffer }>(
      `SELECT update_blob
       FROM doc_yjs_updates
       WHERE workspace_id = $1 AND document_id = $2
       ORDER BY id ASC`,
      [workspaceId, docId],
    );

    const parts: Uint8Array[] = [];
    if (snapRes.rows[0]?.state_blob && snapRes.rows[0].state_blob.length > 0) {
      parts.push(new Uint8Array(snapRes.rows[0].state_blob));
    }
    for (const r of tailRes.rows) {
      if (r.update_blob.length > 0) parts.push(new Uint8Array(r.update_blob));
    }

    if (parts.length === 0) {
      return { snapshotVersion: 0, stateBuf: Buffer.alloc(0) };
    }
    const merged = mergeUpdatesInChunks(parts, Y.mergeUpdates);
    return {
      snapshotVersion: Number(snapRes.rows[0]?.snapshot_version ?? 0),
      stateBuf: Buffer.from(merged),
    };
  }

  async listDocs(input: {
    workspaceId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<DocListItem[]> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const res = await client.query<{
        id: string;
        workspace_id: string;
        title: string;
        type: "STANDALONE" | "WIKI_PAGE";
        owner_id: string;
        acl_mode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
        default_role: "EDITOR" | "COMMENTER" | "VIEWER";
        snapshot_version: number;
        updated_at: Date;
        explicit_role: DocRole | null;
        has_guest_grant: boolean;
        wiki_status: WikiPageStatus | null;
        space_acl_mode: WikiSpaceAclMode | null;
        space_member_role: WikiSpaceRole | null;
        has_space_guest_grant: boolean;
      }>(
        `SELECT d.id, d.workspace_id, d.title, d.type, d.owner_id, d.acl_mode, d.default_role, d.snapshot_version, d.updated_at,
                a.role AS explicit_role,
                (g.resource_id IS NOT NULL) AS has_guest_grant,
                wp.status AS wiki_status,
                sp.acl_mode AS space_acl_mode,
                wsm.role AS space_member_role,
                (sg.resource_id IS NOT NULL) AS has_space_guest_grant
         FROM documents d
         LEFT JOIN doc_acls a
           ON a.workspace_id = d.workspace_id AND a.document_id = d.id AND a.user_id = $2
         LEFT JOIN guest_resource_grants g
           ON g.workspace_id = d.workspace_id
          AND g.user_id = $2
          AND g.resource_type = 'DOC'
          AND g.resource_id = d.id
         LEFT JOIN wiki_pages wp
           ON wp.workspace_id = d.workspace_id AND wp.document_id = d.id
         LEFT JOIN wiki_spaces sp
           ON sp.workspace_id = wp.workspace_id AND sp.id = wp.space_id
         LEFT JOIN wiki_space_members wsm
           ON wsm.workspace_id = sp.workspace_id AND wsm.space_id = sp.id AND wsm.user_id = $2
         LEFT JOIN guest_resource_grants sg
           ON sg.workspace_id = d.workspace_id
          AND sg.user_id = $2
          AND sg.resource_type = 'WIKI_SPACE'
          AND sg.resource_id = sp.id
         WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
         ORDER BY d.updated_at DESC`,
        [input.workspaceId, input.userId],
      );

      const items: DocListItem[] = [];
      for (const r of res.rows) {
        const myRole = computeEffectiveDocRoleFromRow({
          userId: input.userId,
          wsRole: input.wsRole,
          ownerId: r.owner_id,
          aclMode: r.acl_mode,
          defaultRole: r.default_role,
          explicitRole: r.explicit_role,
          hasGuestGrant: r.has_guest_grant,
          wikiStatus: r.wiki_status,
          spaceAclMode: r.space_acl_mode,
          spaceMemberRole: r.space_member_role,
          hasSpaceGuestGrant: r.has_space_guest_grant,
        });
        if (myRole === "NONE") continue;
        items.push({
          id: r.id,
          workspaceId: r.workspace_id,
          title: r.title,
          type: r.type,
          ownerId: r.owner_id,
          aclMode: r.acl_mode,
          defaultRole: r.default_role,
          snapshotVersion: Number(r.snapshot_version ?? 0),
          myRole,
          updatedAt: r.updated_at.toISOString(),
        });
      }
      return items;
    });
  }

  async createDoc(input: {
    workspaceId: string;
    ownerId: string;
    title: string;
    aclMode: "WORKSPACE" | "RESTRICTED";
    defaultRole: "EDITOR" | "COMMENTER" | "VIEWER";
    ipAddress: string;
  }): Promise<DocListItem> {
    const docId = crypto.randomUUID();
    const initialYdoc = new Y.Doc();
    const initialState = Buffer.from(Y.encodeStateAsUpdate(initialYdoc));

    const created = await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const ins = await client.query<{ updated_at: Date }>(
        `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role, snapshot_version)
         VALUES ($1, $2, $3, 'STANDALONE', $4, $5, $6, 0)
         RETURNING updated_at`,
        [docId, input.workspaceId, input.title.trim(), input.ownerId, input.aclMode, input.defaultRole],
      );
      await client.query(
        `INSERT INTO doc_acls (workspace_id, document_id, user_id, role, granted_by)
         VALUES ($1, $2, $3, 'OWNER', $3)`,
        [input.workspaceId, docId, input.ownerId],
      );
      await client.query(
        `INSERT INTO doc_snapshots (workspace_id, document_id, snapshot_version, merged_update_count, state_blob, plain_text_extract)
         VALUES ($1, $2, 0, 0, $3, '')`,
        [input.workspaceId, docId, initialState],
      );
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'DOC_CREATED', 'doc', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.ownerId,
          docId,
          JSON.stringify({ title: input.title.trim(), aclMode: input.aclMode }),
          input.ipAddress,
        ],
      );
      return ins.rows[0]!;
    });

    return {
      id: docId,
      workspaceId: input.workspaceId,
      title: input.title.trim(),
      type: "STANDALONE",
      ownerId: input.ownerId,
      aclMode: input.aclMode,
      defaultRole: input.defaultRole,
      snapshotVersion: 0,
      myRole: "OWNER",
      updatedAt: created.updated_at.toISOString(),
    };
  }

  async getDoc(input: {
    workspaceId: string;
    docId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<DocDetailResult> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.userId,
        wsRole: input.wsRole,
      });
      if (!doc || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài liệu",
        });
      }
      const { snapshotVersion, stateBuf } = await this.loadMergedStateBufferTx(
        client,
        input.workspaceId,
        input.docId,
      );
      const aclRes = await client.query<{ user_id: string; display_name: string; role: string }>(
        `SELECT a.user_id, u.display_name, a.role
         FROM doc_acls a
         JOIN users u ON u.id = a.user_id
         WHERE a.workspace_id = $1 AND a.document_id = $2
         ORDER BY a.created_at ASC`,
        [input.workspaceId, input.docId],
      );
      return {
        id: doc.id,
        workspaceId: input.workspaceId,
        title: doc.title,
        type: doc.type,
        ownerId: doc.ownerId,
        aclMode: doc.aclMode,
        defaultRole: doc.defaultRole,
        snapshotVersion,
        myRole: role,
        updatedAt: doc.updatedAt.toISOString(),
        stateBase64: stateBuf.toString("base64"),
        acls: aclRes.rows.map((r) => ({
          userId: r.user_id,
          displayName: r.display_name,
          role: r.role,
        })),
      };
    });
  }

  async updateDocSettings(input: {
    workspaceId: string;
    docId: string;
    actorUserId: string;
    actorWsRole: WorkspaceRole;
    title?: string;
    aclMode?: "WORKSPACE" | "RESTRICTED";
    defaultRole?: "EDITOR" | "COMMENTER" | "VIEWER";
  }): Promise<{ id: string; title: string; aclMode: string; defaultRole: string }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.actorUserId,
        wsRole: input.actorWsRole,
      });
      if (!doc || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài liệu",
        });
      }
      if (doc.wikiStatus === "ARCHIVED") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Trang wiki đã lưu trữ ở chế độ chỉ đọc",
        });
      }
      if (role !== "OWNER" && input.actorWsRole !== "OWNER" && input.actorWsRole !== "ADMIN") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ chủ sở hữu tài liệu hoặc quản trị workspace được sửa cài đặt tài liệu",
        });
      }

      const nextTitle = input.title?.trim() ?? doc.title;
      const nextAclMode = input.aclMode ?? doc.aclMode;
      const nextDefaultRole = input.defaultRole ?? doc.defaultRole;

      await client.query(
        `UPDATE documents
         SET title = $3, acl_mode = $4, default_role = $5, updated_at = now()
         WHERE workspace_id = $1 AND id = $2`,
        [input.workspaceId, input.docId, nextTitle, nextAclMode, nextDefaultRole],
      );

      return {
        id: doc.id,
        title: nextTitle,
        aclMode: nextAclMode,
        defaultRole: nextDefaultRole,
      };
    });
  }

  async setDocAcl(input: {
    workspaceId: string;
    docId: string;
    actorUserId: string;
    actorWsRole: WorkspaceRole;
    targetUserId: string;
    role: DocRole;
    ipAddress: string;
  }): Promise<{ docId: string; userId: string; role: DocRole }> {
    await this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role: actorDocRole, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.actorUserId,
        wsRole: input.actorWsRole,
      });
      if (!doc || actorDocRole === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài liệu",
        });
      }
      if (doc.wikiStatus === "ARCHIVED") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Trang wiki đã lưu trữ ở chế độ chỉ đọc",
        });
      }
      if (
        actorDocRole !== "OWNER" &&
        input.actorWsRole !== "OWNER" &&
        input.actorWsRole !== "ADMIN"
      ) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ chủ sở hữu hoặc quản trị viên mới được phân quyền tài liệu",
        });
      }
      if (input.targetUserId === doc.ownerId && input.role !== "OWNER") {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Không thể hạ quyền chủ sở hữu gốc của tài liệu",
        });
      }

      const targetMember = await client.query<{ role: WorkspaceRole; status: string }>(
        `SELECT role, status FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
        [input.workspaceId, input.targetUserId],
      );
      const targetWs = targetMember.rows[0];
      if (!targetWs || targetWs.status !== "ACTIVE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Thành viên không hoạt động trong workspace",
        });
      }
      if (input.role === "OWNER" && targetWs.role === "GUEST") {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Khách mời (Guest) không thể được gán quyền chủ sở hữu tài liệu",
        });
      }

      if (input.role === "NONE") {
        await client.query(
          `DELETE FROM doc_acls WHERE workspace_id = $1 AND document_id = $2 AND user_id = $3`,
          [input.workspaceId, input.docId, input.targetUserId],
        );
        await client.query(
          `DELETE FROM guest_resource_grants
           WHERE workspace_id = $1 AND user_id = $2 AND resource_type = 'DOC' AND resource_id = $3`,
          [input.workspaceId, input.targetUserId, input.docId],
        );
      } else {
        await client.query(
          `INSERT INTO doc_acls (workspace_id, document_id, user_id, role, granted_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (workspace_id, document_id, user_id)
           DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, updated_at = now()`,
          [input.workspaceId, input.docId, input.targetUserId, input.role, input.actorUserId],
        );
        if (targetWs.role === "GUEST") {
          await client.query(
            `INSERT INTO guest_resource_grants (workspace_id, user_id, resource_type, resource_id, granted_by)
             VALUES ($1, $2, 'DOC', $3, $4)
             ON CONFLICT DO NOTHING`,
            [input.workspaceId, input.targetUserId, input.docId, input.actorUserId],
          );
        }
      }

      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_user_id, action, resource_type, resource_id, metadata, ip_address)
         VALUES ($1, $2, 'DOC_ACL_UPDATED', 'doc', $3, $4::jsonb, $5)`,
        [
          input.workspaceId,
          input.actorUserId,
          input.docId,
          JSON.stringify({ targetUserId: input.targetUserId, newRole: input.role }),
          input.ipAddress,
        ],
      );
    });

    // Tính lại vai trò thực tế cuối cùng (trường hợp tài liệu WORKSPACE mode thì MEMBER xoá acl riêng có thể rơi về default_role)
    const effectiveAfter = await this.checkDocAccessInternal({
      workspaceId: input.workspaceId,
      docId: input.docId,
      userId: input.targetUserId,
    });

    const eventType =
      effectiveAfter.role === "NONE" ? "DOC_ACCESS_REVOKED" : "DOC_ROLE_CHANGED";
    await this.redis.publish(
      `ws:${input.workspaceId}:ctrl`,
      JSON.stringify({
        v: 1,
        type: "ctrl:revoke",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: {
          reason: eventType,
          kind: eventType,
          workspaceId: input.workspaceId,
          docId: input.docId,
          userId: input.targetUserId,
          newRole: effectiveAfter.role,
          revokedAtMs: Date.now(),
        },
      }),
    );

    return { docId: input.docId, userId: input.targetUserId, role: effectiveAfter.role };
  }

  async createNamedVersion(input: {
    workspaceId: string;
    docId: string;
    actorUserId: string;
    actorWsRole: WorkspaceRole;
    name: string;
  }): Promise<{ id: string; name: string; createdAt: string }> {
    const versionId = crypto.randomUUID();
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.actorUserId,
        wsRole: input.actorWsRole,
      });
      if (!doc || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài liệu",
        });
      }
      if (role !== "OWNER" && role !== "EDITOR") {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "Chỉ chủ sở hữu hoặc biên tập viên mới được gắn phiên bản",
        });
      }

      await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [input.docId]);
      const { stateBuf } = await this.loadMergedStateBufferTx(
        client,
        input.workspaceId,
        input.docId,
      );
      const ins = await client.query<{ created_at: Date }>(
        `INSERT INTO doc_named_versions (id, workspace_id, document_id, name, state_blob, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING created_at`,
        [versionId, input.workspaceId, input.docId, input.name.trim(), stateBuf, input.actorUserId],
      );
      return {
        id: versionId,
        name: input.name.trim(),
        createdAt: ins.rows[0]!.created_at.toISOString(),
      };
    });
  }

  async listNamedVersions(input: {
    workspaceId: string;
    docId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<Array<{ id: string; name: string; createdBy: string; createdAt: string }>> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.userId,
        wsRole: input.wsRole,
      });
      if (!doc || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài liệu",
        });
      }
      const res = await client.query<{
        id: string;
        name: string;
        created_by: string;
        created_at: Date;
      }>(
        `SELECT id, name, created_by, created_at
         FROM doc_named_versions
         WHERE workspace_id = $1 AND document_id = $2
         ORDER BY created_at DESC
         LIMIT 50`,
        [input.workspaceId, input.docId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        name: r.name,
        createdBy: r.created_by,
        createdAt: r.created_at.toISOString(),
      }));
    });
  }

  async getNamedVersionPreview(input: {
    workspaceId: string;
    docId: string;
    versionId: string;
    userId: string;
    wsRole: WorkspaceRole;
  }): Promise<{
    id: string;
    name: string;
    createdBy: string;
    createdByName: string;
    createdAt: string;
    stateBase64: string;
    plainText: string;
  }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.userId,
        wsRole: input.wsRole,
      });
      if (!doc || role === "NONE") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy tài liệu",
        });
      }
      const res = await client.query<{
        id: string;
        name: string;
        created_by: string;
        display_name: string;
        created_at: Date;
        state_blob: Buffer;
      }>(
        `SELECT v.id, v.name, v.created_by, COALESCE(u.display_name, 'Thành viên') AS display_name,
                v.created_at, v.state_blob
         FROM doc_named_versions v
         LEFT JOIN users u ON u.id = v.created_by
         WHERE v.workspace_id = $1 AND v.document_id = $2 AND v.id = $3
         LIMIT 1`,
        [input.workspaceId, input.docId, input.versionId],
      );
      const row = res.rows[0];
      if (!row) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Không tìm thấy phiên bản đã lưu",
        });
      }
      const yd = new Y.Doc();
      if (row.state_blob.length > 0) {
        Y.applyUpdate(yd, new Uint8Array(row.state_blob), "preview");
      }
      return {
        id: row.id,
        name: row.name,
        createdBy: row.created_by,
        createdByName: row.display_name,
        createdAt: row.created_at.toISOString(),
        stateBase64: row.state_blob.toString("base64"),
        plainText: extractPlainTextFromYDoc(yd),
      };
    });
  }

  /**
   * Khôi phục named version bằng cách tạo BẢN CẬP NHẬT YJS MỚI (tuyệt đối không xoá lịch sử).
   */
  async restoreNamedVersion(input: {
    workspaceId: string;
    docId: string;
    versionId: string;
    actorUserId: string;
    actorWsRole: WorkspaceRole;
  }): Promise<{ restoredVersionId: string; updateBase64: string }> {
    const restoreResult = await this.dbService.withTenant(
      input.workspaceId,
      async ({ client }) => {
        const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
          workspaceId: input.workspaceId,
          docId: input.docId,
          userId: input.actorUserId,
          wsRole: input.actorWsRole,
        });
        if (!doc || role === "NONE") {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: "Không tìm thấy tài liệu",
          });
        }
        if (role !== "OWNER" && role !== "EDITOR") {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "Bạn không có quyền khôi phục phiên bản tài liệu",
          });
        }

        await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [input.docId]);

        const verRes = await client.query<{ state_blob: Buffer }>(
          `SELECT state_blob
           FROM doc_named_versions
           WHERE workspace_id = $1 AND document_id = $2 AND id = $3
           LIMIT 1`,
          [input.workspaceId, input.docId, input.versionId],
        );
        const verRow = verRes.rows[0];
        if (!verRow) {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: "Không tìm thấy phiên bản đã lưu",
          });
        }

        const { stateBuf } = await this.loadMergedStateBufferTx(
          client,
          input.workspaceId,
          input.docId,
        );
        const currentDoc = new Y.Doc();
        if (stateBuf.length > 0) {
          Y.applyUpdate(currentDoc, new Uint8Array(stateBuf), "db_init");
        }
        const targetDoc = new Y.Doc();
        if (verRow.state_blob.length > 0) {
          Y.applyUpdate(targetDoc, new Uint8Array(verRow.state_blob), "db_init");
        }

        const generatedUpdates: Uint8Array[] = [];
        currentDoc.on("update", (u: Uint8Array, origin: unknown) => {
          if (origin === "restore") {
            generatedUpdates.push(u);
          }
        });

        currentDoc.transact(() => {
          const curFrag = currentDoc.getXmlFragment("default");
          if (curFrag.length > 0) {
            curFrag.delete(0, curFrag.length);
          }
          const targetFrag = targetDoc.getXmlFragment("default");
          const clones: Array<Y.XmlElement | Y.XmlText> = [];
          for (const child of targetFrag.toArray()) {
            if (child instanceof Y.XmlElement) {
              clones.push(cloneXmlElement(child));
            } else if (child instanceof Y.XmlText) {
              const t = new Y.XmlText();
              t.insert(0, String(child.toString()));
              clones.push(t);
            }
          }
          if (clones.length > 0) {
            curFrag.insert(0, clones);
          }
        }, "restore");

        const restoreUpdate =
          generatedUpdates.length > 0 ? Y.mergeUpdates(generatedUpdates) : new Uint8Array(0);
        if (restoreUpdate.length > 0) {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [input.workspaceId, input.docId, Buffer.from(restoreUpdate), input.actorUserId],
          );
          await client.query(
            `UPDATE documents SET updated_at = now() WHERE workspace_id = $1 AND id = $2`,
            [input.workspaceId, input.docId],
          );
          if (doc.type === "WIKI_PAGE") {
            await this.syncWikiLinksTx(client, input.workspaceId, input.docId, currentDoc);
          }
        }

        return {
          restoredVersionId: input.versionId,
          updateBase64: Buffer.from(restoreUpdate).toString("base64"),
        };
      },
    );

    if (restoreResult.updateBase64.length > 0) {
      await this.redis.publish(
        `ws:${input.workspaceId}:doc:${input.docId}`,
        JSON.stringify({
          originGw: "api-restore",
          kind: "update",
          updateBase64: restoreResult.updateBase64,
        }),
      );
    }

    return restoreResult;
  }

  async checkDocAccessInternal(input: {
    workspaceId: string;
    docId: string;
    userId: string;
    wsRole?: WorkspaceRole;
  }): Promise<{ role: DocRole; snapshotVersion: number; displayName: string }> {
    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      const mRes = await client.query<{
        role: WorkspaceRole;
        status: string;
        display_name: string;
      }>(
        `SELECT m.role, m.status, u.display_name
         FROM workspace_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = $1 AND m.user_id = $2
         LIMIT 1`,
        [input.workspaceId, input.userId],
      );
      const member = mRes.rows[0];
      if (!member || member.status !== "ACTIVE") {
        return { role: "NONE", snapshotVersion: 0, displayName: "" };
      }
      const wsRole = input.wsRole ?? member.role;

      const { role, doc } = await this.resolveEffectiveDocRoleTx(client, {
        workspaceId: input.workspaceId,
        docId: input.docId,
        userId: input.userId,
        wsRole,
      });
      return {
        role,
        snapshotVersion: doc?.snapshotVersion ?? 0,
        displayName: member.display_name,
      };
    });
  }

  async getDocStateInternal(
    workspaceId: string,
    docId: string,
  ): Promise<{ snapshotVersion: number; stateBase64: string }> {
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const { snapshotVersion, stateBuf } = await this.loadMergedStateBufferTx(
        client,
        workspaceId,
        docId,
      );
      return { snapshotVersion, stateBase64: stateBuf.toString("base64") };
    });
  }

  async appendYjsUpdateInternal(input: {
    workspaceId: string;
    docId: string;
    updateBase64: string;
    userId?: string;
  }): Promise<{ id: number }> {
    const raw = Buffer.from(input.updateBase64, "base64");
    if (raw.length === 0) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Yjs update trống",
      });
    }
    if (raw.length > MAX_DOC_STATE_BYTES) {
      throw new HttpException(
        {
          code: ErrorCode.VALIDATION_ERROR,
          message: "Kích thước update vượt quá giới hạn tài liệu",
        },
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }

    return this.dbService.withTenant(input.workspaceId, async ({ client }) => {
      // Bắt buộc lấy advisory lock cùng khoá với Compactor (ADR-0004 / F-05)
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('doc:' || $1))`, [input.docId]);

      const ins = await client.query<{ id: string }>(
        `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
         VALUES ($1, $2, $3, $4)
         RETURNING id::text AS id`,
        [input.workspaceId, input.docId, raw, input.userId ?? null],
      );
      const docRes = await client.query<{ type: "STANDALONE" | "WIKI_PAGE" }>(
        `UPDATE documents SET updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING type`,
        [input.workspaceId, input.docId],
      );
      if (docRes.rows[0]?.type === "WIKI_PAGE") {
        const { stateBuf } = await this.loadMergedStateBufferTx(
          client,
          input.workspaceId,
          input.docId,
        );
        const mergedDoc = new Y.Doc();
        if (stateBuf.length > 0) {
          Y.applyUpdate(mergedDoc, new Uint8Array(stateBuf), "link_scan");
        }
        await this.syncWikiLinksTx(client, input.workspaceId, input.docId, mergedDoc);
      }
      return { id: Number(ins.rows[0]!.id) };
    });
  }

  async revalidateDocSubscriptionsInternal(
    workspaceId: string,
    checks: Array<{ userId: string; docIds: string[] }>,
  ): Promise<{ rolesByUserDoc: Record<string, Record<string, DocRole>> }> {
    const rolesByUserDoc: Record<string, Record<string, DocRole>> = {};
    if (checks.length === 0) return { rolesByUserDoc };

    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      for (const item of checks) {
        rolesByUserDoc[item.userId] = {};
        const mRes = await client.query<{ role: WorkspaceRole; status: string }>(
          `SELECT role, status FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
          [workspaceId, item.userId],
        );
        const member = mRes.rows[0];
        for (const docId of item.docIds) {
          if (!member || member.status !== "ACTIVE") {
            rolesByUserDoc[item.userId]![docId] = "NONE";
            continue;
          }
          const { role } = await this.resolveEffectiveDocRoleTx(client, {
            workspaceId,
            docId,
            userId: item.userId,
            wsRole: member.role,
          });
          rolesByUserDoc[item.userId]![docId] = role;
        }
      }
      return { rolesByUserDoc };
    });
  }
}
