import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp, resolveInternalApiSecret, WikiService } from "@nexushub/api";
import {
  createGatewayServer,
  DOC_MSG_ACK,
  DOC_MSG_CTRL,
  DOC_MSG_SYNC,
  WsClient,
} from "@nexushub/gateway";
import { createLogger, createServiceMetrics } from "@nexushub/observability";
import type { DocRole } from "@nexushub/shared";
import { markStaleWikiPages } from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

async function waitForCondition(fn: () => boolean | Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("GD4b Wiki Integration — Spaces, Tree Lifecycle, Stale Worker, Backlinks ACL & Atomic Ownership Transfer", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let apiAppPool: Pool;
  let apiRedis: Redis;
  let gwRedis: Redis;
  let gwRedisSub: Redis;
  let apiApp: INestApplication;
  let apiBaseUrl: string;
  let gw: ReturnType<typeof createGatewayServer>;
  let gwUrl: string;
  const allowedOrigin = "http://127.0.0.1:3005";

  let wsId: string;
  let ownerId: string;
  let ownerJwt: string;

  async function apiJson<T = Record<string, unknown>>(
    jwt: string,
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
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
      data: (text ? JSON.parse(text) : {}) as T,
    };
  }

  async function registerAndJoin(
    email: string,
    displayName: string,
    role: "ADMIN" | "MEMBER" | "GUEST" = "MEMBER",
    docIds: string[] = [],
  ): Promise<{ userId: string; jwt: string }> {
    const reg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email,
          password: "wiki test strong passphrase",
          displayName,
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };

    const inv = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify(
          role === "GUEST"
            ? { role: "GUEST", scopedResourceGrants: { channelIds: [], docIds, wikiSpaceIds: [] } }
            : { role },
        ),
      })
    ).json()) as { token: string };

    await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
      body: JSON.stringify({ token: inv.token }),
    });

    const sel = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
        body: JSON.stringify({ workspaceId: wsId }),
      })
    ).json()) as { accessToken: string };

    return { userId: reg.user.id, jwt: sel.accessToken };
  }

  beforeAll(async () => {
    [pgEnv, redisEnv] = await Promise.all([startPostgresTestEnv(), startRedisTestContainer()]);
    const pgHost = pgEnv.container.getHost();
    const pgPort = pgEnv.container.getPort();
    const pgDb = pgEnv.container.getDatabase();

    apiAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 20,
    });
    const apiAuthPool = new Pool({
      connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 10,
    });
    const redisOpts = { host: redisEnv.host, port: redisEnv.port };
    apiRedis = new Redis(redisOpts);
    gwRedis = new Redis(redisOpts);
    gwRedisSub = new Redis(redisOpts);

    apiApp = await createApiApp({
      authPool: apiAuthPool,
      appPool: apiAppPool,
      redis: apiRedis,
      allowedOrigins: [allowedOrigin],
    });
    await apiApp.listen(0, "127.0.0.1");
    apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

    gw = createGatewayServer({
      gwId: "gw-wiki-test",
      redis: gwRedis,
      redisSub: gwRedisSub,
      metrics: createServiceMetrics("test-gd4b-gw"),
      logger: createLogger("test-gd4b-gw"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      yjsDebounceMs: 80,
    });
    await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
    gwUrl = `ws://127.0.0.1:${(gw.server.address() as AddressInfo).port}`;

    const reg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "wiki-owner@acme.local",
          password: "wiki owner strong passphrase",
          displayName: "Wiki Owner",
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };
    ownerId = reg.user.id;

    const wsCreateRes = await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
      body: JSON.stringify({ name: "Wiki Test WS" }),
    });
    expect(wsCreateRes.status).toBe(201);
    const wsRes = (await wsCreateRes.json()) as {
      workspace: { id: string };
      accessToken: string;
    };
    wsId = wsRes.workspace.id;
    ownerJwt = wsRes.accessToken;
  }, 120_000);

  afterAll(async () => {
    await gw?.close();
    await apiApp?.close();
    await Promise.allSettled([gwRedis?.quit(), gwRedisSub?.quit(), apiRedis?.quit()]);
    await Promise.allSettled([redisEnv?.stop(), pgEnv?.stop()]);
  });

  it("enforces DRAFT -> PUBLISHED -> ARCHIVED lifecycle, hides DRAFT/ARCHIVED appropriately, and preserves Version Preview & Restore", async () => {
    const member = await registerAndJoin("wiki-lifecycle-member@acme.local", "Lifecycle Member");

    const spRes = await apiJson<{ id: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/spaces`,
      {
        name: "Engineering Docs",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 30,
      },
    );
    expect(spRes.status).toBe(201);
    const spaceId = spRes.data.id;

    // 1. Tạo trang DRAFT thuộc tác giả Owner
    const draftRes = await apiJson<{ id: string; status: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/pages`,
      {
        spaceId,
        title: "Secret Architecture Draft",
        status: "DRAFT",
      },
    );
    expect(draftRes.status).toBe(201);
    const pageId = draftRes.data.id;

    // Member thường KHÔNG được thấy DRAFT trong cây hay đọc trực tiếp (404)
    const memberDraftRead = await apiJson(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}`,
    );
    expect(memberDraftRead.status).toBe(404);
    const memberTreeDraft = await apiJson<{ pages: Array<{ id: string }> }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree`,
    );
    expect(memberTreeDraft.data.pages.map((p) => p.id)).not.toContain(pageId);

    // 2. Publish trang -> Member thấy ngay, có thể live-edit (không có nhánh draft song song)
    const pubRes = await apiJson<{ status: string; verifyDueAt: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}/publish`,
    );
    expect(pubRes.status).toBe(200);
    expect(pubRes.data.status).toBe("PUBLISHED");
    expect(pubRes.data.verifyDueAt).toBeTruthy();

    const memberPubRead = await apiJson<{ myRole: DocRole }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}`,
    );
    expect(memberPubRead.status).toBe(200);
    expect(memberPubRead.data.myRole).toBe("EDITOR");

    // Chèn nội dung qua internal update + tạo Named Version + Preview trước khi restore
    const ydoc = new Y.Doc();
    const frag = ydoc.getXmlFragment("default");
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("Initial Published Content v1")]);
    frag.insert(0, [p]);
    const updRes = await fetch(`${apiBaseUrl}/internal/v1/docs/${pageId}/yjs-updates`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": resolveInternalApiSecret(),
      },
      body: JSON.stringify({
        workspaceId: wsId,
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64"),
        userId: ownerId,
      }),
    });
    expect(updRes.status).toBe(200);

    const verCreate = await apiJson<{ id: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/docs/${pageId}/versions`,
      { name: "Milestone 1" },
    );
    expect(verCreate.status).toBe(201);

    const preview = await apiJson<{ id: string; name: string; plainText: string }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/docs/${pageId}/versions/${verCreate.data.id}`,
    );
    expect(preview.status).toBe(200);
    expect(preview.data.name).toBe("Milestone 1");
    expect(preview.data.plainText).toContain("Initial Published Content v1");

    // 3. Archive trang -> ẩn khỏi danh sách mặc định, hiện khi includeArchived=true,
    // quyền bị hạ về VIEWER (chỉ đọc) nhưng vẫn xem được lịch sử phiên bản
    const archRes = await apiJson<{ status: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}/archive`,
    );
    expect(archRes.status).toBe(200);
    expect(archRes.data.status).toBe("ARCHIVED");

    const treeDefault = await apiJson<{ pages: Array<{ id: string }> }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree`,
    );
    expect(treeDefault.data.pages.map((p) => p.id)).not.toContain(pageId);

    const treeWithArchived = await apiJson<{ pages: Array<{ id: string; status: string }> }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree?includeArchived=true`,
    );
    expect(treeWithArchived.data.pages.find((p) => p.id === pageId)?.status).toBe("ARCHIVED");

    const archivedRead = await apiJson<{ myRole: DocRole }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}`,
    );
    expect(archivedRead.status).toBe(200);
    expect(archivedRead.data.myRole).toBe("VIEWER");

    const archivedVersions = await apiJson<{ items: Array<{ id: string }> }>(
      member.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/docs/${pageId}/versions`,
    );
    expect(archivedVersions.status).toBe(200);
    expect(archivedVersions.data.items).toHaveLength(1);
  });

  it("marks overdue published pages stale via simulated Worker clock and renews on owner verify", async () => {
    const spRes = await apiJson<{ id: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/spaces`,
      {
        name: "Runbooks Verify",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 7,
      },
    );
    const spaceId = spRes.data.id;

    const p1 = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId,
        title: "Incident Playbook",
        status: "PUBLISHED",
      })
    ).data.id;

    // Dùng đồng hồ giả lập (+8 ngày > verifyIntervalDays=7) để worker_system_user đánh dấu stale
    const futureNow = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const staleScan = await markStaleWikiPages(pgEnv.workerPool, futureNow);
    expect(staleScan.pages.map((p) => p.documentId)).toContain(p1);

    const qRes = await apiJson<{ items: Array<{ id: string; isStale: boolean }> }>(
      ownerJwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/verification-queue`,
    );
    expect(qRes.status).toBe(200);
    expect(qRes.data.items.find((x) => x.id === p1)?.isStale).toBe(true);

    // Owner đóng dấu xác minh lại -> xoá cờ isStale và gia hạn verify_due_at về tương lai
    const verifyRes = await apiJson<{ isStale: boolean; verifyDueAt: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/pages/${p1}/verify`,
    );
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.data.isStale).toBe(false);
    expect(new Date(verifyRes.data.verifyDueAt).getTime()).toBeGreaterThan(
      Date.now() + 5 * 24 * 3600_000,
    );

    // Chạy quét lại ở hiện tại -> trang không bị đánh dấu stale nữa
    const scanAfterVerify = await markStaleWikiPages(pgEnv.workerPool, new Date());
    expect(scanAfterVerify.pages.map((p) => p.documentId)).not.toContain(p1);
  });

  it("enforces strict backlinks ACL so Guests and non-members see neither Restricted source titles nor restricted counts", async () => {
    const outsiderMember = await registerAndJoin("wiki-outsider@acme.local", "Outsider Member");

    const publicSpaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Public Knowledge",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 90,
      })
    ).data.id;

    const restrictedSpaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Executive Confidential",
        aclMode: "RESTRICTED",
        verifyIntervalDays: 30,
      })
    ).data.id;

    const targetPageId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: publicSpaceId,
        title: "Shared Glossary",
        status: "PUBLISHED",
      })
    ).data.id;

    const publicSourceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: publicSpaceId,
        title: "Public Handbook Referrer",
        status: "PUBLISHED",
      })
    ).data.id;

    const restrictedSourceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: restrictedSpaceId,
        title: "Secret M&A Memo Referrer",
        status: "PUBLISHED",
      })
    ).data.id;

    // Cả trang Public và trang trong Space RESTRICTED đều gắn link tới Shared Glossary
    await apiJson(
      ownerJwt,
      "PUT",
      `/api/v1/workspaces/${wsId}/wiki/pages/${publicSourceId}/links`,
      {
        targetDocumentIds: [targetPageId],
      },
    );
    await apiJson(
      ownerJwt,
      "PUT",
      `/api/v1/workspaces/${wsId}/wiki/pages/${restrictedSourceId}/links`,
      {
        targetDocumentIds: [targetPageId],
      },
    );

    // Owner thấy đủ cả 2 backlink (count = 2)
    const ownerBacklinks = await apiJson<{
      backlinksCount: number;
      visibleCount: number;
      backlinks: Array<{ sourceDocumentId: string; sourceTitle: string }>;
    }>(ownerJwt, "GET", `/api/v1/workspaces/${wsId}/wiki/pages/${targetPageId}/backlinks`);
    expect(ownerBacklinks.status).toBe(200);
    expect(ownerBacklinks.data.backlinksCount).toBe(2);
    expect(ownerBacklinks.data.visibleCount).toBe(2);
    expect(ownerBacklinks.data.backlinks.map((b) => b.sourceTitle)).toEqual(
      expect.arrayContaining(["Public Handbook Referrer", "Secret M&A Memo Referrer"]),
    );

    // Thành viên ngoài Restricted Space CHỈ thấy 1 backlink (cả title lẫn count không rò rỉ Secret M&A)
    const memberBacklinks = await apiJson<{
      backlinksCount: number;
      visibleCount: number;
      backlinks: Array<{ sourceDocumentId: string; sourceTitle: string }>;
    }>(
      outsiderMember.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${targetPageId}/backlinks`,
    );
    expect(memberBacklinks.status).toBe(200);
    expect(memberBacklinks.data.backlinksCount).toBe(1);
    expect(memberBacklinks.data.visibleCount).toBe(1);
    expect(memberBacklinks.data.backlinks.map((b) => b.sourceTitle)).toEqual([
      "Public Handbook Referrer",
    ]);

    // Guest chỉ được cấp quyền đọc Shared Glossary (không cấp Secret M&A Memo hay Public Handbook nếu chưa grant)
    const guest = await registerAndJoin("wiki-guest@acme.local", "Scoped Guest", "GUEST", [
      targetPageId,
    ]);
    const guestBacklinks = await apiJson<{
      backlinksCount: number;
      visibleCount: number;
      backlinks: Array<{ sourceTitle: string }>;
    }>(guest.jwt, "GET", `/api/v1/workspaces/${wsId}/wiki/pages/${targetPageId}/backlinks`);
    expect(guestBacklinks.status).toBe(200);
    expect(guestBacklinks.data.backlinksCount).toBe(0);
    expect(guestBacklinks.data.visibleCount).toBe(0);
    expect(guestBacklinks.data.backlinks).toEqual([]);

    // Guest hỏi thẳng backlinks của trang mật trả 404 (chống suy đoán)
    const guestRestrictedBacklinks = await apiJson(
      guest.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${restrictedSourceId}/backlinks`,
    );
    expect(guestRestrictedBacklinks.status).toBe(404);
  });

  it("atomically transfers ownership of 210+ published wiki pages on transfer-ownership and member revocation (zero orphaned pages)", async () => {
    const departingUser = await registerAndJoin("wiki-departing@acme.local", "Departing Author");
    const replacementUser = await registerAndJoin(
      "wiki-replacement@acme.local",
      "Replacement Owner",
    );

    const spRes = await apiJson<{ id: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/spaces`,
      {
        name: "Bulk Ownership Space",
        aclMode: "WORKSPACE",
        verifyIntervalDays: 60,
      },
    );
    const spaceId = spRes.data.id;

    // Tạo nhanh 210 trang PUBLISHED do departingUser sở hữu
    const client = await pgEnv.appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsId]);
      const bulkCount = 210;
      const ids = Array.from({ length: bulkCount }, () => crypto.randomUUID());
      await client.query(
        `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role)
         SELECT x.id, $1, 'Bulk Page ' || x.ord, 'WIKI_PAGE', $2, 'INHERIT_SPACE', 'EDITOR'
         FROM UNNEST($3::uuid[]) WITH ORDINALITY AS x(id, ord)`,
        [wsId, departingUser.userId, ids],
      );
      await client.query(
        `INSERT INTO wiki_pages (document_id, workspace_id, space_id, sort_order, status, published_at, verified_at, verified_by, verify_due_at)
         SELECT x.id, $1, $2, x.ord, 'PUBLISHED', now(), now(), $3, now() + interval '60 days'
         FROM UNNEST($4::uuid[]) WITH ORDINALITY AS x(id, ord)`,
        [wsId, spaceId, departingUser.userId, ids],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const suggestRes = await apiJson<{
      ownedPageCount: number;
      candidates: Array<{ userId: string }>;
    }>(
      ownerJwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/owner-transfer-suggestions?fromUserId=${departingUser.userId}`,
    );
    expect(suggestRes.status).toBe(200);
    expect(suggestRes.data.ownedPageCount).toBe(210);
    expect(suggestRes.data.candidates.some((c) => c.userId === replacementUser.userId)).toBe(true);

    // Chuyển nửa đầu qua transfer-ownership và nửa sau tự động qua revokeMember (cả 2 giữ 0 trang mồ côi)
    const first100 = (
      await pgEnv.ownerPool.query<{ id: string }>(
        `SELECT id FROM documents WHERE workspace_id = $1 AND owner_id = $2 AND type = 'WIKI_PAGE' LIMIT 100`,
        [wsId, departingUser.userId],
      )
    ).rows.map((r) => r.id);

    const bulkTransferRes = await apiJson<{ transferredCount: number }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/transfer-ownership`,
      {
        fromUserId: departingUser.userId,
        toUserId: replacementUser.userId,
        pageIds: first100,
      },
    );
    expect(bulkTransferRes.status).toBe(200);
    expect(bulkTransferRes.data.transferredCount).toBe(100);

    // Thu hồi departingUser -> 110 trang còn lại tự động chuyển nguyên tử trong cùng transaction
    const revokeRes = await apiJson<{ transferredWikiPageCount: number }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${departingUser.userId}/revoke`,
      { transferOwnerToUserId: replacementUser.userId },
    );
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.data.transferredWikiPageCount).toBe(110);

    // Xác minh 0 trang PUBLISHED nào còn owner bị vô hiệu hoá
    const orphanCheck = await pgEnv.ownerPool.query<{ c: string }>(
      `SELECT count(*)::text AS c
       FROM wiki_pages wp
       JOIN documents d ON d.id = wp.document_id
       LEFT JOIN workspace_memberships wm
         ON wm.workspace_id = d.workspace_id AND wm.user_id = d.owner_id AND wm.status = 'ACTIVE'
       WHERE wp.workspace_id = $1 AND wp.status = 'PUBLISHED' AND wm.user_id IS NULL`,
      [wsId],
    );
    expect(Number(orphanCheck.rows[0]!.c)).toBe(0);
  });

  it("moves deep parent hierarchy safely without cycles and reparents children cleanly on delete", async () => {
    const spId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Deep Tree Space",
        aclMode: "WORKSPACE",
      })
    ).data.id;

    const p1 = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: spId,
        title: "Level 1",
        status: "PUBLISHED",
      })
    ).data.id;
    const p2 = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: spId,
        title: "Level 2",
        parentDocumentId: p1,
        status: "PUBLISHED",
      })
    ).data.id;
    const p3 = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: spId,
        title: "Level 3",
        parentDocumentId: p2,
        status: "PUBLISHED",
      })
    ).data.id;
    const p4 = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: spId,
        title: "Level 4",
        parentDocumentId: p3,
        status: "PUBLISHED",
      })
    ).data.id;

    // Không thể dời tổ tiên Level 1 xuống dưới Level 4 (chống vòng lặp)
    const cycleRes = await apiJson(
      ownerJwt,
      "PATCH",
      `/api/v1/workspaces/${wsId}/wiki/pages/${p1}/move`,
      {
        parentDocumentId: p4,
      },
    );
    expect(cycleRes.status).toBe(400);

    // Xoá cha Level 2 với reparentChildren=false bị chặn
    const blockDel = await apiJson(
      ownerJwt,
      "DELETE",
      `/api/v1/workspaces/${wsId}/wiki/pages/${p2}?reparentChildren=false`,
    );
    expect(blockDel.status).toBe(400);

    // Xoá cha Level 2 với reparentChildren=true tự nâng Level 3 lên con trực tiếp của Level 1 (0 mồ côi)
    const safeDel = await apiJson<{ reparentedChildCount: number }>(
      ownerJwt,
      "DELETE",
      `/api/v1/workspaces/${wsId}/wiki/pages/${p2}?reparentChildren=true`,
    );
    expect(safeDel.status).toBe(200);
    expect(safeDel.data.reparentedChildCount).toBe(1);

    const p4Detail = await apiJson<{ breadcrumbs: Array<{ id: string }> }>(
      ownerJwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${p4}`,
    );
    expect(p4Detail.status).toBe(200);
    expect(p4Detail.data.breadcrumbs.map((b) => b.id)).toEqual([p1, p3, p4]);
  });

  it("downgrades and revokes active Yjs WebSocket session within <= 2s when Wiki Space ACL changes", async () => {
    const bob = await registerAndJoin("wiki-live-bob@acme.local", "Live Wiki Bob");

    const spaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Live ACL Space",
        aclMode: "RESTRICTED",
      })
    ).data.id;

    await apiJson(ownerJwt, "PUT", `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/members`, {
      userId: bob.userId,
      role: "EDITOR",
    });

    const pageId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId,
        title: "Live Space ACL Page",
        status: "PUBLISHED",
      })
    ).data.id;

    const tk = (await apiJson<{ ticket: string }>(bob.jwt, "POST", `/api/v1/ws-ticket`)).data
      .ticket;

    const ws = new WsClient(`${gwUrl}/ws/docs/${pageId}?ticket=${encodeURIComponent(tk)}`, {
      headers: { Origin: allowedOrigin },
    });

    const ctrls: Array<{ kind: string; newRole?: DocRole }> = [];
    const closePromise = new Promise<{ code: number }>((resolve) => {
      ws.on("close", (code) => resolve({ code }));
    });
    const syncedPromise = new Promise<void>((resolve, reject) => {
      const yd = new Y.Doc();
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const dec = decoding.createDecoder(new Uint8Array(Buffer.from(raw as Buffer)));
        const t = decoding.readVarUint(dec);
        if (t === DOC_MSG_SYNC) {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, DOC_MSG_SYNC);
          syncProtocol.readSyncMessage(dec, enc, yd, "gw");
          if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
          resolve();
        } else if (t === DOC_MSG_CTRL) {
          ctrls.push(
            JSON.parse(decoding.readVarString(dec)) as { kind: string; newRole?: DocRole },
          );
        } else if (t === DOC_MSG_ACK) {
          // ack ignored
        }
      });
    });

    await syncedPromise;

    // 1. Hạ quyền thành viên trên Space xuống VIEWER -> WS nhận ctrl:revoke <= 2s
    const t0 = Date.now();
    await apiJson(ownerJwt, "PUT", `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/members`, {
      userId: bob.userId,
      role: "VIEWER",
    });
    await waitForCondition(
      () => ctrls.some((c) => c.kind === "DOC_ROLE_CHANGED" && c.newRole === "VIEWER"),
      2000,
    );
    expect(Date.now() - t0).toBeLessThanOrEqual(2000);

    // 2. Gỡ hẳn Bob khỏi Space RESTRICTED -> WS bị ngắt kết nối 4003 DOC_ACCESS_REVOKED <= 2s
    await apiJson(
      ownerJwt,
      "DELETE",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/members/${bob.userId}`,
    );
    const closed = await Promise.race([
      closePromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Close timeout > 2s")), 2000)),
    ]);
    expect(closed.code).toBe(4003);
  });

  it("enforces exhaustive authz matrix across all Wiki entry points (REST docs, WS, versions, backlinks, spaces/tree)", async () => {
    const author = await registerAndJoin("wiki-matrix-author@acme.local", "Matrix Author");
    const wsAdmin = await registerAndJoin(
      "wiki-matrix-admin@acme.local",
      "Matrix WS Admin",
      "ADMIN",
    );
    const outsiderMember = await registerAndJoin(
      "wiki-matrix-outsider@acme.local",
      "Matrix Outsider Member",
    );
    const revocableMember = await registerAndJoin(
      "wiki-matrix-revoked@acme.local",
      "Matrix Revoked Member",
    );
    const ungrantedGuest = await registerAndJoin(
      "wiki-matrix-guest@acme.local",
      "Matrix Ungranted Guest",
      "GUEST",
      [],
    );

    const openSpaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Matrix Open Space",
        aclMode: "WORKSPACE",
      })
    ).data.id;

    const restrictedSpaceId = (
      await apiJson<{ id: string }>(author.jwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Matrix Restricted Space",
        aclMode: "RESTRICTED",
      })
    ).data.id;

    // 1. Tạo trang PUBLISHED + DRAFT trong RESTRICTED space và trang ARCHIVED trong OPEN space
    const restrictedPubId = (
      await apiJson<{ id: string }>(author.jwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: restrictedSpaceId,
        title: "Secret Restricted Page",
        status: "PUBLISHED",
      })
    ).data.id;
    const restrictedDraftId = (
      await apiJson<{ id: string }>(author.jwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: restrictedSpaceId,
        title: "Secret Restricted Draft",
        status: "DRAFT",
      })
    ).data.id;

    const openDraftId = (
      await apiJson<{ id: string }>(author.jwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: openSpaceId,
        title: "Open Space Author Draft",
        status: "DRAFT",
      })
    ).data.id;

    const openArchivedId = (
      await apiJson<{ id: string }>(author.jwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: openSpaceId,
        title: "Open Space Archived Page",
        status: "PUBLISHED",
      })
    ).data.id;

    // Tạo named version + backlink trên openArchivedId trước khi archive
    const archVer = (
      await apiJson<{ id: string }>(
        author.jwt,
        "POST",
        `/api/v1/workspaces/${wsId}/docs/${openArchivedId}/versions`,
        { name: "Before Archive v1" },
      )
    ).data;
    const archVerRes = await apiJson(
      author.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/docs/${openArchivedId}/versions/${archVer.id}`,
    );
    expect(archVerRes.status).toBe(200);

    const secretVer = (
      await apiJson<{ id: string }>(
        author.jwt,
        "POST",
        `/api/v1/workspaces/${wsId}/docs/${restrictedPubId}/versions`,
        { name: "Restricted v1" },
      )
    ).data;

    // Backlink từ restrictedPubId -> openArchivedId
    await apiJson(
      author.jwt,
      "PUT",
      `/api/v1/workspaces/${wsId}/wiki/pages/${restrictedPubId}/links`,
      {
        targetDocumentIds: [openArchivedId],
      },
    );

    await apiJson(
      author.jwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/pages/${openArchivedId}/archive`,
    );

    const openWsAndAwaitClose = async (jwt: string, docId: string): Promise<number> => {
      const tkRes = await apiJson<{ ticket?: string }>(jwt, "POST", `/api/v1/ws-ticket`);
      if (tkRes.status !== 200 || !tkRes.data.ticket) {
        return tkRes.status;
      }
      const ws = new WsClient(
        `${gwUrl}/ws/docs/${docId}?ticket=${encodeURIComponent(tkRes.data.ticket)}`,
        {
          headers: { Origin: allowedOrigin },
        },
      );
      return new Promise<number>((resolve) => {
        ws.on("close", (code) => resolve(code));
        ws.on("error", () => resolve(4003));
      });
    };

    const assertAllEntryPointsRejected = async (
      jwt: string,
      pageId: string,
      spaceId: string,
      versionId: string,
      expectedHttpStatus: number,
      opts?: { expectAclForbidden?: boolean },
    ) => {
      const docGet = await apiJson(jwt, "GET", `/api/v1/workspaces/${wsId}/docs/${pageId}`);
      expect(docGet.status).toBe(expectedHttpStatus);

      const docAcl = await apiJson(jwt, "PUT", `/api/v1/workspaces/${wsId}/docs/${pageId}/acls`, {
        userId: outsiderMember.userId,
        role: "EDITOR",
      });
      expect(docAcl.status).toBe(
        expectedHttpStatus === 401 ? 401 : opts?.expectAclForbidden ? 403 : expectedHttpStatus,
      );

      const pageGet = await apiJson(jwt, "GET", `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}`);
      expect(pageGet.status).toBe(expectedHttpStatus);

      const verList = await apiJson(
        jwt,
        "GET",
        `/api/v1/workspaces/${wsId}/docs/${pageId}/versions`,
      );
      expect(verList.status).toBe(expectedHttpStatus);

      const verPreview = await apiJson(
        jwt,
        "GET",
        `/api/v1/workspaces/${wsId}/docs/${pageId}/versions/${versionId}`,
      );
      expect(verPreview.status).toBe(expectedHttpStatus);

      const verRestore = await apiJson(
        jwt,
        "POST",
        `/api/v1/workspaces/${wsId}/docs/${pageId}/versions/${versionId}/restore`,
      );
      expect(verRestore.status).toBe(expectedHttpStatus);

      const backlinks = await apiJson(
        jwt,
        "GET",
        `/api/v1/workspaces/${wsId}/wiki/pages/${pageId}/backlinks`,
      );
      expect(backlinks.status).toBe(expectedHttpStatus);

      const treeRes = await apiJson<{ items?: Array<{ id: string }> }>(
        jwt,
        "GET",
        `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree?includeArchived=true`,
      );
      if (treeRes.status === 200) {
        expect((treeRes.data.items ?? []).some((n) => n.id === pageId)).toBe(false);
      } else {
        expect(treeRes.status).toBe(expectedHttpStatus);
      }

      const wsCode = await openWsAndAwaitClose(jwt, pageId);
      expect(wsCode === 4003 || wsCode === 401).toBe(true);
    };

    // 2. Outsider ngoài RESTRICTED space (kể cả MEMBER và ADMIN không thuộc space) -> 404 / WS 4003
    for (const outsiderJwt of [outsiderMember.jwt, wsAdmin.jwt]) {
      const spacesRes = await apiJson<{ items: Array<{ id: string }> }>(
        outsiderJwt,
        "GET",
        `/api/v1/workspaces/${wsId}/wiki/spaces`,
      );
      expect(spacesRes.status).toBe(200);
      expect(spacesRes.data.items.some((s) => s.id === restrictedSpaceId)).toBe(false);

      await assertAllEntryPointsRejected(
        outsiderJwt,
        restrictedPubId,
        restrictedSpaceId,
        secretVer.id,
        404,
      );
      await assertAllEntryPointsRejected(
        outsiderJwt,
        restrictedDraftId,
        restrictedSpaceId,
        secretVer.id,
        404,
      );
    }

    // 3. Guest chưa được cấp grant -> không thấy space, 404 mọi đường vào (kể cả khi biết docId)
    const guestSpaces = await apiJson<{ items: Array<{ id: string }> }>(
      ungrantedGuest.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces`,
    );
    expect(guestSpaces.status).toBe(200);
    expect(guestSpaces.data.items).toHaveLength(0);
    await assertAllEntryPointsRejected(
      ungrantedGuest.jwt,
      restrictedPubId,
      restrictedSpaceId,
      secretVer.id,
      404,
      { expectAclForbidden: true },
    );
    await assertAllEntryPointsRejected(
      ungrantedGuest.jwt,
      openArchivedId,
      openSpaceId,
      archVer.id,
      404,
      { expectAclForbidden: true },
    );

    // 4. Thành viên khác không phải tác giả/admin trên trang DRAFT trong OPEN space -> 404 mọi nơi
    await assertAllEntryPointsRejected(
      outsiderMember.jwt,
      openDraftId,
      openSpaceId,
      archVer.id,
      404,
    );

    // 5. Trang ARCHIVED: thành viên có quyền đọc xem được GET/preview/backlinks dạng VIEWER (chỉ đọc), bị từ chối MỌI ghi
    const archDocView = await apiJson<{ myRole: string }>(
      outsiderMember.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/docs/${openArchivedId}`,
    );
    expect(archDocView.status).toBe(200);
    expect(archDocView.data.myRole).toBe("VIEWER");

    const archPageView = await apiJson<{ myRole: string; status: string }>(
      outsiderMember.jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/pages/${openArchivedId}`,
    );
    expect(archPageView.status).toBe(200);
    expect(archPageView.data.myRole).toBe("VIEWER");
    expect(archPageView.data.status).toBe("ARCHIVED");

    expect(
      (
        await apiJson(
          outsiderMember.jwt,
          "GET",
          `/api/v1/workspaces/${wsId}/docs/${openArchivedId}/versions/${archVer.id}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson(
          outsiderMember.jwt,
          "GET",
          `/api/v1/workspaces/${wsId}/wiki/pages/${openArchivedId}/backlinks`,
        )
      ).status,
    ).toBe(200);

    // Ghi đều bị chặn 403 trên trang ARCHIVED (kể cả workspace admin thử gọi route /docs/:id hoặc restore)
    expect(
      (
        await apiJson(
          outsiderMember.jwt,
          "POST",
          `/api/v1/workspaces/${wsId}/docs/${openArchivedId}/versions`,
          { name: "Blocked v2" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          author.jwt,
          "POST",
          `/api/v1/workspaces/${wsId}/docs/${openArchivedId}/versions/${archVer.id}/restore`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          wsAdmin.jwt,
          "PUT",
          `/api/v1/workspaces/${wsId}/docs/${openArchivedId}/acls`,
          { userId: outsiderMember.userId, role: "EDITOR" },
        )
      ).status,
    ).toBe(403);

    // WS gửi Yjs update vào trang ARCHIVED bị đóng 4003 FORBIDDEN_WRITE
    const archTk = (await apiJson<{ ticket: string }>(author.jwt, "POST", `/api/v1/ws-ticket`)).data
      .ticket;
    const archWs = new WsClient(
      `${gwUrl}/ws/docs/${openArchivedId}?ticket=${encodeURIComponent(archTk)}`,
      { headers: { Origin: allowedOrigin } },
    );
    const archWriteClose = await new Promise<number>((resolve, reject) => {
      const yd = new Y.Doc();
      yd.getXmlFragment("default").insert(0, [new Y.XmlText("Illegal edit on archived")]);
      archWs.on("open", () => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, DOC_MSG_SYNC);
        syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(yd));
        archWs.send(encoding.toUint8Array(enc));
      });
      archWs.on("close", (code) => resolve(code));
      archWs.on("error", reject);
    });
    expect(archWriteClose).toBe(4003);

    // 6. Thành viên bị thu hồi khỏi workspace -> bị từ chối 401 ở mọi API + không lấy được ws-ticket
    const revokeRes = await apiJson(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${revocableMember.userId}/revoke`,
      {},
    );
    expect(revokeRes.status).toBe(200);
    await assertAllEntryPointsRejected(
      revocableMember.jwt,
      openArchivedId,
      openSpaceId,
      archVer.id,
      401,
    );
  });

  it("handles owner removal fallbacks (transfers to Workspace OWNER first, archives on single-member workspace, rejects Guest owner in API & DB, 200+ pages + audit)", async () => {
    const guestUser = await registerAndJoin(
      "wiki-fallback-guest@acme.local",
      "Fallback Guest",
      "GUEST",
      [],
    );
    const adminActor = await registerAndJoin(
      "wiki-fallback-admin1@acme.local",
      "Revoking Admin",
      "ADMIN",
    );
    const targetAdmin = await registerAndJoin(
      "wiki-fallback-admin2@acme.local",
      "Departing Admin",
      "ADMIN",
    );

    const fbSpaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Owner Fallback Space",
        aclMode: "WORKSPACE",
      })
    ).data.id;

    // 1. Cấm GUEST làm owner ở cả API (create/update/transfer/revoke) và PostgreSQL trigger
    const guestCreate = await apiJson(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
      spaceId: fbSpaceId,
      title: "Guest Owned Illegal",
      status: "PUBLISHED",
      ownerId: guestUser.userId,
    });
    expect(guestCreate.status).toBe(400);

    const samplePageId = (
      await apiJson<{ id: string }>(
        targetAdmin.jwt,
        "POST",
        `/api/v1/workspaces/${wsId}/wiki/pages`,
        { spaceId: fbSpaceId, title: "Target Admin Owned Page", status: "PUBLISHED" },
      )
    ).data.id;

    const guestPatch = await apiJson(
      ownerJwt,
      "PATCH",
      `/api/v1/workspaces/${wsId}/wiki/pages/${samplePageId}`,
      { ownerId: guestUser.userId },
    );
    expect(guestPatch.status).toBe(400);

    const guestTransfer = await apiJson(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/transfer-ownership`,
      { fromUserId: targetAdmin.userId, toUserId: guestUser.userId },
    );
    expect(guestTransfer.status).toBe(400);

    const guestRevokeTarget = await apiJson(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${targetAdmin.userId}/revoke`,
      { transferOwnerToUserId: guestUser.userId },
    );
    expect(guestRevokeTarget.status).toBe(400);

    // Ràng buộc DB từ chối trực tiếp UPDATE owner_id sang GUEST
    await expect(
      pgEnv.ownerPool.query(`UPDATE documents SET owner_id = $1 WHERE id = $2`, [
        guestUser.userId,
        samplePageId,
      ]),
    ).rejects.toThrow(/WIKI_OWNER_CANNOT_BE_GUEST|23514/);

    // 2. Khi adminActor gỡ targetAdmin mà KHÔNG chỉ định transferOwnerToUserId -> ưu tiên chuyển cho Workspace OWNER (không phải adminActor!)
    const autoTransferRes = await apiJson<{
      transferredWikiPageCount: number;
      archivedWikiPageCount: number;
    }>(
      adminActor.jwt,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${targetAdmin.userId}/revoke`,
      {},
    );
    expect(autoTransferRes.status).toBe(200);
    expect(autoTransferRes.data.transferredWikiPageCount).toBeGreaterThanOrEqual(1);
    expect(autoTransferRes.data.archivedWikiPageCount).toBe(0);

    const transferredDoc = await pgEnv.ownerPool.query<{ owner_id: string }>(
      `SELECT owner_id FROM documents WHERE id = $1`,
      [samplePageId],
    );
    expect(transferredDoc.rows[0]?.owner_id).toBe(ownerId);

    const transferAudit = await pgEnv.ownerPool.query<{ metadata: { toUserId: string } }>(
      `SELECT metadata FROM audit_logs
       WHERE workspace_id = $1 AND resource_id = $2 AND action = 'WIKI_OWNERSHIP_AUTO_TRANSFERRED'
       ORDER BY created_at DESC LIMIT 1`,
      [wsId, targetAdmin.userId],
    );
    expect(transferAudit.rows[0]?.metadata.toUserId).toBe(ownerId);

    // 3. Workspace chỉ có MỘT thành viên (+1 Guest không đủ điều kiện) với 215 trang PUBLISHED -> rời workspace đưa về ARCHIVED + ghi audit
    const soloUserRes = await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "solo-wiki-owner@acme.local",
          password: "solo owner strong passphrase",
          displayName: "Solo Owner",
        }),
      })
    ).json();
    const soloWsRes = await apiJson<{ workspace: { id: string }; accessToken: string }>(
      (soloUserRes as { accessToken: string }).accessToken,
      "POST",
      "/api/v1/workspaces",
      { name: "Solo Wiki Workspace", slug: `solo-wiki-${Date.now()}` },
    );
    expect(soloWsRes.status).toBe(201);
    const soloWsId = soloWsRes.data.workspace.id;
    const soloJwt = soloWsRes.data.accessToken;
    const soloOwnerId = (soloUserRes as { user: { id: string } }).user.id;

    // Tạo thêm 1 Guest trong solo workspace để chứng minh Guest bị bỏ qua làm người nhận
    const guestInSoloReg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "solo-guest@acme.local",
          password: "solo guest strong passphrase",
          displayName: "Solo Guest",
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };
    const soloInv = (
      await apiJson<{ token: string }>(soloJwt, "POST", `/api/v1/workspaces/${soloWsId}/invites`, {
        role: "GUEST",
        scopedResourceGrants: { channelIds: [], docIds: [], wikiSpaceIds: [] },
      })
    ).data;
    await apiJson(guestInSoloReg.accessToken, "POST", "/api/v1/invites/accept", {
      token: soloInv.token,
    });

    const soloSpaceId = (
      await apiJson<{ id: string }>(soloJwt, "POST", `/api/v1/workspaces/${soloWsId}/wiki/spaces`, {
        name: "Solo Knowledge",
        aclMode: "WORKSPACE",
      })
    ).data.id;

    const soloPageIds = Array.from({ length: 215 }, () => crypto.randomUUID());
    await pgEnv.ownerPool.query(
      `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role)
       SELECT id, $1, 'Solo Bulk Page ' || ord, 'WIKI_PAGE', $2, 'INHERIT_SPACE', 'EDITOR'
       FROM unnest($3::uuid[]) WITH ORDINALITY AS t(id, ord)`,
      [soloWsId, soloOwnerId, soloPageIds],
    );
    await pgEnv.ownerPool.query(
      `INSERT INTO wiki_pages (document_id, workspace_id, space_id, sort_order, status, published_at, verified_at, verified_by, verify_due_at)
       SELECT id, $1, $3, ord::int, 'PUBLISHED', now(), now(), $2, now() + interval '30 days'
       FROM unnest($4::uuid[]) WITH ORDINALITY AS t(id, ord)`,
      [soloWsId, soloOwnerId, soloSpaceId, soloPageIds],
    );

    const leaveRes = await apiJson<{
      status: string;
      transferredWikiPageCount: number;
      archivedWikiPageCount: number;
    }>(soloJwt, "POST", `/api/v1/workspaces/${soloWsId}/leave`, {});
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.data.transferredWikiPageCount).toBe(0);
    expect(leaveRes.data.archivedWikiPageCount).toBe(215);

    const remainingPub = await pgEnv.ownerPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM wiki_pages WHERE workspace_id = $1 AND status = 'PUBLISHED'`,
      [soloWsId],
    );
    expect(Number(remainingPub.rows[0]!.c)).toBe(0);

    const archivedAudit = await pgEnv.ownerPool.query<{
      action: string;
      metadata: { archivedCount: number };
    }>(
      `SELECT action, metadata FROM audit_logs
       WHERE workspace_id = $1 AND action = 'WIKI_PAGES_ARCHIVED_ON_SOLE_OWNER_REMOVAL'
       LIMIT 1`,
      [soloWsId],
    );
    expect(archivedAudit.rows[0]?.metadata.archivedCount).toBe(215);
  });

  it("supports lazy branch & paginated tree loading inside a single withTenantTx (FORCE RLS preserved, zero N+1)", async () => {
    const spaceRes = await apiJson<{ id: string }>(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/spaces`,
      { name: "Lazy Paginated Tree Space", aclMode: "WORKSPACE" },
    );
    const spaceId = spaceRes.data.id;

    // Tạo 4 trang gốc và 6 trang con dưới Root #1
    const roots: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await apiJson<{ id: string }>(
        ownerJwt,
        "POST",
        `/api/v1/workspaces/${wsId}/wiki/pages`,
        { spaceId, title: `Lazy Root ${i}`, status: "PUBLISHED" },
      );
      roots.push(r.data.id);
    }
    const childIds = Array.from({ length: 6 }, () => crypto.randomUUID());
    await pgEnv.ownerPool.query(
      `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role)
       SELECT id, $1, 'Child Page ' || ord, 'WIKI_PAGE', $2, 'INHERIT_SPACE', 'EDITOR'
       FROM unnest($3::uuid[]) WITH ORDINALITY AS t(id, ord)`,
      [wsId, ownerId, childIds],
    );
    await pgEnv.ownerPool.query(
      `INSERT INTO wiki_pages (document_id, workspace_id, space_id, parent_document_id, sort_order, status, published_at, verified_at, verified_by, verify_due_at)
       SELECT id, $1, $2, $3, ord::int, 'PUBLISHED', now(), now(), $4, now() + interval '30 days'
       FROM unnest($5::uuid[]) WITH ORDINALITY AS t(id, ord)`,
      [wsId, spaceId, roots[0], ownerId, childIds],
    );

    // Tạo workspace thứ 2 (tenant khác) có trang cùng bảng để kiểm chứng FORCE RLS
    const otherWsId = crypto.randomUUID();
    await pgEnv.ownerPool.query(
      `INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'Other Tenant WS')`,
      [otherWsId, `other-rls-${Date.now()}`],
    );
    await pgEnv.ownerPool.query(
      `INSERT INTO wiki_spaces (id, workspace_id, slug, name, acl_mode, verify_interval_days, created_by)
       VALUES ($1, $2, 'other-sp', 'Other Space', 'WORKSPACE', 30, $3)`,
      [crypto.randomUUID(), otherWsId, ownerId],
    );

    // 1. Phân trang root: limit=2, offset=0 -> hasMore=true, childCount[Root 1]=6
    const p1 = await apiJson<{
      pages: Array<{ id: string; title: string; childCount: number }>;
      totalCount: number;
      hasMore: boolean;
      nextOffset: number | null;
    }>(
      ownerJwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree?parentId=root&limit=2&offset=0`,
    );
    expect(p1.status).toBe(200);
    expect(p1.data.pages).toHaveLength(2);
    expect(p1.data.totalCount).toBe(4);
    expect(p1.data.hasMore).toBe(true);
    expect(p1.data.nextOffset).toBe(2);
    expect(p1.data.pages[0]!.childCount).toBe(6);

    const p2 = await apiJson<{
      pages: Array<{ id: string; title: string; childCount: number }>;
      hasMore: boolean;
      nextOffset: number | null;
    }>(
      ownerJwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree?parentId=root&limit=2&offset=${p1.data.nextOffset}`,
    );
    expect(p2.status).toBe(200);
    expect(p2.data.pages).toHaveLength(2);
    expect(p2.data.hasMore).toBe(false);
    expect(p2.data.nextOffset).toBeNull();

    // 2. Tải nhánh con theo yêu cầu cho Root #1
    const c1 = await apiJson<{
      pages: Array<{ id: string; parentDocumentId: string | null }>;
      totalCount: number;
      hasMore: boolean;
    }>(
      ownerJwt,
      "GET",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${spaceId}/tree?parentId=${roots[0]}&limit=4&offset=0`,
    );
    expect(c1.status).toBe(200);
    expect(c1.data.pages).toHaveLength(4);
    expect(c1.data.totalCount).toBe(6);
    expect(c1.data.hasMore).toBe(true);
    expect(c1.data.pages.every((c) => c.parentDocumentId === roots[0])).toBe(true);

    // 3. Chứng minh toàn bộ truy vấn đã tách chạy trong MỘT withTenantTx (app.workspace_id active -> FORCE RLS) và KHÔNG N+1
    const wikiService = apiApp.get(WikiService);
    const executedSql: Array<{ sql: string }> = [];
    const origConnect = apiAppPool.connect.bind(apiAppPool);
    apiAppPool.connect = (async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        const text =
          typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
        executedSql.push({ sql: text.replace(/\s+/g, " ").trim() });
        return origQuery(...args);
      };
      return client;
    }) as typeof apiAppPool.connect;

    try {
      await wikiService.getSpaceTree({
        workspaceId: wsId,
        spaceId,
        userId: ownerId,
        wsRole: "OWNER",
      });
    } finally {
      apiAppPool.connect = origConnect;
    }

    // Toàn bộ truy vấn gói giữa BEGIN + SET LOCAL app.workspace_id ... COMMIT và số lượng hằng số (không N+1)
    expect(executedSql[0]?.sql).toBe("BEGIN");
    expect(executedSql[1]?.sql).toContain("set_config('app.workspace_id'");
    expect(executedSql[executedSql.length - 1]?.sql).toBe("COMMIT");
    expect(executedSql.length).toBeLessThanOrEqual(10);

    // Cross-tenant query dưới app_rls_user trên otherWsId khi bối cảnh SET LOCAL đang là wsId trả về 0 dòng
    const rlsClient = await apiAppPool.connect();
    try {
      await rlsClient.query("BEGIN");
      await rlsClient.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsId]);
      const leakCheck = await rlsClient.query(
        `SELECT id FROM wiki_spaces WHERE workspace_id = $1`,
        [otherWsId],
      );
      expect(leakCheck.rows).toHaveLength(0);
      await rlsClient.query("ROLLBACK");
    } finally {
      rlsClient.release();
    }
  });

  it("enforces Yjs downgrade/revoke via periodic revalidation and Redis reconnect when ctrl:revoke pub/sub is lost", async () => {
    const bob = await registerAndJoin("wiki-lost-ctrl-bob@acme.local", "Lost Ctrl Bob");

    const openSpaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Lost Ctrl Open Space",
        aclMode: "WORKSPACE",
      })
    ).data.id;
    const restrictedSpaceId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/spaces`, {
        name: "Lost Ctrl Restricted Space",
        aclMode: "RESTRICTED",
      })
    ).data.id;
    await apiJson(
      ownerJwt,
      "PUT",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${restrictedSpaceId}/members`,
      { userId: bob.userId, role: "EDITOR" },
    );

    const archivedTargetId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: openSpaceId,
        title: "Lost Ctrl Archive Page",
        status: "PUBLISHED",
      })
    ).data.id;
    const revokedTargetId = (
      await apiJson<{ id: string }>(ownerJwt, "POST", `/api/v1/workspaces/${wsId}/wiki/pages`, {
        spaceId: restrictedSpaceId,
        title: "Lost Ctrl Space Member Page",
        status: "PUBLISHED",
      })
    ).data.id;

    const connectDocWs = async (gwBase: string, jwt: string, docId: string) => {
      const tk = (await apiJson<{ ticket: string }>(jwt, "POST", `/api/v1/ws-ticket`)).data.ticket;
      const ws = new WsClient(`${gwBase}/ws/docs/${docId}?ticket=${encodeURIComponent(tk)}`, {
        headers: { Origin: allowedOrigin },
      });
      const ctrls: Array<{ kind: string; newRole?: DocRole }> = [];
      let resolveClose!: (v: { code: number }) => void;
      const closedPromise = new Promise<{ code: number }>((res) => {
        resolveClose = res;
      });
      ws.on("close", (code) => resolveClose({ code }));

      await new Promise<void>((resolve, reject) => {
        const yd = new Y.Doc();
        ws.on("error", reject);
        ws.on("message", (raw) => {
          const dec = decoding.createDecoder(new Uint8Array(Buffer.from(raw as Buffer)));
          const t = decoding.readVarUint(dec);
          if (t === DOC_MSG_SYNC) {
            const enc = encoding.createEncoder();
            encoding.writeVarUint(enc, DOC_MSG_SYNC);
            syncProtocol.readSyncMessage(dec, enc, yd, "gw");
            if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
            resolve();
          } else if (t === DOC_MSG_CTRL) {
            ctrls.push(
              JSON.parse(decoding.readVarString(dec)) as { kind: string; newRole?: DocRole },
            );
          } else if (t === DOC_MSG_ACK) {
            // ack ignored
          }
        });
      });
      return { ws, ctrls, closedPromise };
    };

    // 1. Chứng minh vòng kiểm tra lại quyền định kỳ (mặc định 30s, rút xuống 250ms trong test) hạ/ngắt quyền khi mất ctrl:revoke
    const periodicRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const periodicSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const periodicGw = createGatewayServer({
      gwId: "test-gd6-periodic-gw",
      redis: periodicRedis,
      redisSub: periodicSub,
      logger: createLogger("test-gd6-periodic-gw"),
      metrics: createServiceMetrics("test-gd6-periodic-gw"),
      internalApiUrl: apiBaseUrl,
      internalApiSecret: resolveInternalApiSecret(),
      allowedOrigins: [allowedOrigin],
      heartbeatIntervalMs: 60_000,
      channelRevalidateIntervalMs: 250,
    });
    await new Promise<void>((r) => periodicGw.server.listen(0, "127.0.0.1", r));
    const periodicUrl = `ws://127.0.0.1:${(periodicGw.server.address() as AddressInfo).port}`;

    try {
      const sArch = await connectDocWs(periodicUrl, bob.jwt, archivedTargetId);
      const sRev = await connectDocWs(periodicUrl, bob.jwt, revokedTargetId);

      // Giả lập mất kênh pub/sub ctrl:revoke trên Gateway này trước khi API đổi trạng thái/ACL
      await periodicSub.unsubscribe(`ws:${wsId}:ctrl`);

      // (a) Archive trang -> ctrl:revoke bị mất, vòng kiểm tra định kỳ vẫn hạ Bob xuống VIEWER và chặn ghi Yjs
      await apiJson(
        ownerJwt,
        "POST",
        `/api/v1/workspaces/${wsId}/wiki/pages/${archivedTargetId}/archive`,
      );
      await waitForCondition(
        () => sArch.ctrls.some((c) => c.kind === "DOC_ROLE_CHANGED" && c.newRole === "VIEWER"),
        3000,
      );

      // Thử gửi update Yjs sau khi đã bị hạ xuống VIEWER -> bị đóng 4003
      const blockedDoc = new Y.Doc();
      blockedDoc
        .getXmlFragment("default")
        .insert(0, [new Y.XmlText("Write after periodic downgrade")]);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, DOC_MSG_SYNC);
      syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(blockedDoc));
      sArch.ws.send(encoding.toUint8Array(enc));
      const archClosed = await Promise.race([
        sArch.closedPromise,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Archive write close timeout")), 2000),
        ),
      ]);
      expect(archClosed.code).toBe(4003);

      // (b) Gỡ quyền Space RESTRICTED -> ctrl:revoke bị mất, vòng kiểm tra định kỳ vẫn đóng 4003 DOC_ACCESS_REVOKED
      await apiJson(
        ownerJwt,
        "DELETE",
        `/api/v1/workspaces/${wsId}/wiki/spaces/${restrictedSpaceId}/members/${bob.userId}`,
      );
      const revClosed = await Promise.race([
        sRev.closedPromise,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Periodic revoke close timeout")), 3000),
        ),
      ]);
      expect(revClosed.code).toBe(4003);
    } finally {
      await periodicGw.close();
      await periodicSub.quit().catch(() => undefined);
      await periodicRedis.quit().catch(() => undefined);
    }

    // Khôi phục lại quyền & trạng thái để test kịch bản 2 (Redis reconnect với timer dài 10 phút)
    await apiJson(
      ownerJwt,
      "POST",
      `/api/v1/workspaces/${wsId}/wiki/pages/${archivedTargetId}/unarchive`,
    );
    await apiJson(
      ownerJwt,
      "PUT",
      `/api/v1/workspaces/${wsId}/wiki/spaces/${restrictedSpaceId}/members`,
      { userId: bob.userId, role: "EDITOR" },
    );

    const reconnRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const reconnSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    reconnSub.on("error", () => undefined);
    const reconnGw = createGatewayServer({
      gwId: "test-gd6-reconn-gw",
      redis: reconnRedis,
      redisSub: reconnSub,
      logger: createLogger("test-gd6-reconn-gw"),
      metrics: createServiceMetrics("test-gd6-reconn-gw"),
      internalApiUrl: apiBaseUrl,
      internalApiSecret: resolveInternalApiSecret(),
      allowedOrigins: [allowedOrigin],
      heartbeatIntervalMs: 60_000,
      channelRevalidateIntervalMs: 600_000,
    });
    await new Promise<void>((r) => reconnGw.server.listen(0, "127.0.0.1", r));
    const reconnUrl = `ws://127.0.0.1:${(reconnGw.server.address() as AddressInfo).port}`;

    try {
      const sArch2 = await connectDocWs(reconnUrl, bob.jwt, archivedTargetId);
      const sRev2 = await connectDocWs(reconnUrl, bob.jwt, revokedTargetId);

      // Ngắt kết nối Redis subscriber tạm thời -> mọi ctrl:revoke lúc này đều bị rớt
      await new Promise<void>((resolve) => {
        reconnSub.once("close", () => resolve());
        reconnSub.disconnect(false);
      });

      await apiJson(
        ownerJwt,
        "POST",
        `/api/v1/workspaces/${wsId}/wiki/pages/${archivedTargetId}/archive`,
      );
      await apiJson(
        ownerJwt,
        "DELETE",
        `/api/v1/workspaces/${wsId}/wiki/spaces/${restrictedSpaceId}/members/${bob.userId}`,
      );

      // Kết nối lại Redis -> hook "ready" của Gateway tự rà soát lại quyền ngay lập tức
      await reconnSub.connect();
      await waitForCondition(
        () => sArch2.ctrls.some((c) => c.kind === "DOC_ROLE_CHANGED" && c.newRole === "VIEWER"),
        3000,
      );
      const revClosed2 = await Promise.race([
        sRev2.closedPromise,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Reconnect revoke timeout")), 3000),
        ),
      ]);
      expect(revClosed2.code).toBe(4003);
      sArch2.ws.close();
    } finally {
      await reconnGw.close();
      await reconnSub.quit().catch(() => undefined);
      await reconnRedis.quit().catch(() => undefined);
    }
  });
});
