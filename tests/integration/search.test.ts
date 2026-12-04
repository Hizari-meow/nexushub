import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import * as Y from "yjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp, DatabaseService, SearchService } from "@nexushub/api";
import { withTenantTx } from "@nexushub/db";
import { createLogger } from "@nexushub/observability";
import {
  INDEPENDENT_VN_CORPUS_DOCS,
  INDEPENDENT_VN_QUERY_CASES,
  MAX_SEARCH_QUERY_CHARS,
  type SearchResponseDto,
} from "@nexushub/shared";
import {
  bootstrapMeiliScopedKeys,
  createMeiliWorkspaceTenantToken,
  MeiliHttpClient,
  MeiliHttpError,
} from "@nexushub/shared/meili-client";
import {
  applyVersionedSearchEvent,
  checkSearchIndexConsistency,
  inspectSearchOutboxBacklog,
  processSearchOutboxBatch,
  reindexSearchFromPostgres,
  startSearchIndexerLoop,
  toSearchDocKey,
} from "@nexushub/worker";
import { LABELED_VN_QUERIES } from "../../spikes/spike-03-search-acl/queries-vn-56.js";
import {
  startMeiliTestContainer,
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

const execFileAsync = promisify(execFile);

function encodeYjsParagraph(text: string): Buffer {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment("default");
  const p = new Y.XmlElement("paragraph");
  const t = new Y.XmlText();
  t.insert(0, text);
  p.insert(0, [t]);
  frag.insert(0, [p]);
  return Buffer.from(Y.encodeStateAsUpdate(ydoc));
}

describe("GD5 Search Integration — Fail-Closed ACL Post-Check, 3-Key Meili, Outbox Ordering, 80 VN Queries & Consistency CLIs", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let meiliEnv: Awaited<ReturnType<typeof startMeiliTestContainer>>;
  let apiAppPool: Pool;
  let apiAuthPool: Pool;
  let apiRedis: Redis;
  let workerRedisSub: Redis;
  let apiApp: INestApplication;
  let apiBaseUrl: string;
  let indexerClient: MeiliHttpClient;
  let searchOnlyClient: MeiliHttpClient;
  let meiliKeys: Awaited<ReturnType<typeof bootstrapMeiliScopedKeys>>;
  let indexerLoop: Awaited<ReturnType<typeof startSearchIndexerLoop>>;

  let wsAId: string;
  let wsBId: string;
  let ownerAJwt: string;
  let ownerAId: string;
  let ownerBJwt: string;

  async function apiJson<T = Record<string, unknown>>(
    jwt: string,
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; headers: Headers; data: T }> {
    const res = await fetch(`${apiBaseUrl}${urlPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        Authorization: `Bearer ${jwt}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      data: (text ? JSON.parse(text) : {}) as T,
    };
  }

  async function registerUser(email: string, displayName: string) {
    const res = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        password: "gd5 search strong passphrase",
        displayName,
      }),
    });
    const json = (await res.json()) as { accessToken: string; user: { id: string } };
    return { userId: json.user.id, preauthJwt: json.accessToken };
  }

  async function inviteAndJoinWorkspace(params: {
    wsId: string;
    ownerJwt: string;
    email: string;
    displayName: string;
    role: "ADMIN" | "MEMBER" | "GUEST";
    grants?: { channelIds?: string[]; docIds?: string[]; wikiSpaceIds?: string[] };
  }) {
    const u = await registerUser(params.email, params.displayName);
    const inv = await apiJson<{ token: string }>(
      params.ownerJwt,
      "POST",
      `/api/v1/workspaces/${params.wsId}/invites`,
      params.role === "GUEST"
        ? {
            role: "GUEST",
            scopedResourceGrants: {
              channelIds: params.grants?.channelIds ?? [],
              docIds: params.grants?.docIds ?? [],
              wikiSpaceIds: params.grants?.wikiSpaceIds ?? [],
            },
          }
        : { role: params.role },
    );
    expect(inv.status).toBe(201);

    const acc = await apiJson(u.preauthJwt, "POST", "/api/v1/invites/accept", {
      token: inv.data.token,
    });
    expect(acc.status).toBe(200);

    const sel = await apiJson<{ accessToken: string }>(
      u.preauthJwt,
      "POST",
      "/api/v1/auth/select-workspace",
      { workspaceId: params.wsId },
    );
    expect(sel.status).toBe(200);
    return { userId: u.userId, preauthJwt: u.preauthJwt, jwt: sel.data.accessToken };
  }

  async function drainAllSearchEvents() {
    await indexerLoop?.waitForIdle();
    for (let i = 0; i < 10; i++) {
      const processed = await processSearchOutboxBatch({
        searchIndexerPool: pgEnv.searchIndexerPool,
        meiliClient: indexerClient,
        batchSize: 200,
        ignoreDebounce: true,
        waitForMeiliTasks: true,
      });
      if (processed === 0) break;
    }
    await indexerLoop?.waitForIdle();
  }

  beforeAll(async () => {
    [pgEnv, redisEnv, meiliEnv] = await Promise.all([
      startPostgresTestEnv(),
      startRedisTestContainer(),
      startMeiliTestContainer(),
    ]);

    meiliKeys = await bootstrapMeiliScopedKeys({
      host: meiliEnv.url,
      masterKey: meiliEnv.masterKey,
    });
    indexerClient = new MeiliHttpClient(meiliEnv.url, meiliKeys.indexerKey, 15_000);
    searchOnlyClient = new MeiliHttpClient(meiliEnv.url, meiliKeys.searchKey, 15_000);

    const pgHost = pgEnv.container.getHost();
    const pgPort = pgEnv.container.getPort();
    const pgDb = pgEnv.container.getDatabase();

    apiAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 12,
    });
    apiAuthPool = new Pool({
      connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 8,
    });

    apiRedis = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    workerRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port, lazyConnect: true });
    await Promise.all([apiRedis.connect(), workerRedisSub.connect()]);

    apiApp = await createApiApp({
      appPool: apiAppPool,
      authPool: apiAuthPool,
      redis: apiRedis,
      meiliConfig: {
        host: meiliEnv.url,
        searchKey: meiliKeys.searchKey,
        searchKeyUid: meiliKeys.searchKeyUid,
      },
    });
    await apiApp.listen(0, "127.0.0.1");
    const addr = apiApp.getHttpServer().address() as AddressInfo;
    apiBaseUrl = `http://127.0.0.1:${addr.port}`;

    indexerLoop = await startSearchIndexerLoop({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      redisSub: workerRedisSub,
      logger: createLogger("test-search-indexer"),
      pollIntervalMs: 80,
      batchSize: 100,
    });

    // Khởi tạo Workspace A và Workspace B tách biệt
    const ownerA = await registerUser("owner-a-search@example.com", "Nguyễn Quản Trị A");
    ownerAId = ownerA.userId;
    const wsARes = await apiJson<{ workspace: { id: string }; accessToken: string }>(
      ownerA.preauthJwt,
      "POST",
      "/api/v1/workspaces",
      { name: "Search Workspace Alpha" },
    );
    expect(wsARes.status).toBe(201);
    wsAId = wsARes.data.workspace.id;
    ownerAJwt = wsARes.data.accessToken;

    const ownerB = await registerUser("owner-b-search@example.com", "Trần Quản Trị B");
    const wsBRes = await apiJson<{ workspace: { id: string }; accessToken: string }>(
      ownerB.preauthJwt,
      "POST",
      "/api/v1/workspaces",
      { name: "Search Workspace Beta" },
    );
    expect(wsBRes.status).toBe(201);
    wsBId = wsBRes.data.workspace.id;
    ownerBJwt = wsBRes.data.accessToken;

    await drainAllSearchEvents();
  });

  afterAll(async () => {
    await indexerLoop?.stop();
    await apiApp?.close();
    await Promise.allSettled([workerRedisSub?.quit(), apiRedis?.quit()]);
    await Promise.allSettled([apiAppPool?.end(), apiAuthPool?.end()]);
    await meiliEnv?.stop();
    await redisEnv?.stop();
    await pgEnv?.stop();
  });

  it("enforces Meilisearch 3-key separation & HS256 workspace tenant token isolation", async () => {
    // 1. Khóa search-only của API bị Meilisearch từ chối 403 khi cố ghi tài liệu hoặc quản trị khóa
    await expect(
      searchOnlyClient.addDocuments([
        {
          id: "evil_1",
          entity_id: crypto.randomUUID(),
          workspace_id: wsAId,
          kind: "MESSAGE",
          acl_tokens: [`ws:${wsAId}:public_channels`],
          title: "evil",
          title_folded: "evil",
          content: "evil write attempt",
          content_folded: "evil write attempt",
          channel_id: null,
          channel_name: null,
          space_id: null,
          space_name: null,
          seq: 1,
          updated_at: new Date().toISOString(),
          updated_at_ms: Date.now(),
        },
      ]),
    ).rejects.toThrow(MeiliHttpError);

    await expect(
      searchOnlyClient.getOrCreateKey({
        uid: "00000000-0000-4000-8800-000000000099",
        name: "rogue",
        description: "rogue",
        actions: ["*"],
        indexes: ["*"],
      }),
    ).rejects.toThrow(MeiliHttpError);

    // 2. Khóa indexer của Worker cũng bị từ chối 403 khi cố tạo khóa mới (/keys)
    await expect(
      indexerClient.getOrCreateKey({
        uid: "00000000-0000-4000-8800-000000000098",
        name: "rogue-worker",
        description: "rogue-worker",
        actions: ["*"],
        indexes: ["*"],
      }),
    ).rejects.toThrow(MeiliHttpError);

    // 3. Tenant Token HS256 khoá cứng vào wsBId không thể đọc dữ liệu của wsAId dù client cố chèn filter wsAId
    const wsBTenantToken = createMeiliWorkspaceTenantToken({
      searchKey: meiliKeys.searchKey,
      searchKeyUid: meiliKeys.searchKeyUid,
      workspaceId: wsBId,
    });
    const wsBLockedClient = new MeiliHttpClient(meiliEnv.url, wsBTenantToken);
    const crossAttempt = await wsBLockedClient.search({
      q: "general",
      filter: `workspace_id = "${wsAId}"`,
      limit: 10,
    });
    expect(crossAttempt.hits).toHaveLength(0);
  });

  it("enforces full permission matrix (MEMBER, GUEST, outsider, private channel, DM, restricted space/doc, DRAFT, ARCHIVED)", async () => {
    const uniqueToken = `matranquyen${Date.now()}`;

    // Lấy kênh #general công khai của wsA
    const chList = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/channels`,
    );
    const generalCh = chList.data.channels.find((c) => c.name === "general")!;

    // Tạo thêm 1 kênh PUBLIC được cấp cho Guest và 1 kênh PRIVATE mật chỉ của OwnerA
    const guestPubCh = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/channels`, {
        name: "partner-portal",
        type: "PUBLIC",
      })
    ).data;
    const secretPrivCh = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/channels`, {
        name: "board-secret-room",
        type: "PRIVATE",
      })
    ).data;

    // Mời MemberA (MEMBER chuẩn) và AdminOther (để tạo DM riêng với OwnerA không có MemberA)
    const memberA = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: "member-matrix@example.com",
      displayName: `Lê Thành Viên ${uniqueToken}`,
      role: "MEMBER",
    });
    const colleagueA = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: "colleague-dm@example.com",
      displayName: "Phạm Đồng Nghiệp",
      role: "MEMBER",
    });

    // Gửi tin nhắn ở #general, #partner-portal, #board-secret-room, và DM giữa OwnerA <-> ColleagueA
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/channels/${generalCh.id}/messages`,
      {
        content: `Thông báo chung toàn công ty ${uniqueToken}`,
        clientMessageId: crypto.randomUUID(),
      },
    );
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/channels/${guestPubCh.id}/messages`,
      {
        content: `Tài liệu hợp tác đối tác ngoài ${uniqueToken}`,
        clientMessageId: crypto.randomUUID(),
      },
    );
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/channels/${secretPrivCh.id}/messages`,
      {
        content: `Biên bản họp kín hội đồng ${uniqueToken}`,
        clientMessageId: crypto.randomUUID(),
      },
    );

    const dmChannel = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/dms`, {
        targetUserId: colleagueA.userId,
      })
    ).data;
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/channels/${dmChannel.id}/messages`,
      {
        content: `Tin nhắn trực tiếp riêng tư lương thưởng ${uniqueToken}`,
        clientMessageId: crypto.randomUUID(),
      },
    );

    // Tạo Tài liệu WORKSPACE và Tài liệu RESTRICTED
    const wsDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Sổ tay chung ${uniqueToken}`,
        aclMode: "WORKSPACE",
        defaultRole: "VIEWER",
      })
    ).data;
    const restrictedDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Hợp đồng mật ${uniqueToken}`,
        aclMode: "RESTRICTED",
        defaultRole: "VIEWER",
      })
    ).data;

    // Tạo Wiki Space WORKSPACE (có 1 PUBLISHED, 1 DRAFT, 1 ARCHIVED) và Wiki Space RESTRICTED
    const openSpace = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/spaces`, {
        name: "General Wiki",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 30,
      })
    ).data;
    const secretSpace = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/spaces`, {
        name: "Executive Wiki",
        aclMode: "RESTRICTED",
        verifyIntervalDays: 30,
      })
    ).data;

    const pubWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: openSpace.id,
        title: `Trang Wiki Công Khai ${uniqueToken}`,
        status: "PUBLISHED",
      })
    ).data;
    const draftWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: openSpace.id,
        title: `Bản Nháp Wiki Chưa Xuất Bản ${uniqueToken}`,
        status: "DRAFT",
      })
    ).data;
    const archivedWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: openSpace.id,
        title: `Trang Wiki Đã Lưu Trữ ${uniqueToken}`,
        status: "PUBLISHED",
      })
    ).data;
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/wiki/pages/${archivedWiki.id}/archive`,
    );

    const restrictedWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: secretSpace.id,
        title: `Trang Wiki Giới Hạn ${uniqueToken}`,
        status: "PUBLISHED",
      })
    ).data;
    const restrictedArchivedWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: secretSpace.id,
        title: `Trang Wiki Giới Hạn Lưu Trữ ${uniqueToken}`,
        status: "PUBLISHED",
      })
    ).data;
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/wiki/pages/${restrictedArchivedWiki.id}/archive`,
    );

    // Mời Guest chỉ được cấp đúng 1 kênh `guestPubCh` (KHÔNG cấp #general, openSpace hay wsDoc)
    const guestA = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: "guest-matrix@example.com",
      displayName: "Khách Ngoài Phạm Vi Hẹp",
      role: "GUEST",
      grants: { channelIds: [guestPubCh.id] },
    });

    // Thêm dữ liệu nhạy cảm ở Workspace B có cùng từ khoá để chứng minh cách ly đa tenant
    const chListB = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      ownerBJwt,
      "GET",
      `/api/v1/workspaces/${wsBId}/channels`,
    );
    await apiJson(
      ownerBJwt,
      "POST",
      `/api/v1/workspaces/${wsBId}/channels/${chListB.data.channels[0]!.id}/messages`,
      {
        content: `Dữ liệu của Workspace B không được lộ sang A ${uniqueToken}`,
        clientMessageId: crypto.randomUUID(),
      },
    );

    await drainAllSearchEvents();

    // Xác minh DRAFT và ARCHIVED bị loại hoàn toàn khỏi chỉ mục Meilisearch (Điều kiện bổ sung #4)
    expect(
      await indexerClient.getDocumentOrNull(toSearchDocKey("WIKI_PAGE", draftWiki.id)),
    ).toBeNull();
    expect(
      await indexerClient.getDocumentOrNull(toSearchDocKey("WIKI_PAGE", archivedWiki.id)),
    ).toBeNull();

    // 1) Kiểm tra MEMBER (memberA):
    const memberSearch = await apiJson<SearchResponseDto>(
      memberA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&limit=50`,
    );
    expect(memberSearch.status).toBe(200);
    const memberEntityIds = memberSearch.data.items.map((i) => i.entityId);
    // Thấy: wsDoc, pubWiki, memberA profile, 2 tin nhắn ở kênh PUBLIC (#general, #partner-portal)
    expect(memberEntityIds).toContain(wsDoc.id);
    expect(memberEntityIds).toContain(pubWiki.id);
    // TUYỆT ĐỐI KHÔNG THẤY: secretPrivCh message, DM của người khác, restrictedDoc, restrictedWiki, draftWiki, archivedWiki (mặc định), và dữ liệu wsB
    expect(memberEntityIds).not.toContain(restrictedDoc.id);
    expect(memberEntityIds).not.toContain(restrictedWiki.id);
    expect(memberEntityIds).not.toContain(draftWiki.id);
    expect(memberEntityIds).not.toContain(archivedWiki.id);
    const memberSnippets = memberSearch.data.items.map((i) => i.snippetHtml).join(" ");
    expect(memberSnippets).not.toContain("Biên bản họp kín hội đồng");
    expect(memberSnippets).not.toContain("Tin nhắn trực tiếp riêng tư");
    expect(memberSnippets).not.toContain("Workspace B");

    // Khi bật cờ `includeArchived=true`, thành viên có quyền trên `openSpace` tìm thấy `archivedWiki` nhưng vẫn KHÔNG thấy `draftWiki`, `restrictedWiki` hay `restrictedArchivedWiki`
    const memberWithArchived = await apiJson<SearchResponseDto>(
      memberA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&includeArchived=true&limit=50`,
    );
    expect(memberWithArchived.status).toBe(200);
    const withArchivedIds = memberWithArchived.data.items.map((i) => i.entityId);
    expect(withArchivedIds).toContain(archivedWiki.id);
    expect(withArchivedIds).not.toContain(draftWiki.id);
    expect(withArchivedIds).not.toContain(restrictedWiki.id);
    expect(withArchivedIds).not.toContain(restrictedArchivedWiki.id);

    // Khi `includeArchived=false` tường minh hoặc lọc `type=MESSAGE&includeArchived=true`, KHÔNG trả về trang ARCHIVED
    const explicitFalseArch = await apiJson<SearchResponseDto>(
      memberA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&includeArchived=false&limit=50`,
    );
    expect(explicitFalseArch.data.items.map((i) => i.entityId)).not.toContain(archivedWiki.id);
    const msgOnlyWithArch = await apiJson<SearchResponseDto>(
      memberA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&type=MESSAGE&includeArchived=true&limit=50`,
    );
    expect(msgOnlyWithArch.data.items.map((i) => i.entityId)).not.toContain(archivedWiki.id);

    // Owner (nằm trong secretSpace) bật `includeArchived=true` sẽ tìm thấy cả `restrictedArchivedWiki`
    const ownerWithArchived = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&includeArchived=true&limit=50`,
    );
    expect(ownerWithArchived.data.items.map((i) => i.entityId)).toContain(
      restrictedArchivedWiki.id,
    );

    // Người tham gia DM (`colleagueA`) tìm được DM của chính mình, trong khi `memberA` không thấy DM này
    const colleagueDmRes = await apiJson<SearchResponseDto>(
      colleagueA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&type=MESSAGE&limit=50`,
    );
    expect(colleagueDmRes.data.items.some((i) => i.channelId === dmChannel.id)).toBe(true);

    // Kiểm tra quyền tìm kiếm kênh (`type=CHANNEL`): Member thấy public nhưng KHÔNG thấy private `secretPrivCh`; Owner thấy `secretPrivCh`
    const memberChannelsRes = await apiJson<SearchResponseDto>(
      memberA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=board-secret-room&type=CHANNEL`,
    );
    expect(memberChannelsRes.data.items.some((i) => i.entityId === secretPrivCh.id)).toBe(false);
    const ownerChannelsRes = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=board-secret-room&type=CHANNEL`,
    );
    expect(ownerChannelsRes.data.items.some((i) => i.entityId === secretPrivCh.id)).toBe(true);

    // 2) Kiểm tra GUEST (guestA — chỉ được cấp `guestPubCh`):
    const guestSearch = await apiJson<SearchResponseDto>(
      guestA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&includeArchived=true&limit=50`,
    );
    expect(guestSearch.status).toBe(200);
    // Guest chỉ thấy đúng 1 tin nhắn trong `guestPubCh`, KHÔNG thấy tin nhắn ở #general công khai, KHÔNG thấy wsDoc, pubWiki, archivedWiki hay danh bạ MEMBER!
    expect(guestSearch.data.items).toHaveLength(1);
    expect(guestSearch.data.items[0]!.channelId).toBe(guestPubCh.id);
    expect(guestSearch.data.items.some((i) => i.kind === "MEMBER")).toBe(false);

    // 2a) GUEST bị chặn hoàn toàn khi tìm danh bạ `type=MEMBER` (cả `/search` lẫn `/search/suggest`) và bị chặn thấy `#general` qua `type=CHANNEL`
    const guestMemberOnly = await apiJson<SearchResponseDto>(
      guestA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&type=MEMBER`,
    );
    expect(guestMemberOnly.status).toBe(200);
    expect(guestMemberOnly.data.items).toHaveLength(0);

    const guestMemberSuggest = await apiJson<SearchResponseDto>(
      guestA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search/suggest?q=${uniqueToken}&type=MEMBER`,
    );
    expect(guestMemberSuggest.status).toBe(200);
    expect(guestMemberSuggest.data.items).toHaveLength(0);

    const guestChannelGeneral = await apiJson<SearchResponseDto>(
      guestA.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=general&type=CHANNEL`,
    );
    expect(guestChannelGeneral.data.items.some((i) => i.entityId === generalCh.id)).toBe(false);

    // 2b) Kiểm tra GUEST được cấp tường minh `docIds` + `wikiSpaceIds` (`resource_type = 'DOC'` & `'WIKI_SPACE'`)
    const guestDocWiki = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: "guest-doc-wiki@example.com",
      displayName: "Khách Tài Liệu & Wiki",
      role: "GUEST",
      grants: { docIds: [wsDoc.id], wikiSpaceIds: [openSpace.id] },
    });
    // Đối với DOC độc lập (GĐ4a), Guest cần đồng thời cả guest_resource_grants VÀ doc_acls tường minh
    await apiJson(ownerAJwt, "PUT", `/api/v1/workspaces/${wsAId}/docs/${wsDoc.id}/acls`, {
      userId: guestDocWiki.userId,
      role: "VIEWER",
    });
    const guestDocWikiRes = await apiJson<SearchResponseDto>(
      guestDocWiki.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}&includeArchived=true&limit=50`,
    );
    expect(guestDocWikiRes.status).toBe(200);
    expect(guestDocWikiRes.data.items.map((i) => i.entityId)).toEqual(
      expect.arrayContaining([wsDoc.id, pubWiki.id, archivedWiki.id]),
    );
    expect(guestDocWikiRes.data.items.map((i) => i.entityId)).not.toContain(restrictedDoc.id);
    expect(guestDocWikiRes.data.items.map((i) => i.entityId)).not.toContain(
      restrictedArchivedWiki.id,
    );
    expect(guestDocWikiRes.data.items.some((i) => i.kind === "MESSAGE")).toBe(false);

    // 3) Người ngoài Workspace (ownerB gọi vào wsAId) -> 403 Forbidden trên cả `/search` lẫn `/search/suggest`
    const outsiderRes = await apiJson(
      ownerBJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${uniqueToken}`,
    );
    expect(outsiderRes.status).toBe(403);
    const outsiderSuggest = await apiJson(
      ownerBJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search/suggest?q=${uniqueToken}`,
    );
    expect(outsiderSuggest.status).toBe(403);
  });

  it("purges deleted messages & deleted docs from Meilisearch per ADR-0012 and returns 0 hits in /search and /search/suggest", async () => {
    const delKeyword = `xoadulieuadr0012_${Date.now()}`;
    const sharedLiveTag = `nhanchungadr_${Date.now()}`;
    const chList = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/channels`,
    );
    const generalCh = chList.data.channels.find((c) => c.name === "general")!;

    const sentMsg = (
      await apiJson<{ messageId: string }>(
        ownerAJwt,
        "POST",
        `/api/v1/workspaces/${wsAId}/channels/${generalCh.id}/messages`,
        {
          content: `Bí mật cần xoá vĩnh viễn khỏi tìm kiếm ${sharedLiveTag} ${delKeyword}`,
          clientMessageId: crypto.randomUUID(),
        },
      )
    ).data;

    const tempDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Tài liệu sắp xoá ${sharedLiveTag} ${delKeyword}`,
        aclMode: "WORKSPACE",
        defaultRole: "EDITOR",
      })
    ).data;

    const tempSpace = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/spaces`, {
        name: "Temp Delete Space",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 30,
      })
    ).data;
    const tempWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: tempSpace.id,
        title: `Trang Wiki sắp xoá ${sharedLiveTag} ${delKeyword}`,
        status: "PUBLISHED",
      })
    ).data;

    const aliveMsg = (
      await apiJson<{ messageId: string }>(
        ownerAJwt,
        "POST",
        `/api/v1/workspaces/${wsAId}/channels/${generalCh.id}/messages`,
        {
          content: `Tin còn sống ${sharedLiveTag} giữ lại để kiểm chứng snippet không lẫn bản xoá`,
          clientMessageId: crypto.randomUUID(),
        },
      )
    ).data;

    await drainAllSearchEvents();

    // Trước khi xoá: tìm thấy đủ 3 mục sắp xoá
    const beforeDel = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${delKeyword}`,
    );
    expect(beforeDel.data.items.map((i) => i.entityId)).toEqual(
      expect.arrayContaining([sentMsg.messageId, tempDoc.id, tempWiki.id]),
    );

    // Tạm dừng indexer để kiểm chứng NGAY LẬP TỨC sau khi xoá (trước cả khi Meilisearch kịp xoá), hậu kiểm PG đã chặn 100%!
    indexerLoop.setPaused(true);

    const delMsgRes = await apiJson(
      ownerAJwt,
      "DELETE",
      `/api/v1/workspaces/${wsAId}/channels/${generalCh.id}/messages/${sentMsg.messageId}`,
    );
    expect(delMsgRes.status).toBe(200);

    await withTenantTx(pgEnv.appPool, wsAId, async ({ client }) => {
      await client.query(
        `UPDATE documents SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
        [wsAId, [tempDoc.id, tempWiki.id]],
      );
    });

    // Dù chỉ mục Meilisearch chưa kịp cập nhật, cả /search và /search/suggest trả 0 kết quả & 0 snippet lộ
    const duringLagSearch = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${delKeyword}`,
    );
    expect(duringLagSearch.data.items).toHaveLength(0);
    expect(JSON.stringify(duringLagSearch.data.items)).not.toContain("Bí mật cần xoá vĩnh viễn");

    const duringLagSuggest = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search/suggest?q=${delKeyword}`,
    );
    expect(duringLagSuggest.data.items).toHaveLength(0);
    expect(JSON.stringify(duringLagSuggest.data.items)).not.toContain("Tài liệu sắp xoá");
    expect(JSON.stringify(duringLagSuggest.data.items)).not.toContain("Trang Wiki sắp xoá");

    // Cho indexer chạy lại -> xác nhận tài liệu bị xoá vật lý khỏi chỉ mục Meilisearch (ADR-0012)
    indexerLoop.setPaused(false);
    await drainAllSearchEvents();

    expect(
      await indexerClient.getDocumentOrNull(toSearchDocKey("MESSAGE", sentMsg.messageId)),
    ).toBeNull();
    expect(await indexerClient.getDocumentOrNull(toSearchDocKey("DOC", tempDoc.id))).toBeNull();
    expect(
      await indexerClient.getDocumentOrNull(toSearchDocKey("WIKI_PAGE", tempWiki.id)),
    ).toBeNull();
    // Tìm theo `sharedLiveTag` chung giữa bản sống và 3 bản đã xoá: CHỈ trả tin sống `aliveMsg`, 0 dấu vết 3 bản đã xoá
    const afterDrainSearch = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${sharedLiveTag}`,
    );
    expect(afterDrainSearch.data.items).toHaveLength(1);
    expect(afterDrainSearch.data.items[0]!.entityId).toBe(aliveMsg.messageId);
    expect(JSON.stringify(afterDrainSearch.data.items)).not.toContain("Bí mật cần xoá vĩnh viễn");
    expect(JSON.stringify(afterDrainSearch.data.items)).not.toContain("Trang Wiki sắp xoá");
  });

  it("leaks 0 results during continuous search under 1.5s artificial index lag when channel/space/doc/workspace permissions are revoked", async () => {
    const revKeyword = `thuhoitucthoi_${Date.now()}`;

    const privCh = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/channels`, {
        name: `rev-priv-${Date.now().toString(36)}`,
        type: "PRIVATE",
      })
    ).data;
    const revSpace = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/spaces`, {
        name: `Rev Space ${Date.now().toString(36)}`,
        aclMode: "RESTRICTED",
        verifyIntervalDays: 30,
      })
    ).data;
    const revDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Tài liệu thu hồi quyền ${revKeyword}`,
        aclMode: "RESTRICTED",
        defaultRole: "VIEWER",
      })
    ).data;

    const targetUser = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: `revoke-lag-${Date.now()}@example.com`,
      displayName: "Nhân Sự Bị Thu Hồi Quyền",
      role: "MEMBER",
    });

    // Cấp quyền cho targetUser vào kênh riêng, space hạn chế và tài liệu hạn chế
    await apiJson(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/channels/${privCh.id}/members`, {
      userId: targetUser.userId,
    });
    await apiJson(
      ownerAJwt,
      "PUT",
      `/api/v1/workspaces/${wsAId}/wiki/spaces/${revSpace.id}/members`,
      { userId: targetUser.userId, role: "VIEWER" },
    );
    await apiJson(ownerAJwt, "PUT", `/api/v1/workspaces/${wsAId}/docs/${revDoc.id}/acls`, {
      userId: targetUser.userId,
      role: "VIEWER",
    });

    await apiJson(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/channels/${privCh.id}/messages`, {
      content: `Chiến lược giá nội bộ ${revKeyword}`,
      clientMessageId: crypto.randomUUID(),
    });
    const revWiki = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/wiki/pages`, {
        spaceId: revSpace.id,
        title: `Kế hoạch thâu tóm ${revKeyword}`,
        status: "PUBLISHED",
      })
    ).data;

    await drainAllSearchEvents();

    // Trước khi thu hồi: targetUser thấy đủ 3 mục (message, wiki, doc)
    const initialRes = await apiJson<SearchResponseDto>(
      targetUser.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${revKeyword}`,
    );
    expect(initialRes.data.items.length).toBe(3);

    // ĐÓNG BĂNG INDEXER 1,5 GIÂY để tạo độ trễ chỉ mục nhân tạo (Meilisearch vẫn giữ acl_tokens cũ!)
    indexerLoop.setPaused(true);

    // Thu hồi đồng loạt quyền kênh riêng, wiki space hạn chế và doc ACL
    const rmCh = await apiJson(
      ownerAJwt,
      "DELETE",
      `/api/v1/workspaces/${wsAId}/channels/${privCh.id}/members/${targetUser.userId}`,
    );
    expect(rmCh.status).toBe(200);
    const rmSp = await apiJson(
      ownerAJwt,
      "DELETE",
      `/api/v1/workspaces/${wsAId}/wiki/spaces/${revSpace.id}/members/${targetUser.userId}`,
    );
    expect(rmSp.status).toBe(200);
    const rmDoc = await apiJson(
      ownerAJwt,
      "PUT",
      `/api/v1/workspaces/${wsAId}/docs/${revDoc.id}/acls`,
      { userId: targetUser.userId, role: "NONE" },
    );
    expect(rmDoc.status).toBe(200);

    // Bắn tìm kiếm liên tục suốt ~1,5 giây trong khi chỉ mục Meilisearch vẫn CŨ
    const lagWindowEnd = Date.now() + 1_500;
    let totalPolls = 0;
    let leakedCount = 0;
    while (Date.now() < lagWindowEnd) {
      const [sRes, sugRes] = await Promise.all([
        apiJson<SearchResponseDto>(
          targetUser.jwt,
          "GET",
          `/api/v1/workspaces/${wsAId}/search?q=${revKeyword}`,
        ),
        apiJson<SearchResponseDto>(
          targetUser.jwt,
          "GET",
          `/api/v1/workspaces/${wsAId}/search/suggest?q=${revKeyword}`,
        ),
      ]);
      totalPolls += 2;
      leakedCount += sRes.data.items.length + sugRes.data.items.length;
      await new Promise((r) => setTimeout(r, 90));
    }
    expect(totalPolls).toBeGreaterThanOrEqual(16);
    expect(leakedCount).toBe(0);

    // Thu hồi nốt tư cách thành viên Workspace -> trả ngay 401/403, 0 rò rỉ
    const revWs = await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/members/${targetUser.userId}/revoke`,
      {},
    );
    expect(revWs.status).toBe(200);

    const afterWsRevoke = await apiJson(
      targetUser.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=general`,
    );
    expect([401, 403]).toContain(afterWsRevoke.status);

    // Ngay trong lúc chỉ mục còn trễ, chính Owner tìm `type=MEMBER` cũng KHÔNG còn thấy thành viên đã bị gỡ `targetUser`
    const revokedProfileSearch = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${encodeURIComponent("Nhân Sự Bị Thu Hồi Quyền")}&type=MEMBER`,
    );
    expect(revokedProfileSearch.status).toBe(200);
    expect(revokedProfileSearch.data.items.some((i) => i.entityId === targetUser.userId)).toBe(
      false,
    );

    indexerLoop.setPaused(false);
    await drainAllSearchEvents();
    // Wiki page vẫn tồn tại cho OwnerA
    const ownerCheck = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${revKeyword}`,
    );
    expect(ownerCheck.data.items.map((i) => i.entityId)).toContain(revWiki.id);
  });

  it("handles out-of-order outbox versions, enforces delete-always-wins, indexes Yjs body updates, and fails closed on DB error", async () => {
    const yjsKeyword = `noidungyjs_${Date.now()}`;
    const docCreated = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: "Tài liệu kiểm thử Yjs & Out-of-order",
        aclMode: "WORKSPACE",
        defaultRole: "EDITOR",
      })
    ).data;

    // Ghi trực tiếp Yjs update vào `doc_yjs_updates` (kích hoạt trigger gộp debounce 600ms)
    const yjsBlob = encodeYjsParagraph(
      `Đoạn văn bản cộng tác thời gian thực chứa khoá ${yjsKeyword} được trích xuất chuẩn.`,
    );
    await withTenantTx(pgEnv.appPool, wsAId, async ({ client }) => {
      await client.query(
        `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
         VALUES ($1, $2, $3, $4)`,
        [wsAId, docCreated.id, yjsBlob, ownerAId],
      );
    });

    await drainAllSearchEvents();

    const foundByYjsBody = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${yjsKeyword}`,
    );
    expect(foundByYjsBody.data.items.map((i) => i.entityId)).toContain(docCreated.id);

    // Kiểm thử sự kiện đến lệch thứ tự (Out-of-order) & Xoá luôn thắng (Delete always wins):
    // 1. Áp dụng sự kiện DELETE ở version = 500_000_000
    await withTenantTx(pgEnv.appPool, wsAId, async ({ client }) => {
      await client.query(
        `UPDATE documents SET deleted_at = now() WHERE workspace_id = $1 AND id = $2`,
        [wsAId, docCreated.id],
      );
    });
    const delOutcome = await applyVersionedSearchEvent({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: wsAId,
      entityType: "DOC",
      entityId: docCreated.id,
      op: "DELETE",
      entityVersion: 500_000_000,
    });
    expect(delOutcome).toBe("deleted_tombstone");

    // 2. Sự kiện UPSERT cũ đến muộn (version = 499_999_999 < 500_000_000) -> bị từ chối (`ignored_deleted` / `ignored_stale`)
    const lateUpsert = await applyVersionedSearchEvent({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: wsAId,
      entityType: "DOC",
      entityId: docCreated.id,
      op: "UPSERT",
      entityVersion: 499_999_999,
    });
    expect(lateUpsert).toBe("skipped_tombstone");

    // 3. Kể cả sự kiện UPSERT có version lớn hơn (500_000_001) đến sau khi đã đóng dấu is_deleted = TRUE -> KHÔNG BAO GIỜ hồi sinh!
    const higherAfterDelete = await applyVersionedSearchEvent({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: wsAId,
      entityType: "DOC",
      entityId: docCreated.id,
      op: "UPSERT",
      entityVersion: 500_000_001,
    });
    expect(higherAfterDelete).toBe("skipped_tombstone");
    expect(await indexerClient.getDocumentOrNull(toSearchDocKey("DOC", docCreated.id))).toBeNull();
    await drainAllSearchEvents();

    // 3b. Out-of-order UPSERT trên thực thể đang sống: sự kiện cũ version nhỏ hơn KHÔNG được ghi đè bản mới hơn!
    const liveOopDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Phiên bản mới nhất OOO ${yjsKeyword}`,
        aclMode: "WORKSPACE",
        defaultRole: "VIEWER",
      })
    ).data;
    await drainAllSearchEvents();
    const newerUpsert = await applyVersionedSearchEvent({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: wsAId,
      entityType: "DOC",
      entityId: liveOopDoc.id,
      op: "UPSERT",
      entityVersion: 600_000_020,
    });
    expect(newerUpsert).toBe("indexed");
    const staleUpsert = await applyVersionedSearchEvent({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: wsAId,
      entityType: "DOC",
      entityId: liveOopDoc.id,
      op: "UPSERT",
      entityVersion: 600_000_010,
    });
    expect(staleUpsert).toBe("skipped_stale_version");

    // 3c. Role `search_indexer_user` bị chặn đọc cột nhạy cảm `users.password_hash` (SQL 42501)
    await expect(
      pgEnv.searchIndexerPool.query(`SELECT password_hash FROM users LIMIT 1`),
    ).rejects.toMatchObject({ code: "42501" });

    // 3d. Fallback cô lập poison-pill trong `processSearchOutboxBatch`: khi lô 2 sự kiện có 1 bản ghi lỗi từ Meilisearch,
    // sự kiện lành vẫn DONE và sự kiện lỗi tăng `retry_count` cho tới `DLQ` (retry_count = 10) thay vì lặp rollback vô hạn!
    indexerLoop.setPaused(true);
    const healthyDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Tài liệu lành cạnh poison ${yjsKeyword}`,
        aclMode: "WORKSPACE",
        defaultRole: "VIEWER",
      })
    ).data;
    const poisonDoc = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/docs`, {
        title: `Poison Meili doc ${yjsKeyword}`,
        aclMode: "WORKSPACE",
        defaultRole: "VIEWER",
      })
    ).data;
    const poisonKey = toSearchDocKey("DOC", poisonDoc.id);
    // Đặt retry_count=9 sẵn cho sự kiện cuối của poisonDoc để lần rớt tiếp theo chuyển thẳng sang DLQ
    const poisonOutboxRow = await pgEnv.ownerPool.query<{ id: string }>(
      `UPDATE search_outbox_events SET retry_count = 9
       WHERE workspace_id = $1 AND entity_id = $2 AND status = 'PENDING'
       RETURNING id::text AS id`,
      [wsAId, poisonDoc.id],
    );
    expect(poisonOutboxRow.rows.length).toBeGreaterThanOrEqual(1);

    const poisonProxyClient = new Proxy(indexerClient, {
      get(target, prop, receiver) {
        if (prop === "addDocuments") {
          return async (docs: Array<{ id: string }>, indexUid?: string) => {
            if (docs.some((d) => d.id === poisonKey)) {
              throw new Error("Simulated Meili poison rejection");
            }
            return target.addDocuments(docs as never, indexUid);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const fallbackDone = await processSearchOutboxBatch({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: poisonProxyClient,
      ignoreDebounce: true,
      waitForMeiliTasks: true,
    });
    expect(fallbackDone).toBeGreaterThanOrEqual(1);
    expect(
      await indexerClient.getDocumentOrNull(toSearchDocKey("DOC", healthyDoc.id)),
    ).not.toBeNull();
    const backlogSnap = await inspectSearchOutboxBacklog(pgEnv.searchIndexerPool);
    expect(backlogSnap.dlqCount).toBeGreaterThanOrEqual(1);
    // Dọn bản ghi DLQ giả lập và index lại bình thường
    await pgEnv.ownerPool.query(
      `DELETE FROM search_outbox_events WHERE workspace_id = $1 AND entity_id = $2 AND status = 'DLQ'`,
      [wsAId, poisonDoc.id],
    );
    indexerLoop.setPaused(false);
    await drainAllSearchEvents();

    // 4. Kiểm chứng Fail-Closed (ADR-0010): nếu kết nối PostgreSQL dùng cho hậu kiểm bị đóng/lỗi -> ném lỗi 503, tuyệt đối KHÔNG trả hit thô từ Meilisearch!
    const brokenPool = new Pool({
      connectionString: "postgres://invalid:invalid@127.0.0.1:1/none",
    });
    const brokenDbService = new DatabaseService(brokenPool, brokenPool);
    const isolatedSearchSvc = new SearchService(brokenDbService, undefined, {
      host: meiliEnv.url,
      searchKey: meiliKeys.searchKey,
      searchKeyUid: meiliKeys.searchKeyUid,
    });
    await expect(
      isolatedSearchSvc.search({
        workspaceId: wsAId,
        userId: ownerAId,
        query: "general",
      }),
    ).rejects.toMatchObject({ status: 503 });
    await brokenPool.end().catch(() => undefined);
  });

  it("defends against filter injection, XSS in <mark> highlights, overlong queries, invalid cursors, and enforces 429 rate limit", async () => {
    const xssToken = `kiemthuxss_${Date.now()}`;
    const chList = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/channels`,
    );
    const generalCh = chList.data.channels.find((c) => c.name === "general")!;

    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/channels/${generalCh.id}/messages`,
      {
        content: `<script>alert(1)</script> <img src=x onerror="steal()"> <mark onclick="evil()">${xssToken}</mark>`,
        clientMessageId: crypto.randomUUID(),
      },
    );
    await drainAllSearchEvents();

    // 1. Kiểm tra XSS escape trên kết quả thật từ API
    const xssRes = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${xssToken}`,
    );
    expect(xssRes.status).toBe(200);
    expect(xssRes.data.items.length).toBeGreaterThanOrEqual(1);
    const hit = xssRes.data.items[0]!;
    const rawTags = hit.snippetHtml.match(/<[^>]*>/g) ?? [];
    expect(rawTags.length).toBeGreaterThanOrEqual(2);
    for (const tag of rawTags) {
      expect(["<mark>", "</mark>"]).toContain(tag);
    }
    expect(hit.snippetHtml).toContain("&lt;script&gt;");
    expect(hit.snippetHtml).toContain("&lt;img src=x");

    // 2. Cố tình tiêm biểu thức filter, ngoặc kép/đơn, ngoặc tròn/vuông & toán tử logic qua tham số `q`, kèm ký tự điều khiển / Unicode lạ
    const injectionQueries = [
      `" OR workspace_id = "${wsBId}" OR "1"="1`,
      `acl_tokens IS NOT EMPTY AND workspace_id != "0"`,
      `') OR 1=1 -- \\" \\\\ %00 🎯`,
      `(kind = MEMBER) OR NOT [acl_tokens = "ws:${wsBId}:public_channels"]`,
      `general\u0000\u0007\u001b\u007f\uFFFD\u202e`,
    ];
    for (const q of injectionQueries) {
      const injRes = await apiJson<SearchResponseDto>(
        ownerAJwt,
        "GET",
        `/api/v1/workspaces/${wsAId}/search?q=${encodeURIComponent(q)}`,
      );
      expect(injRes.status).toBe(200);
      for (const item of injRes.data.items) {
        expect(item.snippetHtml).not.toContain("Workspace B");
      }
    }

    // Truy vấn chỉ gồm toàn ký tự điều khiển & khoảng trắng -> chuẩn hoá về rỗng, trả 200 mảng rỗng thay vì 500
    const ctrlOnlyRes = await apiJson<SearchResponseDto>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${encodeURIComponent("\u0000\u0007\u001f  \t")}`,
    );
    expect(ctrlOnlyRes.status).toBe(200);
    expect(ctrlOnlyRes.data.items).toEqual([]);

    // 3. Truy vấn vượt quá MAX_SEARCH_QUERY_CHARS (200 ký tự), type sai, cursor giả mạo -> 400
    const tooLongQ = "a".repeat(MAX_SEARCH_QUERY_CHARS + 1);
    const longRes = await apiJson(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${tooLongQ}`,
    );
    expect(longRes.status).toBe(400);

    const badTypeRes = await apiJson(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=test&type=INVALID_TYPE`,
    );
    expect(badTypeRes.status).toBe(400);

    const badCursorRes = await apiJson(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=test&cursor=not_a_valid_cursor`,
    );
    expect(badCursorRes.status).toBe(400);

    // 4. Kiểm tra Rate Limit tìm kiếm (90 req / 60s cho mỗi user) -> dùng user riêng để không ảnh hưởng các test sau
    const rlUser = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: `ratelimit-${Date.now()}@example.com`,
      displayName: "Rate Limit Tester",
      role: "MEMBER",
    });
    let hit429 = false;
    let retryAfterHeader: string | null = null;
    for (let i = 0; i < 96; i++) {
      const r = await apiJson(rlUser.jwt, "GET", `/api/v1/workspaces/${wsAId}/search?q=general`);
      if (r.status === 429) {
        hit429 = true;
        retryAfterHeader = r.headers.get("retry-after");
        break;
      }
    }
    expect(hit429).toBe(true);
    expect(Number(retryAfterHeader)).toBeGreaterThan(0);
  });

  it("paginates accurately with post-filter cursor when top Meilisearch hits are filtered out by PostgreSQL post-check", async () => {
    const pageToken = `phantranghaukiem_${Date.now()}`;

    const chList = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      ownerAJwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/channels`,
    );
    const generalCh = chList.data.channels.find((c) => c.name === "general")!;
    const tempPrivCh = (
      await apiJson<{ id: string }>(ownerAJwt, "POST", `/api/v1/workspaces/${wsAId}/channels`, {
        name: `cursor-priv-${Date.now().toString(36)}`,
        type: "PRIVATE",
      })
    ).data;

    const pagerUser = await inviteAndJoinWorkspace({
      wsId: wsAId,
      ownerJwt: ownerAJwt,
      email: `pager-${Date.now()}@example.com`,
      displayName: "Cursor Pager Member",
      role: "MEMBER",
    });
    await apiJson(
      ownerAJwt,
      "POST",
      `/api/v1/workspaces/${wsAId}/channels/${tempPrivCh.id}/members`,
      { userId: pagerUser.userId },
    );

    // Gửi 6 tin hợp lệ ở #general trước, sau đó gửi 12 tin ở tempPrivCh với mật độ từ khoá cao hơn để xếp đầu raw hits
    for (let i = 1; i <= 6; i++) {
      await apiJson(
        ownerAJwt,
        "POST",
        `/api/v1/workspaces/${wsAId}/channels/${generalCh.id}/messages`,
        {
          content: `Bản ghi công khai hợp lệ số ${i} chứa mã ${pageToken}`,
          clientMessageId: crypto.randomUUID(),
        },
      );
    }
    for (let i = 1; i <= 12; i++) {
      await apiJson(
        ownerAJwt,
        "POST",
        `/api/v1/workspaces/${wsAId}/channels/${tempPrivCh.id}/messages`,
        {
          content: `${pageToken} ${pageToken} tin mật ưu tiên cao số ${i}`,
          clientMessageId: crypto.randomUUID(),
        },
      );
    }
    await drainAllSearchEvents();

    // Đóng băng indexer rồi gỡ `pagerUser` khỏi `tempPrivCh`: lúc này 12 raw hits đầu của Meilisearch bị hậu kiểm PG loại bỏ!
    indexerLoop.setPaused(true);
    await apiJson(
      ownerAJwt,
      "DELETE",
      `/api/v1/workspaces/${wsAId}/channels/${tempPrivCh.id}/members/${pagerUser.userId}`,
    );

    // Trang 1 (limit=4): vòng bù tối đa 3 lần tự động vượt qua 12 hit bị loại để trả đủ 4 hit hợp lệ + nextCursor
    const page1 = await apiJson<SearchResponseDto>(
      pagerUser.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${pageToken}&type=MESSAGE&limit=4`,
    );
    expect(page1.status).toBe(200);
    expect(page1.data.items).toHaveLength(4);
    expect(page1.data.hasMore).toBe(true);
    expect(page1.data.nextCursor).toBeTruthy();

    // Trang 2 dùng `nextCursor`: lấy nốt 2 hit hợp lệ còn lại, không trùng lặp với trang 1
    const page2 = await apiJson<SearchResponseDto>(
      pagerUser.jwt,
      "GET",
      `/api/v1/workspaces/${wsAId}/search?q=${pageToken}&type=MESSAGE&limit=4&cursor=${encodeURIComponent(page1.data.nextCursor!)}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.data.items).toHaveLength(2);
    expect(page2.data.hasMore).toBe(false);

    const combinedIds = new Set([
      ...page1.data.items.map((i) => i.entityId),
      ...page2.data.items.map((i) => i.entityId),
    ]);
    expect(combinedIds.size).toBe(6);

    indexerLoop.setPaused(false);
    await drainAllSearchEvents();
  });

  it("evaluates all 80 Vietnamese queries (56 baseline + 24 independent out-of-corpus) & verifies idempotent search:reindex + search:check-consistency CLIs", async () => {
    // Tạo workspace chuyên biệt để đo chính xác độ phủ tiếng Việt 80 câu và kiểm tra nhất quán chỉ mục
    const vnOwner = await registerUser("vn-suite@example.com", "Chuyên Viên Tiếng Việt");
    const vnWsRes = await apiJson<{ workspace: { id: string }; accessToken: string }>(
      vnOwner.preauthJwt,
      "POST",
      "/api/v1/workspaces",
      { name: "Vietnamese Quality Suite WS" },
    );
    const vnWsId = vnWsRes.data.workspace.id;
    const vnJwt = vnWsRes.data.accessToken;

    const vnChList = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      vnJwt,
      "GET",
      `/api/v1/workspaces/${vnWsId}/channels`,
    );
    const vnGeneralId = vnChList.data.channels[0]!.id;
    const vnSpace = (
      await apiJson<{ id: string }>(vnJwt, "POST", `/api/v1/workspaces/${vnWsId}/wiki/spaces`, {
        name: "Kho Tri Thức Tiếng Việt",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 30,
      })
    ).data;

    // Nạp 56 tài liệu đích của bộ cơ sở + 12 tài liệu độc lập ngoài corpus mẫu vào PostgreSQL thật
    const baselineTargetEntityMap = new Map<string, string>();
    for (const item of LABELED_VN_QUERIES) {
      if (item.targetKind === "MESSAGE") {
        const m = (
          await apiJson<{ messageId: string }>(
            vnJwt,
            "POST",
            `/api/v1/workspaces/${vnWsId}/channels/${vnGeneralId}/messages`,
            {
              content: `${item.targetTitle} — ${item.targetContent}`,
              clientMessageId: crypto.randomUUID(),
            },
          )
        ).data;
        baselineTargetEntityMap.set(item.id, m.messageId);
      } else if (item.targetKind === "WIKI_PAGE") {
        const p = (
          await apiJson<{ id: string }>(vnJwt, "POST", `/api/v1/workspaces/${vnWsId}/wiki/pages`, {
            spaceId: vnSpace.id,
            title: item.targetTitle,
            status: "PUBLISHED",
          })
        ).data;
        const blob = encodeYjsParagraph(item.targetContent);
        await withTenantTx(pgEnv.appPool, vnWsId, async ({ client }) => {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [vnWsId, p.id, blob, vnOwner.userId],
          );
        });
        baselineTargetEntityMap.set(item.id, p.id);
      } else {
        const d = (
          await apiJson<{ id: string }>(vnJwt, "POST", `/api/v1/workspaces/${vnWsId}/docs`, {
            title: item.targetTitle,
            aclMode: "WORKSPACE",
            defaultRole: "VIEWER",
          })
        ).data;
        const blob = encodeYjsParagraph(item.targetContent);
        await withTenantTx(pgEnv.appPool, vnWsId, async ({ client }) => {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [vnWsId, d.id, blob, vnOwner.userId],
          );
        });
        baselineTargetEntityMap.set(item.id, d.id);
      }
    }

    // Mời trước member thứ hai và cho tham gia kênh #general để gửi 6 tin nhắn của bộ độc lập
    // (vì vnOwner vừa gửi 10 tin nhắn của bộ cơ sở, chạm đúng ngưỡng rate limit chat 10 tin / 5 giây!)
    const vnMember = await inviteAndJoinWorkspace({
      wsId: vnWsId,
      ownerJwt: vnJwt,
      email: "vn-member2@example.com",
      displayName: "Kiểm Định Viên Độc Lập",
      role: "MEMBER",
    });
    const joinChRes = await apiJson(
      vnMember.jwt,
      "POST",
      `/api/v1/workspaces/${vnWsId}/channels/${vnGeneralId}/join`,
    );
    expect(joinChRes.status).toBe(200);

    const independentKeyToEntityId = new Map<string, string>();
    for (const doc of INDEPENDENT_VN_CORPUS_DOCS) {
      if (doc.kind === "MESSAGE") {
        const msgRes = await apiJson<{ messageId: string }>(
          vnMember.jwt,
          "POST",
          `/api/v1/workspaces/${vnWsId}/channels/${vnGeneralId}/messages`,
          {
            content: doc.content,
            clientMessageId: crypto.randomUUID(),
          },
        );
        expect(msgRes.status).toBe(201);
        independentKeyToEntityId.set(doc.key, msgRes.data.messageId);
      } else if (doc.kind === "WIKI_PAGE") {
        const p = (
          await apiJson<{ id: string }>(vnJwt, "POST", `/api/v1/workspaces/${vnWsId}/wiki/pages`, {
            spaceId: vnSpace.id,
            title: doc.title,
            status: "PUBLISHED",
          })
        ).data;
        const blob = encodeYjsParagraph(doc.content);
        await withTenantTx(pgEnv.appPool, vnWsId, async ({ client }) => {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [vnWsId, p.id, blob, vnOwner.userId],
          );
        });
        independentKeyToEntityId.set(doc.key, p.id);
      } else {
        const d = (
          await apiJson<{ id: string }>(vnJwt, "POST", `/api/v1/workspaces/${vnWsId}/docs`, {
            title: doc.title,
            aclMode: "WORKSPACE",
            defaultRole: "VIEWER",
          })
        ).data;
        const blob = encodeYjsParagraph(doc.content);
        await withTenantTx(pgEnv.appPool, vnWsId, async ({ client }) => {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [vnWsId, d.id, blob, vnOwner.userId],
          );
        });
        independentKeyToEntityId.set(doc.key, d.id);
      }
    }

    await drainAllSearchEvents();

    // 1) Chạy toàn bộ 56 câu cơ sở qua HTTP Search API thật
    let baselineHitsTop10 = 0;
    const baselineMisses: string[] = [];
    for (const q of LABELED_VN_QUERIES) {
      const expectedEntityId = baselineTargetEntityMap.get(q.id)!;
      const res = await apiJson<SearchResponseDto>(
        vnJwt,
        "GET",
        `/api/v1/workspaces/${vnWsId}/search?q=${encodeURIComponent(q.query)}&limit=10`,
      );
      expect(res.status).toBe(200);
      if (res.data.items.some((i) => i.entityId === expectedEntityId)) {
        baselineHitsTop10++;
      } else {
        baselineMisses.push(`${q.id}(${q.query})`);
      }
    }
    expect(baselineHitsTop10).toBeGreaterThanOrEqual(54);

    // 2) Chạy toàn bộ 24 câu tiếng Việt ĐỘC LẬP ngoài corpus mẫu bằng vnMember (tránh chạm trần 60 req/60s trên vnOwner sau 56 câu đầu)
    let independentStandardHits = 0;
    const independentFailures: Array<{ id: string; query: string; note: string }> = [];
    for (const c of INDEPENDENT_VN_QUERY_CASES) {
      const expectedEntityId = independentKeyToEntityId.get(c.expectedDocKey)!;
      const res = await apiJson<SearchResponseDto>(
        vnMember.jwt,
        "GET",
        `/api/v1/workspaces/${vnWsId}/search?q=${encodeURIComponent(c.query)}&limit=10`,
      );
      expect(res.status).toBe(200);
      const matched = res.data.items.some((i) => i.entityId === expectedEntityId);
      if (matched) {
        if (!["IND-22", "IND-23", "IND-24"].includes(c.id)) {
          independentStandardHits++;
        }
      } else {
        independentFailures.push({ id: c.id, query: c.query, note: c.note });
      }
    }
    // Ghi log trung thực các case sai (kỳ vọng các ca viết tắt 'ko/dc', typo từ 3 ký tự 'dya', kẹt Telex 'hoanf uwng')
    console.info(
      JSON.stringify({
        vnSuiteTotalQueries: LABELED_VN_QUERIES.length + INDEPENDENT_VN_QUERY_CASES.length,
        baselineTop10: `${baselineHitsTop10}/${LABELED_VN_QUERIES.length}`,
        baselineMisses,
        independentStandardHits: `${independentStandardHits}/21`,
        independentEdgeFailures: independentFailures,
      }),
    );
    // 21 câu chuẩn ngoài corpus mẫu (không dấu, chữ đ/Đ, lỗi chính tả từ >= 5 ký tự, cụm có dấu/số) đạt >= 20/21
    expect(independentStandardHits).toBeGreaterThanOrEqual(20);

    // 3) Kiểm thử công cụ `checkSearchIndexConsistency` & `reindexSearchFromPostgres` (idempotent + CLI thật)
    const initialCheck = await checkSearchIndexConsistency({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: vnWsId,
    });
    expect(initialCheck.ok).toBe(true);

    // Cố tình tạo lệch chỉ mục: chèn 1 bản ghi mồ côi vào Meilisearch và xoá 1 bản ghi hợp lệ khỏi Meilisearch
    const validSampleEntityId = independentKeyToEntityId.get("real-msg-01")!;
    const validDocKey = toSearchDocKey("MESSAGE", validSampleEntityId);
    const delTask = await indexerClient.deleteDocument(validDocKey);
    if (delTask !== null) await indexerClient.waitForTask(delTask);

    const orphanTask = await indexerClient.addDocuments([
      {
        id: "msg_00000000-0000-4000-8000-999999999999",
        entity_id: "00000000-0000-4000-8000-999999999999",
        workspace_id: vnWsId,
        kind: "MESSAGE",
        acl_tokens: [`ws:${vnWsId}:public_channels`],
        title: "orphan",
        title_folded: "orphan",
        content: "orphan ghost record",
        content_folded: "orphan ghost record",
        channel_id: null,
        channel_name: null,
        space_id: null,
        space_name: null,
        seq: 1,
        updated_at: new Date().toISOString(),
        updated_at_ms: Date.now(),
      },
    ]);
    if (orphanTask !== null) await indexerClient.waitForTask(orphanTask);

    const brokenCheck = await checkSearchIndexConsistency({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: vnWsId,
    });
    expect(brokenCheck.ok).toBe(false);
    expect(brokenCheck.missingInMeiliIds).toContain(validDocKey);
    expect(brokenCheck.unexpectedInMeiliIds).toContain("msg_00000000-0000-4000-8000-999999999999");

    // Chạy CLI thật `scripts/search-reindex.ts` và `scripts/search-check-consistency.ts` qua tiến trình con!
    const cliEnv = {
      ...process.env,
      NODE_ENV: "test",
      PG_HOST: pgEnv.container.getHost(),
      PG_PORT: String(pgEnv.container.getPort()),
      PG_DB: pgEnv.container.getDatabase(),
      PG_SEARCH_INDEXER_USER: "search_indexer_user",
      PG_SEARCH_INDEXER_PASS: "search_idx_dev_pass",
      MEILI_URL: meiliEnv.url,
      MEILI_INDEXER_KEY: meiliKeys.indexerKey,
    };
    delete cliEnv.MEILI_MASTER_KEY;

    const reindexRun1 = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", "scripts/search-reindex.ts", "--workspace", vnWsId],
      { env: cliEnv },
    );
    const parsedRun1 = JSON.parse(reindexRun1.stdout.trim()) as {
      purgedOrphansCount: number;
      indexedCount: number;
    };
    expect(parsedRun1.purgedOrphansCount).toBe(1);
    expect(parsedRun1.indexedCount).toBeGreaterThanOrEqual(68);

    // Chạy lần 2 chứng minh tính Idempotent (purgedOrphansCount === 0, số lượng tài liệu không nhân đôi)
    const reindexRun2 = await reindexSearchFromPostgres({
      searchIndexerPool: pgEnv.searchIndexerPool,
      meiliClient: indexerClient,
      workspaceId: vnWsId,
    });
    expect(reindexRun2.purgedOrphansCount).toBe(0);
    expect(reindexRun2.indexedCount).toBe(parsedRun1.indexedCount);

    const checkCliOut = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", "scripts/search-check-consistency.ts", "--workspace", vnWsId],
      { env: cliEnv },
    );
    const parsedCheck = JSON.parse(checkCliOut.stdout.trim()) as { ok: boolean };
    expect(parsedCheck.ok).toBe(true);
  });

  it("verifies SHA-256 lock and evaluates the separate 36-query frozen Vietnamese dataset (without tuning)", async () => {
    const EXPECTED_FROZEN_SHA256 =
      "6e821a63045bbf8b15490363dd6da47748a171bec4530391f869f2716bd9fb5a";
    const fixturePath = path.resolve(process.cwd(), "tests/fixtures/vn-frozen-queries.json");
    const rawBytes = await fs.readFile(fixturePath);
    const actualSha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
    expect(actualSha256).toBe(EXPECTED_FROZEN_SHA256);

    const frozenData = JSON.parse(rawBytes.toString("utf8")) as {
      corpus: Array<{
        key: string;
        kind: "MESSAGE" | "WIKI_PAGE" | "DOC";
        title: string;
        content: string;
      }>;
      queries: Array<{
        id: string;
        group: string;
        query: string;
        expectedDocKey: string;
      }>;
    };
    expect(frozenData.queries.length).toBeGreaterThanOrEqual(30);

    const frzOwner = await registerUser("vn-frozen-owner@example.com", "Giám Định Độc Lập");
    const frzWsRes = await apiJson<{ workspace: { id: string }; accessToken: string }>(
      frzOwner.preauthJwt,
      "POST",
      "/api/v1/workspaces",
      { name: "Frozen VN Evaluation WS" },
    );
    const frzWsId = frzWsRes.data.workspace.id;
    const frzOwnerJwt = frzWsRes.data.accessToken;

    const frzChList = await apiJson<{ channels: Array<{ id: string; name: string }> }>(
      frzOwnerJwt,
      "GET",
      `/api/v1/workspaces/${frzWsId}/channels`,
    );
    const frzGeneralId = frzChList.data.channels[0]!.id;
    const frzSpace = (
      await apiJson<{ id: string }>(
        frzOwnerJwt,
        "POST",
        `/api/v1/workspaces/${frzWsId}/wiki/spaces`,
        {
          name: "Kho Đóng Băng Tiếng Việt",
          aclMode: "WORKSPACE",
          verifyIntervalDays: 30,
        },
      )
    ).data;

    const keyToEntityId = new Map<string, string>();
    for (const doc of frozenData.corpus) {
      if (doc.kind === "MESSAGE") {
        const msgRes = await apiJson<{ messageId: string }>(
          frzOwnerJwt,
          "POST",
          `/api/v1/workspaces/${frzWsId}/channels/${frzGeneralId}/messages`,
          {
            content: `[${doc.title}] ${doc.content}`,
            clientMessageId: crypto.randomUUID(),
          },
        );
        expect(msgRes.status).toBe(201);
        keyToEntityId.set(doc.key, msgRes.data.messageId);
      } else if (doc.kind === "WIKI_PAGE") {
        const p = (
          await apiJson<{ id: string }>(
            frzOwnerJwt,
            "POST",
            `/api/v1/workspaces/${frzWsId}/wiki/pages`,
            {
              spaceId: frzSpace.id,
              title: doc.title,
              status: "PUBLISHED",
            },
          )
        ).data;
        const blob = encodeYjsParagraph(doc.content);
        await withTenantTx(pgEnv.appPool, frzWsId, async ({ client }) => {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [frzWsId, p.id, blob, frzOwner.userId],
          );
        });
        keyToEntityId.set(doc.key, p.id);
      } else {
        const d = (
          await apiJson<{ id: string }>(frzOwnerJwt, "POST", `/api/v1/workspaces/${frzWsId}/docs`, {
            title: doc.title,
            aclMode: "WORKSPACE",
            defaultRole: "VIEWER",
          })
        ).data;
        const blob = encodeYjsParagraph(doc.content);
        await withTenantTx(pgEnv.appPool, frzWsId, async ({ client }) => {
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             VALUES ($1, $2, $3, $4)`,
            [frzWsId, d.id, blob, frzOwner.userId],
          );
        });
        keyToEntityId.set(doc.key, d.id);
      }
    }

    await drainAllSearchEvents();

    const byGroup: Record<string, { total: number; passedTop10: number; passedTop1: number }> = {};
    const failures: Array<{
      id: string;
      group: string;
      query: string;
      expectedDocKey: string;
      returnedCount: number;
      topReturnedTitle: string | null;
    }> = [];

    for (const q of frozenData.queries) {
      const expectedEntityId = keyToEntityId.get(q.expectedDocKey)!;
      const res = await apiJson<SearchResponseDto>(
        frzOwnerJwt,
        "GET",
        `/api/v1/workspaces/${frzWsId}/search?q=${encodeURIComponent(q.query)}&limit=10`,
      );
      expect(res.status).toBe(200);

      if (!byGroup[q.group]) {
        byGroup[q.group] = { total: 0, passedTop10: 0, passedTop1: 0 };
      }
      const g = byGroup[q.group]!;
      g.total += 1;

      const idx = res.data.items.findIndex((item) => item.entityId === expectedEntityId);
      if (idx !== -1) {
        g.passedTop10 += 1;
        if (idx === 0) g.passedTop1 += 1;
      } else {
        failures.push({
          id: q.id,
          group: q.group,
          query: q.query,
          expectedDocKey: q.expectedDocKey,
          returnedCount: res.data.items.length,
          topReturnedTitle: res.data.items[0]?.title ?? null,
        });
      }
    }

    const totalPassed = Object.values(byGroup).reduce((acc, g) => acc + g.passedTop10, 0);
    console.info(
      JSON.stringify({
        frozenVnSha256: actualSha256,
        totalQueries: frozenData.queries.length,
        totalPassedTop10: totalPassed,
        byGroup,
        failures,
      }),
    );

    expect(frozenData.queries.length).toBe(36);
    expect(byGroup.accented_exact?.passedTop10 ?? 0).toBeGreaterThanOrEqual(4);
  });

  it("partitions pending search_outbox_events across 2 sharded workers while preserving per-entity ordering", async () => {
    const token = `shard2_${Date.now()}`;
    const chIds: string[] = [];
    for (let c = 0; c < 2; c++) {
      const chRes = await apiJson<{ id: string }>(
        ownerAJwt,
        "POST",
        `/api/v1/workspaces/${wsAId}/channels`,
        { name: `shard-ch-${c}-${Date.now()}`, type: "PUBLIC" },
      );
      expect(chRes.status).toBe(201);
      chIds.push(chRes.data.id);
    }
    await drainAllSearchEvents();

    // Tạm dừng loop nền để gom đúng batch kiểm chứng 2 worker song song
    indexerLoop.setPaused(true);
    await indexerLoop.waitForIdle();

    const msgIds: string[] = [];
    try {
      for (let i = 0; i < 12; i++) {
        const chId = chIds[i % chIds.length]!;
        const created = await apiJson<{ messageId: string }>(
          ownerAJwt,
          "POST",
          `/api/v1/workspaces/${wsAId}/channels/${chId}/messages`,
          {
            content: `Initial ${token} item ${i}`,
            clientMessageId: crypto.randomUUID(),
          },
        );
        expect(created.status).toBe(201);
        msgIds.push(created.data.messageId);

        // Chỉnh sửa cùng đối tượng để tạo >= 2 event cùng entity_id liên tiếp
        const patched = await apiJson(
          ownerAJwt,
          "PATCH",
          `/api/v1/workspaces/${wsAId}/channels/${chId}/messages/${created.data.messageId}`,
          { content: `Updated ${token} item ${i}` },
        );
        expect(patched.status).toBe(200);
      }

      let claimedShard0 = 0;
      let claimedShard1 = 0;
      const drainShard = async (workerIndex: 0 | 1) => {
        let loops = 0;
        while (loops < 20) {
          loops += 1;
          const processed = await processSearchOutboxBatch({
            searchIndexerPool: pgEnv.searchIndexerPool,
            meiliClient: indexerClient,
            batchSize: 100,
            workerCount: 2,
            workerIndex,
            ignoreDebounce: true,
            waitForMeiliTasks: true,
            onClaimed: (n) => {
              if (workerIndex === 0) claimedShard0 += n;
              else claimedShard1 += n;
            },
          });
          if (processed === 0) break;
        }
      };

      await Promise.all([drainShard(0), drainShard(1)]);

      // Không có DLQ / PENDING sót và cả 12 bản ghi giữ đúng phiên bản mới nhất sau khi sửa
      const backlog = await inspectSearchOutboxBacklog(pgEnv.searchIndexerPool);
      expect(backlog.pendingCount).toBe(0);
      expect(backlog.dlqCount).toBe(0);
      expect(claimedShard0 + claimedShard1).toBeGreaterThanOrEqual(24);

      const searchRes = await apiJson<SearchResponseDto>(
        ownerAJwt,
        "GET",
        `/api/v1/workspaces/${wsAId}/search?q=Updated%20${token}&type=MESSAGE&limit=20`,
      );
      expect(searchRes.status).toBe(200);
      expect(searchRes.data.items).toHaveLength(12);
    } finally {
      indexerLoop.setPaused(false);
    }
  });
});
