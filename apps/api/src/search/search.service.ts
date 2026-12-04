import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import {
  buildFoldedAwareHighlight,
  decodeSearchCursor,
  DEFAULT_SEARCH_LIMIT,
  encodeSearchCursor,
  ErrorCode,
  foldVietnameseSearchText,
  MAX_SEARCH_FETCH_ROUNDS,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_CHARS,
  normalizeUserSearchQuery,
  parseSentinelHighlight,
  SearchEntityTypeSchema,
  type DocRole,
  type SearchEntityType,
  type SearchResponseDto,
  type SearchResultItem,
  type SearchResultKind,
  type WikiPageStatus,
  type WikiSpaceAclMode,
  type WikiSpaceRole,
  type WorkspaceRole,
} from "@nexushub/shared";
import {
  createMeiliWorkspaceTenantToken,
  MEILI_SEARCH_INDEX_UID,
  MeiliHttpClient,
  resolveApiMeiliSearchAuth,
  type MeiliSearchHit,
} from "@nexushub/shared/meili-client";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { DatabaseService } from "../database/database.service.js";
import { computeEffectiveDocRoleFromRow, extractPlainTextFromYDoc } from "../docs/docs.service.js";
import * as Y from "yjs";
import { mergeUpdatesInChunks } from "@nexushub/shared";

export const SEARCH_MEILI_CONFIG = Symbol("SEARCH_MEILI_CONFIG");

export interface SearchMeiliConfigOverride {
  host: string;
  searchKey: string;
  searchKeyUid?: string | null;
  indexUid?: string;
}

export type SearchSqlExecutionMode = "optimized" | "legacy_multi_query";
export type SearchBatchMode = "adaptive" | "legacy_3x";
export type SearchMeiliMode = "optimized_nodelay_slim" | "legacy_fetch_crop";

export interface SearchPhaseTiming {
  rateLimitMs: number;
  scopeReadMs: number;
  meiliMs: number;
  pgPostCheckMs: number;
  formatMs: number;
  totalServiceMs: number;
  rounds: number;
  rawHitsCount: number;
  batchMode: SearchBatchMode;
  meiliMode: SearchMeiliMode;
}

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_ACL_TOKEN_RE =
  /^(?:ws:[0-9a-f-]{36}:(?:public_channels|workspace_spaces|workspace_docs|members_directory)|(?:ch|sp|doc|user):[0-9a-f-]{36})$/i;
const ALLOWED_KINDS = new Set<SearchResultKind>([
  "MESSAGE",
  "WIKI_PAGE",
  "DOC",
  "CHANNEL",
  "MEMBER",
]);

interface PostCheckedData {
  id: string;
  entityId: string;
  kind: SearchResultKind;
  liveTitle: string;
  liveContent: string | null; // null đối với DOC/WIKI_PAGE để giữ nội dung trích từ Meilisearch đã kiểm chứng không xoá
  channelId: string | null;
  channelName: string | null;
  spaceId: string | null;
  spaceName: string | null;
  seq: number | null;
  isArchived: boolean;
  updatedAt: string;
}

@Injectable()
export class SearchService implements OnModuleDestroy {
  private readonly hlNonce = crypto.randomBytes(6).toString("hex");
  private readonly openSentinel: string;
  private readonly closeSentinel: string;
  private clientPromise: Promise<{
    client: MeiliHttpClient;
    legacyFetchClient: MeiliHttpClient;
    searchKey: string;
    searchKeyUid: string | null;
    indexUid: string;
  }> | null = null;

  constructor(
    @Inject(DatabaseService) private readonly dbService: DatabaseService,
    @Optional() @Inject(RateLimitService) private readonly rateLimitService?: RateLimitService,
    @Optional()
    @Inject(SEARCH_MEILI_CONFIG)
    private readonly meiliOverride?: SearchMeiliConfigOverride,
  ) {
    this.openSentinel = `__NH_HL_O_${this.hlNonce}__`;
    this.closeSentinel = `__NH_HL_C_${this.hlNonce}__`;
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.clientPromise) return;
    const promise = this.clientPromise;
    this.clientPromise = null;
    try {
      const runtime = await promise;
      runtime.client.close();
      runtime.legacyFetchClient.close();
    } catch {
      // Bỏ qua nếu quá trình khởi tạo runtime chưa hoàn tất trước khi shutdown
    }
  }

  private getMeiliRuntime(): Promise<{
    client: MeiliHttpClient;
    legacyFetchClient: MeiliHttpClient;
    searchKey: string;
    searchKeyUid: string | null;
    indexUid: string;
  }> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        if (this.meiliOverride) {
          return {
            client: new MeiliHttpClient(this.meiliOverride.host, this.meiliOverride.searchKey),
            legacyFetchClient: new MeiliHttpClient(
              this.meiliOverride.host,
              this.meiliOverride.searchKey,
              { useFetch: true },
            ),
            searchKey: this.meiliOverride.searchKey,
            searchKeyUid: this.meiliOverride.searchKeyUid ?? null,
            indexUid: this.meiliOverride.indexUid ?? MEILI_SEARCH_INDEX_UID,
          };
        }
        const resolved = await resolveApiMeiliSearchAuth();
        return {
          client: new MeiliHttpClient(resolved.host, resolved.searchKey),
          legacyFetchClient: new MeiliHttpClient(resolved.host, resolved.searchKey, {
            useFetch: true,
          }),
          searchKey: resolved.searchKey,
          searchKeyUid: resolved.searchKeyUid,
          indexUid: MEILI_SEARCH_INDEX_UID,
        };
      })().catch((err) => {
        this.clientPromise = null;
        throw err;
      });
    }
    return this.clientPromise;
  }

  /**
   * Dựng biểu thức filter của Meilisearch CHỈ TỪ dữ liệu UUID/enum do chính server xác thực.
   * TUYỆT ĐỐI KHÔNG chèn bất kỳ ký tự nào từ người dùng (`q`, `cursor`, raw query string) vào biểu thức filter!
   */
  static buildServerEnforcedFilter(params: {
    workspaceId: string;
    aclTokens: string[];
    typeFilter: SearchEntityType;
  }): string {
    if (!STRICT_UUID_RE.test(params.workspaceId)) {
      throw new Error("Invalid workspaceId UUID for search filter");
    }
    const safeTokens = params.aclTokens.filter((t) => STRICT_ACL_TOKEN_RE.test(t));
    if (safeTokens.length === 0) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Người dùng không có phạm vi quyền đọc nào trong Workspace",
      });
    }

    const clauses = [
      `workspace_id = "${params.workspaceId}"`,
      `acl_tokens IN [${safeTokens.map((t) => `"${t}"`).join(", ")}]`,
    ];

    if (params.typeFilter !== "ALL") {
      if (!ALLOWED_KINDS.has(params.typeFilter)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Loại tài nguyên lọc không hợp lệ",
        });
      }
      clauses.push(`kind = "${params.typeFilter}"`);
    }

    return clauses.join(" AND ");
  }

  /**
   * MỘT CÂU SQL DUY NHẤT đọc đồng thời trạng thái thành viên ACTIVE + toàn bộ phạm vi quyền (`acl_tokens`)
   * của người dùng trong Workspace dưới `FORCE RLS` (`app_rls_user`).
   */
  private async readEffectiveScopesSingleSqlTx(
    client: PoolClient,
    workspaceId: string,
    userId: string,
  ): Promise<{ role: WorkspaceRole; scopes: string[] } | null> {
    const res = await client.query<{ role: WorkspaceRole; token: string }>(
      `WITH active_mem AS (
         SELECT wm.role
         FROM workspace_memberships wm
         JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1
           AND wm.user_id = $2
           AND wm.status = 'ACTIVE'
           AND u.status = 'ACTIVE'
         LIMIT 1
       )
       SELECT am.role, tok.token
       FROM active_mem am
       CROSS JOIN LATERAL (
         SELECT 'user:' || $2::text AS token
         WHERE am.role <> 'GUEST'
         UNION ALL
         SELECT 'ws:' || $1::text || ':public_channels'
         WHERE am.role <> 'GUEST'
         UNION ALL
         SELECT 'ws:' || $1::text || ':workspace_spaces'
         WHERE am.role <> 'GUEST'
         UNION ALL
         SELECT 'ws:' || $1::text || ':workspace_docs'
         WHERE am.role <> 'GUEST'
         UNION ALL
         SELECT 'ws:' || $1::text || ':members_directory'
         WHERE am.role <> 'GUEST'
         UNION ALL
         SELECT 'ch:' || cm.channel_id::text
         FROM channel_members cm
         WHERE cm.workspace_id = $1
           AND cm.user_id = $2
           AND (
             am.role <> 'GUEST'
             OR EXISTS (
               SELECT 1 FROM guest_resource_grants gr
               WHERE gr.workspace_id = $1
                 AND gr.user_id = $2
                 AND gr.resource_type = 'CHANNEL'
                 AND gr.resource_id = cm.channel_id
             )
           )
         UNION ALL
         SELECT 'sp:' || sm.space_id::text
         FROM wiki_space_members sm
         WHERE sm.workspace_id = $1
           AND sm.user_id = $2
           AND am.role <> 'GUEST'
         UNION ALL
         SELECT 'sp:' || gr.resource_id::text
         FROM guest_resource_grants gr
         WHERE gr.workspace_id = $1
           AND gr.user_id = $2
           AND gr.resource_type = 'WIKI_SPACE'
           AND am.role = 'GUEST'
         UNION ALL
         SELECT 'doc:' || da.document_id::text
         FROM doc_acls da
         WHERE da.workspace_id = $1
           AND da.user_id = $2
           AND da.role <> 'NONE'
           AND (
             am.role <> 'GUEST'
             OR EXISTS (
               SELECT 1 FROM guest_resource_grants gr
               WHERE gr.workspace_id = $1
                 AND gr.user_id = $2
                 AND gr.resource_type = 'DOC'
                 AND gr.resource_id = da.document_id
             )
           )
         UNION ALL
         SELECT 'doc:' || gr.resource_id::text
         FROM guest_resource_grants gr
         WHERE gr.workspace_id = $1
           AND gr.user_id = $2
           AND gr.resource_type = 'DOC'
           AND am.role = 'GUEST'
       ) tok`,
      [workspaceId, userId],
    );

    if (res.rows.length === 0) {
      // Kiểm tra riêng trường hợp Guest ACTIVE nhưng chưa được cấp bất kỳ grant nào
      const guestCheck = await client.query<{ role: WorkspaceRole }>(
        `SELECT wm.role
         FROM workspace_memberships wm
         JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1 AND wm.user_id = $2 AND wm.status = 'ACTIVE' AND u.status = 'ACTIVE'
         LIMIT 1`,
        [workspaceId, userId],
      );
      if (guestCheck.rows.length === 0) {
        return null;
      }
      return { role: guestCheck.rows[0]!.role, scopes: [] };
    }

    const role = res.rows[0]!.role;
    const scopes = Array.from(new Set(res.rows.map((r) => r.token)));
    return { role, scopes };
  }

  /**
   * Chế độ truy vấn tách rời truyền thống (5 câu SQL riêng + mượn pool riêng) chỉ dùng để đo đối chứng Trước/Sau (Điều kiện #2).
   */
  private async readEffectiveScopesLegacyMultiQuery(
    workspaceId: string,
    userId: string,
  ): Promise<{ role: WorkspaceRole; scopes: string[] } | null> {
    return this.dbService.withTenant(workspaceId, async ({ client }) => {
      const memRes = await client.query<{ role: WorkspaceRole }>(
        `SELECT wm.role
         FROM workspace_memberships wm
         JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1 AND wm.user_id = $2 AND wm.status = 'ACTIVE' AND u.status = 'ACTIVE'
         LIMIT 1`,
        [workspaceId, userId],
      );
      const role = memRes.rows[0]?.role;
      if (!role) return null;

      const scopes: string[] = [];
      if (role !== "GUEST") {
        scopes.push(
          `user:${userId}`,
          `ws:${workspaceId}:public_channels`,
          `ws:${workspaceId}:workspace_spaces`,
          `ws:${workspaceId}:workspace_docs`,
          `ws:${workspaceId}:members_directory`,
        );
      }

      const chRes = await client.query<{ channel_id: string }>(
        role === "GUEST"
          ? `SELECT cm.channel_id::text AS channel_id
             FROM channel_members cm
             JOIN guest_resource_grants gr
               ON gr.workspace_id = cm.workspace_id
              AND gr.user_id = cm.user_id
              AND gr.resource_type = 'CHANNEL'
              AND gr.resource_id = cm.channel_id
             WHERE cm.workspace_id = $1 AND cm.user_id = $2`
          : `SELECT channel_id::text AS channel_id FROM channel_members WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, userId],
      );
      for (const r of chRes.rows) scopes.push(`ch:${r.channel_id}`);

      const spRes = await client.query<{ space_id: string }>(
        role === "GUEST"
          ? `SELECT resource_id::text AS space_id FROM guest_resource_grants WHERE workspace_id = $1 AND user_id = $2 AND resource_type = 'WIKI_SPACE'`
          : `SELECT space_id::text AS space_id FROM wiki_space_members WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, userId],
      );
      for (const r of spRes.rows) scopes.push(`sp:${r.space_id}`);

      const docRes = await client.query<{ doc_id: string }>(
        role === "GUEST"
          ? `SELECT resource_id::text AS doc_id FROM guest_resource_grants WHERE workspace_id = $1 AND user_id = $2 AND resource_type = 'DOC'`
          : `SELECT document_id::text AS doc_id FROM doc_acls WHERE workspace_id = $1 AND user_id = $2 AND role <> 'NONE'`,
        [workspaceId, userId],
      );
      for (const r of docRes.rows) scopes.push(`doc:${r.doc_id}`);

      return { role, scopes: Array.from(new Set(scopes)) };
    });
  }

  /**
   * Hậu kiểm (Post-check) FAIL-CLOSED trên PostgreSQL dưới `FORCE RLS`:
   * - Kiểm tra lại tư cách thành viên ACTIVE ngay tại thời điểm hậu kiểm (bắt được cả thu hồi diễn ra trong vài ms chờ Meilisearch).
   * - Xác minh quyền đọc thực sự + trạng thái chưa xoá (`ADR-0012`) + không phải `DRAFT`/`ARCHIVED` cho MỌI ứng viên.
   * - Nếu PostgreSQL ném lỗi -> để lỗi nổi lên chặn hoàn toàn phản hồi (fail-closed), TUYỆT ĐỐI không trả dữ liệu thô từ Meilisearch.
   */
  private async postCheckHitsTx(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    hits: MeiliSearchHit[],
  ): Promise<Map<string, PostCheckedData>> {
    const allowedMap = new Map<string, PostCheckedData>();
    if (hits.length === 0) return allowedMap;

    const memRes = await client.query<{ role: WorkspaceRole }>(
      `SELECT wm.role
       FROM workspace_memberships wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = $1 AND wm.user_id = $2 AND wm.status = 'ACTIVE' AND u.status = 'ACTIVE'
       LIMIT 1`,
      [workspaceId, userId],
    );
    const wsRole = memRes.rows[0]?.role;
    if (!wsRole) {
      // Thành viên vừa bị gỡ khỏi workspace trong lúc chỉ mục chưa kịp đồng bộ -> chặn 100%
      return allowedMap;
    }

    const msgEntityIds: string[] = [];
    const chEntityIds: string[] = [];
    const docAndWikiEntityIds: string[] = [];
    const memberEntityIds: string[] = [];

    for (const h of hits) {
      if (!STRICT_UUID_RE.test(h.entity_id)) continue;
      if (h.kind === "MESSAGE") msgEntityIds.push(h.entity_id);
      else if (h.kind === "CHANNEL") chEntityIds.push(h.entity_id);
      else if (h.kind === "DOC" || h.kind === "WIKI_PAGE") docAndWikiEntityIds.push(h.entity_id);
      else if (h.kind === "MEMBER") memberEntityIds.push(h.entity_id);
    }

    // 1. Batch verify MESSAGEs (ADR-0012: deleted_at IS NULL + quyền đọc kênh hiện tại)
    if (msgEntityIds.length > 0) {
      const msgRes = await client.query<{
        id: string;
        channel_id: string;
        seq: string;
        content: string;
        edited_at: Date | null;
        created_at: Date;
        channel_name: string;
        channel_type: "PUBLIC" | "PRIVATE" | "DM";
        sender_name: string;
      }>(
        `SELECT m.id, m.channel_id, m.seq::text AS seq, m.content, m.edited_at, m.created_at,
                c.name AS channel_name, c.type AS channel_type, u.display_name AS sender_name
         FROM messages m
         JOIN channels c ON c.workspace_id = m.workspace_id AND c.id = m.channel_id
         JOIN users u ON u.id = m.sender_id
         WHERE m.workspace_id = $1
           AND m.id = ANY($2::uuid[])
           AND m.deleted_at IS NULL
           AND (
             ($4 <> 'GUEST' AND (
               c.type = 'PUBLIC'
               OR EXISTS (
                 SELECT 1 FROM channel_members cm
                 WHERE cm.workspace_id = $1 AND cm.channel_id = c.id AND cm.user_id = $3
               )
             ))
             OR ($4 = 'GUEST' AND EXISTS (
               SELECT 1 FROM channel_members cm
               JOIN guest_resource_grants gr
                 ON gr.workspace_id = cm.workspace_id
                AND gr.user_id = cm.user_id
                AND gr.resource_type = 'CHANNEL'
                AND gr.resource_id = cm.channel_id
               WHERE cm.workspace_id = $1 AND cm.channel_id = c.id AND cm.user_id = $3
             ))
           )`,
        [workspaceId, msgEntityIds, userId, wsRole],
      );
      for (const r of msgRes.rows) {
        const docKey = `msg_${r.id}`;
        const ts = (r.edited_at ?? r.created_at).toISOString();
        const title =
          r.channel_type === "DM"
            ? `Tin nhắn trực tiếp (${r.sender_name})`
            : `#${r.channel_name} — ${r.sender_name}`;
        allowedMap.set(docKey, {
          id: docKey,
          entityId: r.id,
          kind: "MESSAGE",
          liveTitle: title,
          liveContent: r.content,
          channelId: r.channel_id,
          channelName: r.channel_type === "DM" ? "DM" : r.channel_name,
          spaceId: null,
          spaceName: null,
          seq: Number(r.seq),
          isArchived: false,
          updatedAt: ts,
        });
      }
    }

    // 2. Batch verify CHANNELs
    if (chEntityIds.length > 0) {
      const chRes = await client.query<{
        id: string;
        name: string;
        type: "PUBLIC" | "PRIVATE" | "DM";
        created_at: Date;
      }>(
        `SELECT c.id, c.name, c.type, c.created_at
         FROM channels c
         WHERE c.workspace_id = $1
           AND c.id = ANY($2::uuid[])
           AND c.type <> 'DM'
           AND (
             ($4 <> 'GUEST' AND (
               c.type = 'PUBLIC'
               OR EXISTS (
                 SELECT 1 FROM channel_members cm
                 WHERE cm.workspace_id = $1 AND cm.channel_id = c.id AND cm.user_id = $3
               )
             ))
             OR ($4 = 'GUEST' AND EXISTS (
               SELECT 1 FROM channel_members cm
               JOIN guest_resource_grants gr
                 ON gr.workspace_id = cm.workspace_id
                AND gr.user_id = cm.user_id
                AND gr.resource_type = 'CHANNEL'
                AND gr.resource_id = cm.channel_id
               WHERE cm.workspace_id = $1 AND cm.channel_id = c.id AND cm.user_id = $3
             ))
           )`,
        [workspaceId, chEntityIds, userId, wsRole],
      );
      for (const r of chRes.rows) {
        const docKey = `ch_${r.id}`;
        allowedMap.set(docKey, {
          id: docKey,
          entityId: r.id,
          kind: "CHANNEL",
          liveTitle: `#${r.name}`,
          liveContent:
            r.type === "PUBLIC" ? `Kênh công khai #${r.name}` : `Kênh riêng tư #${r.name}`,
          channelId: r.id,
          channelName: r.name,
          spaceId: null,
          spaceName: null,
          seq: null,
          isArchived: false,
          updatedAt: r.created_at.toISOString(),
        });
      }
    }

    // 3. Batch verify STANDALONE DOCs & PUBLISHED WIKI_PAGEs qua đúng `computeEffectiveDocRoleFromRow`
    if (docAndWikiEntityIds.length > 0) {
      const docRes = await client.query<{
        id: string;
        title: string;
        type: "STANDALONE" | "WIKI_PAGE";
        owner_id: string;
        acl_mode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
        default_role: "EDITOR" | "COMMENTER" | "VIEWER";
        updated_at: Date;
        explicit_role: DocRole | null;
        has_guest_grant: boolean;
        wiki_status: WikiPageStatus | null;
        space_id: string | null;
        space_name: string | null;
        space_acl_mode: WikiSpaceAclMode | null;
        space_member_role: WikiSpaceRole | null;
        has_space_guest_grant: boolean;
      }>(
        `SELECT d.id, d.title, d.type, d.owner_id, d.acl_mode, d.default_role, d.updated_at,
                da.role AS explicit_role,
                EXISTS (
                  SELECT 1 FROM guest_resource_grants gr
                  WHERE gr.workspace_id = d.workspace_id
                    AND gr.user_id = $3
                    AND gr.resource_type = 'DOC'
                    AND gr.resource_id = d.id
                ) AS has_guest_grant,
                wp.status AS wiki_status,
                wp.space_id,
                ws.name AS space_name,
                ws.acl_mode AS space_acl_mode,
                sm.role AS space_member_role,
                EXISTS (
                  SELECT 1 FROM guest_resource_grants grs
                  WHERE grs.workspace_id = d.workspace_id
                    AND grs.user_id = $3
                    AND grs.resource_type = 'WIKI_SPACE'
                    AND grs.resource_id = wp.space_id
                ) AS has_space_guest_grant
         FROM documents d
         LEFT JOIN doc_acls da
           ON da.workspace_id = d.workspace_id AND da.document_id = d.id AND da.user_id = $3
         LEFT JOIN wiki_pages wp
           ON wp.workspace_id = d.workspace_id AND wp.document_id = d.id
         LEFT JOIN wiki_spaces ws
           ON ws.workspace_id = d.workspace_id AND ws.id = wp.space_id
         LEFT JOIN wiki_space_members sm
           ON sm.workspace_id = d.workspace_id AND sm.space_id = wp.space_id AND sm.user_id = $3
         WHERE d.workspace_id = $1
           AND d.id = ANY($2::uuid[])
           AND d.deleted_at IS NULL`,
        [workspaceId, docAndWikiEntityIds, userId],
      );

      for (const r of docRes.rows) {
        if (r.type === "WIKI_PAGE") {
          // Đường Meilisearch chính chỉ trả trang PUBLISHED (DRAFT và ARCHIVED bị loại)
          if (r.wiki_status !== "PUBLISHED") continue;
        }
        const effectiveRole = computeEffectiveDocRoleFromRow({
          userId,
          wsRole,
          ownerId: r.owner_id,
          aclMode: r.acl_mode,
          defaultRole: r.default_role,
          explicitRole: r.explicit_role,
          hasGuestGrant: r.has_guest_grant,
          wikiStatus: r.type === "WIKI_PAGE" ? r.wiki_status : null,
          spaceAclMode: r.space_acl_mode,
          spaceMemberRole: r.space_member_role,
          hasSpaceGuestGrant: r.has_space_guest_grant,
        });
        if (effectiveRole === "NONE") continue;

        const kind: SearchResultKind = r.type === "WIKI_PAGE" ? "WIKI_PAGE" : "DOC";
        const docKey = kind === "WIKI_PAGE" ? `wiki_${r.id}` : `doc_${r.id}`;
        allowedMap.set(docKey, {
          id: docKey,
          entityId: r.id,
          kind,
          liveTitle: r.title,
          liveContent: null,
          channelId: null,
          channelName: null,
          spaceId: r.space_id,
          spaceName: r.space_name,
          seq: null,
          isArchived: false,
          updatedAt: r.updated_at.toISOString(),
        });
      }
    }

    // 4. Batch verify MEMBERs (ẩn hoàn toàn khỏi GUEST, ẩn thành viên đã bị gỡ)
    if (memberEntityIds.length > 0 && wsRole !== "GUEST") {
      const memRows = await client.query<{
        membership_id: string;
        user_id: string;
        role: string;
        joined_at: Date;
        display_name: string;
        email: string;
      }>(
        `SELECT m.id AS membership_id, m.user_id, m.role, m.joined_at, u.display_name, u.email
         FROM workspace_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = $1
           AND m.user_id = ANY($2::uuid[])
           AND m.status = 'ACTIVE'
           AND u.status = 'ACTIVE'`,
        [workspaceId, memberEntityIds],
      );
      for (const r of memRows.rows) {
        const docKey = `mem_${r.membership_id}`;
        allowedMap.set(docKey, {
          id: docKey,
          entityId: r.user_id,
          kind: "MEMBER",
          liveTitle: r.display_name,
          liveContent: `${r.display_name} (${r.email}) — ${r.role}`,
          channelId: null,
          channelName: null,
          spaceId: null,
          spaceName: null,
          seq: null,
          isArchived: false,
          updatedAt: r.joined_at.toISOString(),
        });
      }
    }

    return allowedMap;
  }

  /**
   * Khi người dùng bật cờ `includeArchived=true` (tùy chọn), tìm thêm các trang Wiki ở trạng thái `ARCHIVED`
   * trực tiếp từ PostgreSQL dưới `FORCE RLS` + `computeEffectiveDocRoleFromRow` (vì trang `ARCHIVED` đã được
   * rút hoàn toàn khỏi chỉ mục Meilisearch chính theo Điều kiện #4).
   */
  private async searchArchivedWikiPagesTx(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    wsRole: WorkspaceRole,
    cleanQuery: string,
    limit: number,
  ): Promise<SearchResultItem[]> {
    const queryTokens = foldVietnameseSearchText(cleanQuery)
      .split(" ")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    if (queryTokens.length === 0) return [];

    const rowsRes = await client.query<{
      id: string;
      title: string;
      owner_id: string;
      acl_mode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
      default_role: "EDITOR" | "COMMENTER" | "VIEWER";
      updated_at: Date;
      explicit_role: DocRole | null;
      has_guest_grant: boolean;
      space_id: string;
      space_name: string;
      space_acl_mode: WikiSpaceAclMode;
      space_member_role: WikiSpaceRole | null;
      has_space_guest_grant: boolean;
      plain_text_extract: string | null;
      state_blob: Buffer | null;
    }>(
      `SELECT d.id, d.title, d.owner_id, d.acl_mode, d.default_role,
              GREATEST(d.updated_at, wp.updated_at) AS updated_at,
              da.role AS explicit_role,
              EXISTS (
                SELECT 1 FROM guest_resource_grants gr
                WHERE gr.workspace_id = d.workspace_id
                  AND gr.user_id = $2
                  AND gr.resource_type = 'DOC'
                  AND gr.resource_id = d.id
              ) AS has_guest_grant,
              wp.space_id,
              ws.name AS space_name,
              ws.acl_mode AS space_acl_mode,
              sm.role AS space_member_role,
              EXISTS (
                SELECT 1 FROM guest_resource_grants grs
                WHERE grs.workspace_id = d.workspace_id
                  AND grs.user_id = $2
                  AND grs.resource_type = 'WIKI_SPACE'
                  AND grs.resource_id = wp.space_id
              ) AS has_space_guest_grant,
              snap.plain_text_extract,
              snap.state_blob
       FROM wiki_pages wp
       JOIN documents d ON d.workspace_id = wp.workspace_id AND d.id = wp.document_id
       JOIN wiki_spaces ws ON ws.workspace_id = wp.workspace_id AND ws.id = wp.space_id
       LEFT JOIN doc_acls da
         ON da.workspace_id = d.workspace_id AND da.document_id = d.id AND da.user_id = $2
       LEFT JOIN wiki_space_members sm
         ON sm.workspace_id = d.workspace_id AND sm.space_id = wp.space_id AND sm.user_id = $2
       LEFT JOIN LATERAL (
         SELECT ds.plain_text_extract, ds.state_blob
         FROM doc_snapshots ds
         WHERE ds.workspace_id = d.workspace_id AND ds.document_id = d.id
         ORDER BY ds.snapshot_version DESC
         LIMIT 1
       ) snap ON TRUE
       WHERE wp.workspace_id = $1
         AND wp.status = 'ARCHIVED'
         AND d.deleted_at IS NULL
       ORDER BY wp.updated_at DESC
       LIMIT 200`,
      [workspaceId, userId],
    );

    const matched: SearchResultItem[] = [];
    for (const r of rowsRes.rows) {
      const role = computeEffectiveDocRoleFromRow({
        userId,
        wsRole,
        ownerId: r.owner_id,
        aclMode: r.acl_mode,
        defaultRole: r.default_role,
        explicitRole: r.explicit_role,
        hasGuestGrant: r.has_guest_grant,
        wikiStatus: "ARCHIVED",
        spaceAclMode: r.space_acl_mode,
        spaceMemberRole: r.space_member_role,
        hasSpaceGuestGrant: r.has_space_guest_grant,
      });
      if (role === "NONE") continue;

      let bodyText = r.plain_text_extract ?? "";
      if (!bodyText) {
        const updRes = await client.query<{ update_blob: Buffer }>(
          `SELECT update_blob FROM doc_yjs_updates WHERE workspace_id = $1 AND document_id = $2 ORDER BY id ASC`,
          [workspaceId, r.id],
        );
        const blobs: Uint8Array[] = [];
        if (r.state_blob?.length) blobs.push(new Uint8Array(r.state_blob));
        for (const u of updRes.rows) {
          if (u.update_blob?.length) blobs.push(new Uint8Array(u.update_blob));
        }
        if (blobs.length > 0) {
          const ydoc = new Y.Doc();
          Y.applyUpdate(ydoc, mergeUpdatesInChunks(blobs, Y.mergeUpdates));
          bodyText = extractPlainTextFromYDoc(ydoc);
        }
      }

      const combinedFolded = foldVietnameseSearchText(`${r.title} ${bodyText}`);
      const allTokensPresent = queryTokens.every((tok) => combinedFolded.includes(tok));
      if (!allTokensPresent) continue;

      const titleHl = buildFoldedAwareHighlight(r.title, cleanQuery, 160);
      const snippetHl = buildFoldedAwareHighlight(bodyText || r.title, cleanQuery, 220);

      matched.push({
        id: `wiki_${r.id}`,
        entityId: r.id,
        kind: "WIKI_PAGE",
        title: r.title,
        titleSegments: titleHl.segments,
        titleHtml: titleHl.safeHtml,
        snippetSegments: snippetHl.segments,
        snippetHtml: snippetHl.safeHtml,
        channelId: null,
        channelName: null,
        spaceId: r.space_id,
        spaceName: r.space_name,
        seq: null,
        isArchived: true,
        updatedAt: r.updated_at.toISOString(),
      });
      if (matched.length >= limit) break;
    }

    return matched;
  }

  private formatVerifiedHit(
    hit: MeiliSearchHit,
    verified: PostCheckedData,
    cleanQuery: string,
  ): SearchResultItem {
    const authoritativeTitle = verified.liveTitle;
    const authoritativeBody = verified.liveContent ?? hit.content ?? "";

    // Đối với title: nếu nội dung live từ DB khớp với Meilisearch và Meilisearch đã chèn sentinel, parse + escape XSS;
    // nếu khớp trên trường *_folded (không dấu) khiến sentinel rỗng, chạy buildFoldedAwareHighlight để đánh dấu từ có dấu tương ứng!
    let titleHl =
      hit._formatted?.title && verified.liveTitle === hit.title
        ? parseSentinelHighlight(hit._formatted.title, this.openSentinel, this.closeSentinel, 160)
        : { segments: [], safeHtml: "" };
    if (!titleHl.segments.some((s) => s.match)) {
      titleHl = buildFoldedAwareHighlight(authoritativeTitle, cleanQuery, 160);
    }

    let snippetHl =
      hit._formatted?.content &&
      (verified.liveContent === null || verified.liveContent === hit.content)
        ? parseSentinelHighlight(hit._formatted.content, this.openSentinel, this.closeSentinel, 220)
        : { segments: [], safeHtml: "" };
    if (!snippetHl.segments.some((s) => s.match)) {
      snippetHl = buildFoldedAwareHighlight(
        authoritativeBody || authoritativeTitle,
        cleanQuery,
        220,
      );
    }

    return {
      id: verified.id,
      entityId: verified.entityId,
      kind: verified.kind,
      title: authoritativeTitle,
      titleSegments: titleHl.segments,
      titleHtml: titleHl.safeHtml,
      snippetSegments: snippetHl.segments,
      snippetHtml: snippetHl.safeHtml,
      channelId: verified.channelId,
      channelName: verified.channelName,
      spaceId: verified.spaceId,
      spaceName: verified.spaceName,
      seq: verified.seq,
      isArchived: verified.isArchived,
      updatedAt: verified.updatedAt,
    };
  }

  async checkRateLimitOrThrow(workspaceId: string, userId: string): Promise<void> {
    if (!this.rateLimitService) return;
    const maxPerWindow = Number(process.env.SEARCH_RATE_LIMIT_MAX ?? 60);
    const windowSec = Number(process.env.SEARCH_RATE_LIMIT_WINDOW_SEC ?? 60);
    const res = await this.rateLimitService.consumeFixedWindow({
      key: `rl:search:ws:${workspaceId}:u:${userId}`,
      max: maxPerWindow,
      windowSec,
    });
    if (!res.allowed) {
      throw new HttpException(
        {
          code: ErrorCode.RATE_LIMITED,
          message: "Tần suất tìm kiếm vượt ngưỡng cho phép, vui lòng thử lại sau ít giây",
          retryAfterSeconds: res.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async search(params: {
    workspaceId: string;
    userId: string;
    query: string;
    type?: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
    sqlMode?: SearchSqlExecutionMode;
    batchMode?: SearchBatchMode;
    meiliMode?: SearchMeiliMode;
    onTiming?: (timing: SearchPhaseTiming) => void;
    skipRateLimit?: boolean;
  }): Promise<SearchResponseDto> {
    const tServiceStart = performance.now();
    if (!STRICT_UUID_RE.test(params.workspaceId) || !STRICT_UUID_RE.test(params.userId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Định danh Workspace hoặc người dùng không hợp lệ",
      });
    }

    const cleanQuery = normalizeUserSearchQuery(params.query ?? "");
    if (cleanQuery.length > MAX_SEARCH_QUERY_CHARS) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `Truy vấn tìm kiếm không được vượt quá ${MAX_SEARCH_QUERY_CHARS} ký tự`,
      });
    }
    if (cleanQuery.length === 0) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const parsedType = SearchEntityTypeSchema.safeParse(params.type ?? "ALL");
    if (!parsedType.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Bộ lọc loại thực thể không hợp lệ",
      });
    }
    const typeFilter = parsedType.data;

    const limit = Math.min(
      MAX_SEARCH_LIMIT,
      Math.max(1, Number.isFinite(params.limit) ? Math.floor(params.limit!) : DEFAULT_SEARCH_LIMIT),
    );

    let startRawOffset = 0;
    if (params.cursor !== undefined && params.cursor !== "") {
      const decoded = decodeSearchCursor(params.cursor);
      if (decoded === null) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Con trỏ phân trang (cursor) không hợp lệ",
        });
      }
      startRawOffset = decoded;
    }

    const tRlStart = performance.now();
    if (!params.skipRateLimit) {
      await this.checkRateLimitOrThrow(params.workspaceId, params.userId);
    }
    const rateLimitMs = performance.now() - tRlStart;

    try {
      const meiliRuntime = await this.getMeiliRuntime();
      const sqlMode = params.sqlMode ?? "optimized";
      const batchMode: SearchBatchMode = params.batchMode ?? "adaptive";
      const meiliMode: SearchMeiliMode = params.meiliMode ?? "optimized_nodelay_slim";
      const activeMeiliClient =
        meiliMode === "legacy_fetch_crop" ? meiliRuntime.legacyFetchClient : meiliRuntime.client;

      const executeSearchPipeline = async (
        readScopes: () => Promise<{ role: WorkspaceRole; scopes: string[] } | null>,
        runPostCheck: (hits: MeiliSearchHit[]) => Promise<Map<string, PostCheckedData>>,
        runArchivedLookup: (wsRole: WorkspaceRole, needed: number) => Promise<SearchResultItem[]>,
      ): Promise<SearchResponseDto> => {
        const tScopeStart = performance.now();
        const scopeInfo = await readScopes();
        const scopeReadMs = performance.now() - tScopeStart;
        if (!scopeInfo) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "Tài khoản không còn quyền truy cập Workspace",
          });
        }
        if (scopeInfo.scopes.length === 0) {
          params.onTiming?.({
            rateLimitMs: Number(rateLimitMs.toFixed(2)),
            scopeReadMs: Number(scopeReadMs.toFixed(2)),
            meiliMs: 0,
            pgPostCheckMs: 0,
            formatMs: 0,
            totalServiceMs: Number((performance.now() - tServiceStart).toFixed(2)),
            rounds: 0,
            rawHitsCount: 0,
            batchMode,
            meiliMode,
          });
          return { items: [], nextCursor: null, hasMore: false };
        }

        const filterExpr = SearchService.buildServerEnforcedFilter({
          workspaceId: params.workspaceId,
          aclTokens: scopeInfo.scopes,
          typeFilter,
        });

        // Lớp bảo vệ bổ sung: ký Tenant Token HS256 khoá cứng workspace_id ở tầng Meilisearch (ADR-0010 §2.3)
        const bearerTokenOverride = meiliRuntime.searchKeyUid
          ? createMeiliWorkspaceTenantToken({
              searchKey: meiliRuntime.searchKey,
              searchKeyUid: meiliRuntime.searchKeyUid,
              workspaceId: params.workspaceId,
              indexUid: meiliRuntime.indexUid,
              ttlSeconds: 60,
            })
          : undefined;

        let rawOffset = startRawOffset;
        const collected: Array<{ item: SearchResultItem; nextRawOffsetAfterItem: number }> = [];
        let meiliExhausted = false;
        let meiliMs = 0;
        let pgPostCheckMs = 0;
        let formatMs = 0;
        let roundsExecuted = 0;
        let rawHitsCount = 0;

        const qForMeili = cleanQuery.replace(/đ/g, "d").replace(/Đ/g, "D");

        for (let round = 0; round < MAX_SEARCH_FETCH_ROUNDS; round++) {
          roundsExecuted += 1;
          // Lô thích ứng: vòng 0 chỉ lấy vừa đủ (limit + buffer nhỏ, ví dụ 25 cho limit=20 thay vì 60)
          // để giảm chi phí highlight/crop ở Meilisearch và hậu kiểm PG; các vòng sau (nếu bị lọc mạnh) tăng lô lên 2×limit.
          const batchSize =
            batchMode === "legacy_3x"
              ? Math.min(60, Math.max(limit * 3, 20))
              : round === 0
                ? Math.min(60, limit + Math.min(8, Math.max(4, Math.ceil(limit * 0.25))))
                : Math.min(60, Math.max(limit * 2, 24));

          const tMeiliStart = performance.now();
          const rawRes = await activeMeiliClient.search(
            {
              q: qForMeili,
              filter: filterExpr,
              offset: rawOffset,
              limit: batchSize,
              ...(meiliMode === "legacy_fetch_crop"
                ? {
                    attributesToHighlight: ["title", "content"],
                    highlightPreTag: this.openSentinel,
                    highlightPostTag: this.closeSentinel,
                    attributesToCrop: ["content"],
                    cropLength: 36,
                  }
                : {
                    attributesToRetrieve: ["id", "entity_id", "kind", "title", "content"],
                    attributesToHighlight: ["title", "content"],
                    highlightPreTag: this.openSentinel,
                    highlightPostTag: this.closeSentinel,
                  }),
            },
            {
              indexUid: meiliRuntime.indexUid,
              bearerTokenOverride,
            },
          );
          meiliMs += performance.now() - tMeiliStart;

          const hits = rawRes.hits;
          rawHitsCount += hits.length;
          if (hits.length === 0) {
            meiliExhausted = true;
            break;
          }

          const tPgStart = performance.now();
          const verifiedMap = await runPostCheck(hits);
          pgPostCheckMs += performance.now() - tPgStart;

          const tFmtStart = performance.now();
          for (let i = 0; i < hits.length; i++) {
            const hit = hits[i]!;
            const verified = verifiedMap.get(String(hit.id));
            if (!verified) continue;
            collected.push({
              item: this.formatVerifiedHit(hit, verified, cleanQuery),
              nextRawOffsetAfterItem: rawOffset + i + 1,
            });
            if (batchMode !== "legacy_3x" && collected.length > limit) {
              break;
            }
          }
          formatMs += performance.now() - tFmtStart;

          rawOffset += hits.length;
          if (hits.length < batchSize) {
            meiliExhausted = true;
            break;
          }
          // Thu thập tối đa `limit + 1` mục đã hậu kiểm để biết chắc còn kết quả hợp lệ phía sau hay không
          if (collected.length > limit) {
            break;
          }
        }

        const pageItems = collected.slice(0, limit).map((c) => c.item);
        const hasMoreVerifiedInMemory = collected.length > limit;
        const hasMoreFromMeili = !meiliExhausted && collected.length >= limit;
        const hasMore = hasMoreVerifiedInMemory || hasMoreFromMeili;

        const nextOffset =
          pageItems.length > 0
            ? collected[pageItems.length - 1]!.nextRawOffsetAfterItem
            : rawOffset;

        // Bổ sung kết quả trang Wiki ARCHIVED (nếu người dùng chủ động bật cờ `includeArchived=true`)
        if (
          params.includeArchived &&
          startRawOffset === 0 &&
          pageItems.length < limit &&
          (typeFilter === "ALL" || typeFilter === "WIKI_PAGE")
        ) {
          const seenIds = new Set(pageItems.map((it) => it.id));
          const archivedItems = await runArchivedLookup(scopeInfo.role, limit - pageItems.length);
          for (const arch of archivedItems) {
            if (!seenIds.has(arch.id) && pageItems.length < limit) {
              pageItems.push(arch);
              seenIds.add(arch.id);
            }
          }
        }

        params.onTiming?.({
          rateLimitMs: Number(rateLimitMs.toFixed(2)),
          scopeReadMs: Number(scopeReadMs.toFixed(2)),
          meiliMs: Number(meiliMs.toFixed(2)),
          pgPostCheckMs: Number(pgPostCheckMs.toFixed(2)),
          formatMs: Number(formatMs.toFixed(2)),
          totalServiceMs: Number((performance.now() - tServiceStart).toFixed(2)),
          rounds: roundsExecuted,
          rawHitsCount,
          batchMode,
          meiliMode,
        });

        return {
          items: pageItems,
          nextCursor: hasMore ? encodeSearchCursor(nextOffset) : null,
          hasMore,
        };
      };

      if (sqlMode === "legacy_multi_query") {
        return await executeSearchPipeline(
          () => this.readEffectiveScopesLegacyMultiQuery(params.workspaceId, params.userId),
          (hits) =>
            this.dbService.withTenant(params.workspaceId, ({ client }) =>
              this.postCheckHitsTx(client, params.workspaceId, params.userId, hits),
            ),
          (wsRole, needed) =>
            this.dbService.withTenant(params.workspaceId, ({ client }) =>
              this.searchArchivedWikiPagesTx(
                client,
                params.workspaceId,
                params.userId,
                wsRole,
                cleanQuery,
                needed,
              ),
            ),
        );
      }

      // Chế độ tối ưu mặc định (Điều kiện #2):
      // Dùng chung 1 PoolClient cho (1) câu SQL đơn đọc phạm vi quyền và (2) giao dịch READ COMMITTED mới để hậu kiểm fail-closed.
      return await this.dbService.withDedicatedClient(({ runTenantTx }) =>
        executeSearchPipeline(
          () =>
            runTenantTx(params.workspaceId, (client) =>
              this.readEffectiveScopesSingleSqlTx(client, params.workspaceId, params.userId),
            ),
          (hits) =>
            runTenantTx(params.workspaceId, (client) =>
              this.postCheckHitsTx(client, params.workspaceId, params.userId, hits),
            ),
          (wsRole, needed) =>
            runTenantTx(params.workspaceId, (client) =>
              this.searchArchivedWikiPagesTx(
                client,
                params.workspaceId,
                params.userId,
                wsRole,
                cleanQuery,
                needed,
              ),
            ),
        ),
      );
    } catch (err) {
      if (err instanceof HttpException) {
        throw err;
      }
      throw new ServiceUnavailableException({
        code: "SERVICE_UNAVAILABLE",
        message: "Dịch vụ tìm kiếm hoặc hậu kiểm phân quyền tạm thời không khả dụng",
      });
    }
  }
}
