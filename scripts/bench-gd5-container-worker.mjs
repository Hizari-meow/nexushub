import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import http from "node:http";
import { performance } from "node:perf_hooks";
import pg from "pg";
import * as Y from "yjs";
import { INDEPENDENT_VN_CORPUS_DOCS, INDEPENDENT_VN_QUERY_CASES } from "@nexushub/shared";
import { createMeiliWorkspaceTenantToken, MeiliHttpClient } from "@nexushub/shared/meili-client";
import { reindexSearchFromPostgres } from "./dist/index.js";

const { Pool } = pg;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1)));
  return Number(sorted[idx].toFixed(2));
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    min: Number((sorted[0] ?? 0).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

function detUuid(prefixHex4, n) {
  const tail = n.toString(16).padStart(12, "0");
  return `00000000-0000-4000-${prefixHex4}-${tail}`;
}

function encodeYjsBody(text) {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment("default");
  const p = new Y.XmlElement("paragraph");
  const t = new Y.XmlText();
  t.insert(0, text);
  p.insert(0, [t]);
  frag.insert(0, [p]);
  return Buffer.from(Y.encodeStateAsUpdate(ydoc));
}

const VN_SUBJECTS = [
  "Hệ thống thanh toán nội bộ",
  "Cụm cơ sở dữ liệu phân tán",
  "Cổng xác thực phiên làm việc",
  "Dịch vụ đồng bộ tài liệu cộng tác",
  "Luồng phê duyệt ngân sách quý",
  "Hạ tầng giám sát cảnh báo trực ca",
  "Quy trình kiểm toán quyền truy cập",
  "Bộ nhớ đệm phân phối tốc độ cao",
  " Sổ tay vận hành khôi phục thảm hoạ",
  "Kế hoạch nâng cấp máy chủ khu vực",
];

const VN_ACTIONS = [
  "cần kiểm tra định kỳ độ trễ phản hồi và đối soát nhật ký giao dịch",
  "đã hoàn tất chuyển đổi sang kết nối nội bộ bảo mật hai chiều",
  "ghi nhận mức tiêu thụ bộ nhớ ổn định dưới ngưỡng giới hạn thiết kế",
  "bắt buộc xác thực lại quyền thành viên trước khi xuất trích đoạn",
  "hỗ trợ tìm kiếm tiếng Việt có dấu lẫn không dấu và chữ đ chính xác",
  "tự động thu hồi phiên trực tuyến ngay khi quản trị viên gỡ quyền",
  "đảm bảo không rò rỉ dữ liệu chéo không gian làm việc đa thuê bao",
  "nén bản ghi lịch sử chỉnh sửa để tối ưu thời gian mở trang lớn",
];

const BENCH_QUERIES_60 = [
  ...INDEPENDENT_VN_QUERY_CASES.slice(0, 20).map((c) => c.query),
  "he thong thanh toan noi bo",
  "cum co so du lieu phan tan",
  "cong xac thuc phien lam viec",
  "dong bo tai lieu cong tac",
  "phe duyet ngan sach quy",
  "giam sat canh bao truc ca",
  "kiem toan quyen truy cap",
  "bo nho dem phan phoi toc do cao",
  "so tay van hanh khoi phuc tham hoa",
  "ke hoach nang cap may chu",
  "doi soat nhat ky giao dich",
  "ket noi noi bo bao mat hai chieu",
  "tieu thu bo nho on dinh duoi nguong",
  "xac thuc lai quyen thanh vien",
  "tim kiem tieng viet khong dau",
  "tu dong thu hoi phien truc tuyen",
  "khong ro ri du lieu cheo",
  "nen ban ghi lich su chinh sua",
  "ối soát nhật ký giao dịch",
  "kiểm toán quyền truy cập",
  "đồng bộ tài liệu cộng tác",
  "khôi phục thảm hoạ",
  "phê duyệt ngân sách quý",
  "cơ sở dữ liệu phân tán",
  "thanh toan noi bo doi soat",
  "canh bao truc ca do tre",
  "bao mat hai chieu phien lam viec",
  "gioi han thiet ke bo nho",
  "quan tri vien go quyen",
  "toi uu thoi gian mo trang lon",
  "luong thanh toan hoc phi",
  "day o dia phan vung nhat ky",
  "van phong Da Nang dot hai",
  "do tre tang dot bien",
  "dinh tuyen cuoc goi tu dong",
  "de cuong danh gia bao mat",
  "xoay vong khoa bi mat chugn thuc",
  "xu ly nghen ket noi redsi",
  "nghiem trogn SEV-1",
  "cai dat trinh quan ly goi dokcer",
];

async function batchInsert(pool, table, columns, rows, toValues, chunkSize = 1000) {
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const slice = rows.slice(offset, offset + chunkSize);
    const params = [];
    const placeholders = [];
    let p = 1;
    for (const item of slice) {
      const vals = toValues(item);
      placeholders.push(`(${vals.map(() => `$${p++}`).join(",")})`);
      params.push(...vals);
    }
    await pool.query(
      `INSERT INTO ${table} (${columns.join(",")}) VALUES ${placeholders.join(",")}`,
      params,
    );
  }
}

async function apiJson(apiBase, jwt, method, path, body, extraHeaders = {}) {
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      Authorization: `Bearer ${jwt}`,
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    data: text ? JSON.parse(text) : {},
  };
}

async function ensureBenchUsersAndWorkspace(ownerPool, apiBase, round, targetCount) {
  const tag = `r${round}s${targetCount}_${Date.now().toString(36)}`;
  const accounts = [
    { roleKey: "owner", email: `bench-owner-${tag}@nexushub.local`, name: "Bench Owner" },
    { roleKey: "u100", email: `bench-u100-${tag}@nexushub.local`, name: "Bench User 100 Scopes" },
    { roleKey: "u300", email: `bench-u300-${tag}@nexushub.local`, name: "Bench User 300 Scopes" },
    { roleKey: "u500", email: `bench-u500-${tag}@nexushub.local`, name: "Bench User 500 Scopes" },
  ];

  // Xoá workspace benchmark cũ để mỗi mốc đo sạch 100% (xoá wiki_pages/documents trước để không vướng trigger bảo vệ owner trang PUBLISHED)
  await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
  await ownerPool.query(`ALTER TABLE documents DISABLE TRIGGER trg_search_documents`);
  await ownerPool.query(`ALTER TABLE wiki_pages DISABLE TRIGGER trg_search_wiki_pages`);
  await ownerPool.query(`ALTER TABLE channels DISABLE TRIGGER trg_search_channels`);
  await ownerPool.query(`ALTER TABLE workspace_memberships DISABLE TRIGGER trg_search_memberships`);
  try {
    await ownerPool.query(`TRUNCATE TABLE search_outbox_events RESTART IDENTITY`);
    await ownerPool.query(`TRUNCATE TABLE search_index_state`);
    await ownerPool.query(`DELETE FROM wiki_pages`);
    await ownerPool.query(`DELETE FROM documents`);
    await ownerPool.query(`DELETE FROM workspaces WHERE slug = 'gd5-compose-bench'`);
  } finally {
    await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
    await ownerPool.query(`ALTER TABLE documents ENABLE TRIGGER trg_search_documents`);
    await ownerPool.query(`ALTER TABLE wiki_pages ENABLE TRIGGER trg_search_wiki_pages`);
    await ownerPool.query(`ALTER TABLE channels ENABLE TRIGGER trg_search_channels`);
    await ownerPool.query(`ALTER TABLE workspace_memberships ENABLE TRIGGER trg_search_memberships`);
  }

  const tokens = {};
  for (const acc of accounts) {
    const reg = await fetch(`${apiBase}/api/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: acc.email,
        password: "gd5 compose benchmark passphrase 2026",
        displayName: acc.name,
      }),
    });
    if (!reg.ok) {
      throw new Error(`Failed register for ${acc.email}: HTTP ${reg.status}`);
    }
    const data = await reg.json();
    tokens[acc.roleKey] = { userId: data.user.id, preauthJwt: data.accessToken };
  }

  const ownerInfo = tokens.owner;
  const wsRes = await apiJson(apiBase, ownerInfo.preauthJwt, "POST", "/api/v1/workspaces", {
    name: "GD5 Compose Benchmark",
    slug: "gd5-compose-bench",
  });
  if (wsRes.status !== 201) {
    throw new Error(`Failed creating workspace: ${wsRes.status} ${JSON.stringify(wsRes.data)}`);
  }
  const wsId = wsRes.data.workspace.id;
  const ownerJwt = wsRes.data.accessToken;

  const joined = {};
  for (const roleKey of ["u100", "u300", "u500"]) {
    const inv = await apiJson(apiBase, ownerJwt, "POST", `/api/v1/workspaces/${wsId}/invites`, {
      role: "MEMBER",
    });
    await apiJson(apiBase, tokens[roleKey].preauthJwt, "POST", "/api/v1/invites/accept", {
      token: inv.data.token,
    });
    const sel = await apiJson(apiBase, tokens[roleKey].preauthJwt, "POST", "/api/v1/auth/select-workspace", {
      workspaceId: wsId,
    });
    joined[roleKey] = { userId: tokens[roleKey].userId, jwt: sel.data.accessToken };
  }

  // Tạo 320 kênh PRIVATE + 180 không gian Wiki RESTRICTED = 500 tài nguyên phân quyền hạt mịn.
  // Mỗi MEMBER mặc định đã có 5 scope cấp workspace (user:<id>, public_channels, workspace_spaces, workspace_docs, members_directory)
  // + 1 kênh #general mặc định nếu tham gia = cần cộng chính xác 95 / 295 / 495 scope riêng để tổng = đúng 100 / 300 / 500!
  const chList = await apiJson(apiBase, ownerJwt, "GET", `/api/v1/workspaces/${wsId}/channels`);
  const generalChId = chList.data.channels.find((c) => c.name === "general").id;

  const privChannels = [];
  for (let i = 1; i <= 320; i++) {
    privChannels.push({
      id: detUuid("8100", i),
      workspace_id: wsId,
      type: "PRIVATE",
      name: `priv-scope-${i}`,
    });
  }
  const restSpaces = [];
  for (let i = 1; i <= 180; i++) {
    restSpaces.push({
      id: detUuid("8200", i),
      workspace_id: wsId,
      slug: `rest-space-${i}`,
      name: `Restricted Space ${i}`,
      description: "",
      acl_mode: "RESTRICTED",
      verify_interval_days: 30,
      created_by: ownerInfo.userId,
    });
  }
  const openSpaceId = detUuid("8201", 1);
  await ownerPool.query(
    `INSERT INTO wiki_spaces (id, workspace_id, slug, name, description, acl_mode, verify_interval_days, created_by)
     VALUES ($1, $2, 'open-bench-wiki', 'Open Bench Wiki', '', 'WORKSPACE', 30, $3)`,
    [openSpaceId, wsId, ownerInfo.userId],
  );

  await batchInsert(
    ownerPool,
    "channels",
    ["id", "workspace_id", "type", "name"],
    privChannels,
    (r) => [r.id, r.workspace_id, r.type, r.name],
  );
  await batchInsert(
    ownerPool,
    "channel_sequences",
    ["channel_id", "workspace_id", "last_seq"],
    privChannels,
    (r) => [r.id, r.workspace_id, 0],
  );
  await batchInsert(
    ownerPool,
    "wiki_spaces",
    ["id", "workspace_id", "slug", "name", "description", "acl_mode", "verify_interval_days", "created_by"],
    restSpaces,
    (r) => [r.id, r.workspace_id, r.slug, r.name, r.description, r.acl_mode, r.verify_interval_days, r.created_by],
  );

  // Gán chính xác 95 / 295 / 495 scope riêng (5 workspace base scopes + N = 100 / 300 / 500)
  const scopeTargets = [
    { user: joined.u100, extraCount: 95 },
    { user: joined.u300, extraCount: 295 },
    { user: joined.u500, extraCount: 495 },
  ];
  const chMemberRows = [];
  const spMemberRows = [];
  for (const st of scopeTargets) {
    const chTake = Math.min(320, st.extraCount);
    const spTake = Math.max(0, st.extraCount - chTake);
    for (let i = 0; i < chTake; i++) {
      chMemberRows.push({
        workspace_id: wsId,
        channel_id: privChannels[i].id,
        user_id: st.user.userId,
        role: "MEMBER",
      });
    }
    for (let i = 0; i < spTake; i++) {
      spMemberRows.push({
        workspace_id: wsId,
        space_id: restSpaces[i].id,
        user_id: st.user.userId,
        role: "VIEWER",
      });
    }
  }
  await batchInsert(
    ownerPool,
    "channel_members",
    ["workspace_id", "channel_id", "user_id", "role"],
    chMemberRows,
    (r) => [r.workspace_id, r.channel_id, r.user_id, r.role],
  );
  if (spMemberRows.length > 0) {
    await batchInsert(
      ownerPool,
      "wiki_space_members",
      ["workspace_id", "space_id", "user_id", "role"],
      spMemberRows,
      (r) => [r.workspace_id, r.space_id, r.user_id, r.role],
    );
  }

  return {
    wsId,
    generalChId,
    openSpaceId,
    privChannels,
    restSpaces,
    owner: { userId: ownerInfo.userId, jwt: ownerJwt },
    u100: joined.u100,
    u300: joined.u300,
    u500: joined.u500,
  };
}

async function seedCorpusCount(ownerPool, ctx, targetCount) {
  // Tạm tắt trigger search_outbox khi bulk-seed để đo tốc độ `reindexSearchFromPostgres` chuẩn xác
  await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
  await ownerPool.query(`ALTER TABLE documents DISABLE TRIGGER trg_search_documents`);
  await ownerPool.query(`ALTER TABLE wiki_pages DISABLE TRIGGER trg_search_wiki_pages`);
  await ownerPool.query(`ALTER TABLE doc_snapshots DISABLE TRIGGER trg_search_doc_snapshots`);

  try {
    // Trừ đi 5 bản ghi nền (1 kênh #general + 320 kênh priv? Lưu ý: 321 channels + 4 members = 325 docs nền!)
    // Để tổng tài liệu lập chỉ mục trong Meilisearch ĐÚNG BẰNG `targetCount` (1.000 / 10.000 / 50.000):
    const baseFixedIndexed = 1 + ctx.privChannels.length + 4; // general + 320 privChannels + 4 active members = 325
    const remaining = Math.max(0, targetCount - baseFixedIndexed);
    const msgCount = Math.floor(remaining * 0.68);
    const wikiCount = Math.floor(remaining * 0.20);
    const docCount = remaining - msgCount - wikiCount;

    const msgRows = [];
    for (let i = 0; i < msgCount; i++) {
      const indDoc = i < 6 ? INDEPENDENT_VN_CORPUS_DOCS[i] : null;
      const isPub = i % 4 === 0 || indDoc !== null;
      const chId = isPub ? ctx.generalChId : ctx.privChannels[i % ctx.privChannels.length].id;
      const content = indDoc
        ? indDoc.content
        : `${VN_SUBJECTS[i % VN_SUBJECTS.length]} (bản tin #${i + 1}) ${VN_ACTIONS[i % VN_ACTIONS.length]}.`;
      msgRows.push({
        id: detUuid("8300", i + 1),
        workspace_id: ctx.wsId,
        channel_id: chId,
        seq: i + 1,
        client_message_id: detUuid("8350", i + 1),
        sender_id: ctx.owner.userId,
        content,
      });
    }

    const wikiDocs = [];
    const wikiPagesRows = [];
    const snapRows = [];
    for (let i = 0; i < wikiCount; i++) {
      const id = detUuid("8400", i + 1);
      const indWiki = i < 4 ? INDEPENDENT_VN_CORPUS_DOCS[6 + i] : null;
      const isOpen = i % 3 === 0 || indWiki !== null;
      const spaceId = isOpen ? ctx.openSpaceId : ctx.restSpaces[i % ctx.restSpaces.length].id;
      const title = indWiki
        ? indWiki.title
        : `Trang Wiki ${VN_SUBJECTS[(i + 3) % VN_SUBJECTS.length]} #${i + 1}`;
      const body = indWiki
        ? indWiki.content
        : `Hướng dẫn chi tiết: ${VN_ACTIONS[(i + 2) % VN_ACTIONS.length]} cho phân hệ ${i + 1}.`;
      wikiDocs.push({
        id,
        workspace_id: ctx.wsId,
        title,
        type: "WIKI_PAGE",
        owner_id: ctx.owner.userId,
        acl_mode: "INHERIT_SPACE",
        default_role: "VIEWER",
        snapshot_version: 1,
      });
      const pubIso = new Date().toISOString();
      const dueIso = new Date(Date.now() + 30 * 86400 * 1000).toISOString();
      wikiPagesRows.push({
        document_id: id,
        workspace_id: ctx.wsId,
        space_id: spaceId,
        status: "PUBLISHED",
        published_at: pubIso,
        verify_due_at: dueIso,
      });
      snapRows.push({
        workspace_id: ctx.wsId,
        document_id: id,
        snapshot_version: 1,
        state_blob: Buffer.alloc(0),
        plain_text_extract: body,
      });
    }

    const standaloneDocs = [];
    for (let i = 0; i < docCount; i++) {
      const id = detUuid("8500", i + 1);
      const indDoc = i < 2 ? INDEPENDENT_VN_CORPUS_DOCS[10 + i] : null;
      const title = indDoc
        ? indDoc.title
        : `Tài liệu ${VN_SUBJECTS[(i + 5) % VN_SUBJECTS.length]} #${i + 1}`;
      const body = indDoc
        ? indDoc.content
        : `Nội dung biên bản kỹ thuật: ${VN_ACTIONS[(i + 4) % VN_ACTIONS.length]} (mã số ${i + 1}).`;
      standaloneDocs.push({
        id,
        workspace_id: ctx.wsId,
        title,
        type: "STANDALONE",
        owner_id: ctx.owner.userId,
        acl_mode: "WORKSPACE",
        default_role: "VIEWER",
        snapshot_version: 1,
      });
      snapRows.push({
        workspace_id: ctx.wsId,
        document_id: id,
        snapshot_version: 1,
        state_blob: Buffer.alloc(0),
        plain_text_extract: body,
      });
    }

    await batchInsert(
      ownerPool,
      "messages",
      ["id", "workspace_id", "channel_id", "seq", "client_message_id", "sender_id", "content"],
      msgRows,
      (r) => [r.id, r.workspace_id, r.channel_id, r.seq, r.client_message_id, r.sender_id, r.content],
    );
    await ownerPool.query(
      `UPDATE channel_sequences SET last_seq = $1 WHERE workspace_id = $2 AND channel_id = $3`,
      [msgCount + 10, ctx.wsId, ctx.generalChId],
    );

    const allDocs = [...wikiDocs, ...standaloneDocs];
    await batchInsert(
      ownerPool,
      "documents",
      ["id", "workspace_id", "title", "type", "owner_id", "acl_mode", "default_role", "snapshot_version"],
      allDocs,
      (r) => [r.id, r.workspace_id, r.title, r.type, r.owner_id, r.acl_mode, r.default_role, r.snapshot_version],
    );
    await batchInsert(
      ownerPool,
      "wiki_pages",
      ["document_id", "workspace_id", "space_id", "status", "published_at", "verify_due_at"],
      wikiPagesRows,
      (r) => [r.document_id, r.workspace_id, r.space_id, r.status, r.published_at, r.verify_due_at],
    );
    await batchInsert(
      ownerPool,
      "doc_snapshots",
      ["workspace_id", "document_id", "snapshot_version", "state_blob", "plain_text_extract"],
      snapRows,
      (r) => [r.workspace_id, r.document_id, r.snapshot_version, r.state_blob, r.plain_text_extract],
    );
    await ownerPool.query("ANALYZE");
  } finally {
    await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
    await ownerPool.query(`ALTER TABLE documents ENABLE TRIGGER trg_search_documents`);
    await ownerPool.query(`ALTER TABLE wiki_pages ENABLE TRIGGER trg_search_wiki_pages`);
    await ownerPool.query(`ALTER TABLE doc_snapshots ENABLE TRIGGER trg_search_doc_snapshots`);
  }
}

async function runHttpSearchQueries(apiBase, wsId, jwt, queries, sqlModeHeader) {
  const headers = sqlModeHeader ? { "x-bench-sql-mode": sqlModeHeader } : {};
  // Warm-up 5 queries
  for (let w = 0; w < 5; w++) {
    await apiJson(
      apiBase,
      jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/search?q=${encodeURIComponent(queries[w % queries.length])}&limit=20`,
      undefined,
      headers,
    );
  }
  const samples = [];
  for (const q of queries) {
    const t0 = performance.now();
    const res = await apiJson(
      apiBase,
      jwt,
      "GET",
      `/api/v1/workspaces/${wsId}/search?q=${encodeURIComponent(q)}&limit=20`,
      undefined,
      headers,
    );
    const dt = performance.now() - t0;
    if (res.status !== 200) {
      throw new Error(`Search benchmark HTTP ${res.status} for q="${q}"`);
    }
    samples.push(dt);
  }
  return samples;
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  const targetIdx = args.indexOf("--target-count");
  const targetCount = targetIdx >= 0 ? Number(args[targetIdx + 1]) : 50000;
  const roundIdx = args.indexOf("--round");
  const round = roundIdx >= 0 ? Number(args[roundIdx + 1]) : 1;

  const pgHost = process.env.PG_HOST ?? "postgres";
  const pgPort = Number(process.env.PG_PORT ?? 5432);
  const pgDb = process.env.PG_DB ?? "nexushub";
  const apiBase = process.env.BENCH_API_ORIGIN ?? "http://api:3100";
  const meiliUrl = process.env.MEILI_URL ?? "http://meilisearch:7700";
  const indexerKey = process.env.MEILI_INDEXER_KEY;

  const ownerPool = new Pool({
    connectionString: `postgres://${process.env.PG_OWNER_USER}:${encodeURIComponent(process.env.PG_OWNER_PASS)}@${pgHost}:${pgPort}/${pgDb}`,
    max: 6,
  });
  const searchIndexerPool = new Pool({
    connectionString: `postgres://search_indexer_user:${encodeURIComponent(process.env.PG_SEARCH_INDEXER_PASS)}@${pgHost}:${pgPort}/${pgDb}`,
    max: 6,
  });
  const meiliClient = new MeiliHttpClient(meiliUrl, indexerKey, 60_000);

  try {
    if (mode === "hot-channel-write-impact") {
      // Dọn sạch workspace & index cũ
      await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
      await ownerPool.query(`ALTER TABLE documents DISABLE TRIGGER trg_search_documents`);
      await ownerPool.query(`ALTER TABLE wiki_pages DISABLE TRIGGER trg_search_wiki_pages`);
      await ownerPool.query(`ALTER TABLE channels DISABLE TRIGGER trg_search_channels`);
      await ownerPool.query(
        `ALTER TABLE workspace_memberships DISABLE TRIGGER trg_search_memberships`,
      );
      await ownerPool.query(`DELETE FROM search_outbox_events`);
      await ownerPool.query(`DELETE FROM search_index_state`);
      await ownerPool.query(`DELETE FROM wiki_pages`);
      await ownerPool.query(`DELETE FROM documents`);
      await ownerPool.query(`DELETE FROM workspaces`);
      await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
      await ownerPool.query(`ALTER TABLE documents ENABLE TRIGGER trg_search_documents`);
      await ownerPool.query(`ALTER TABLE wiki_pages ENABLE TRIGGER trg_search_wiki_pages`);
      await ownerPool.query(`ALTER TABLE channels ENABLE TRIGGER trg_search_channels`);
      await ownerPool.query(
        `ALTER TABLE workspace_memberships ENABLE TRIGGER trg_search_memberships`,
      );

      const delIdxRes = await fetch(`${meiliUrl}/indexes/nexushub_search`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${indexerKey}` },
      });
      if (delIdxRes.ok) {
        const taskInfo = await delIdxRes.json();
        if (taskInfo?.taskUid !== undefined) {
          await meiliClient.waitForTask(taskInfo.taskUid, 60_000);
        }
      }
      await meiliClient.ensureIndexSettings("nexushub_search");

      const tag = `hc-r${round}-${Date.now().toString(36)}`;
      const pass = "hot_channel_strong_pass_2026";

      const registerAndGetPreauth = async (email, displayName) => {
        const reg = await fetch(`${apiBase}/api/v1/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password: pass, displayName }),
        });
        if (!reg.ok) {
          throw new Error(`Register ${email} failed: ${reg.status} ${await reg.text()}`);
        }
        return reg.json();
      };

      const ownerReg = await registerAndGetPreauth(`hc-owner-${tag}@nexushub.local`, "HC Owner");
      const wsRes = await apiJson(apiBase, ownerReg.accessToken, "POST", "/api/v1/workspaces", {
        name: `Hot Channel WS R${round}`,
        slug: `hc-ws-${tag}`,
      });
      if (wsRes.status !== 201 || !wsRes.data?.workspace?.id) {
        throw new Error(`Create workspace failed (${wsRes.status}): ${JSON.stringify(wsRes.data)}`);
      }
      const wsId = wsRes.data.workspace.id;
      const ownerJwt = wsRes.data.accessToken;
      const chList = await apiJson(apiBase, ownerJwt, "GET", `/api/v1/workspaces/${wsId}/channels`);
      if (chList.status !== 200 || !Array.isArray(chList.data?.channels) || chList.data.channels.length === 0) {
        throw new Error(`List channels failed (${chList.status}): ${JSON.stringify(chList.data)}`);
      }
      const generalChId = chList.data.channels[0].id;

      // Tạo 20 người gửi đồng thời cho kênh nóng qua đúng luồng invite/accept
      const senders = [{ jwt: ownerJwt, email: `hc-owner-${tag}@nexushub.local` }];
      for (let s = 1; s < 20; s++) {
        const reg = await registerAndGetPreauth(
          `hc-sender-${s}-${tag}@nexushub.local`,
          `HC Sender ${s}`,
        );
        const inv = await apiJson(apiBase, ownerJwt, "POST", `/api/v1/workspaces/${wsId}/invites`, {
          role: "MEMBER",
        });
        await apiJson(apiBase, reg.accessToken, "POST", "/api/v1/invites/accept", {
          token: inv.data.token,
        });
        const sel = await apiJson(
          apiBase,
          reg.accessToken,
          "POST",
          "/api/v1/auth/select-workspace",
          { workspaceId: wsId },
        );
        senders.push({ jwt: sel.data.accessToken, email: `hc-sender-${s}-${tag}@nexushub.local` });
      }

      const sendOneMsg = async (jwt, content) => {
        const t0 = performance.now();
        const res = await apiJson(
          apiBase,
          jwt,
          "POST",
          `/api/v1/workspaces/${wsId}/channels/${generalChId}/messages`,
          {
            content,
            clientMessageId: crypto.randomUUID(),
          },
        );
        const dt = performance.now() - t0;
        if (res.status !== 201) {
          throw new Error(`sendMessage failed HTTP ${res.status}: ${JSON.stringify(res.data)}`);
        }
        return dt;
      };

      const waitOutboxDrain = async (timeoutMs = 120_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const r = await ownerPool.query(
            `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'PENDING'`,
          );
          if ((r.rows[0]?.c ?? 0) === 0) return;
          await new Promise((res) => setTimeout(res, 60));
        }
        throw new Error("Timed out waiting for search_outbox_events to drain");
      };

      // --- A. TẢI THƯỜNG (1 người gửi × 120 tin tuần tự) ---
      await waitOutboxDrain();
      await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
      const normalBeforeRaw = [];
      const tNormB0 = performance.now();
      for (let i = 0; i < 120; i++) {
        normalBeforeRaw.push(await sendOneMsg(ownerJwt, `Tai thuong truoc trigger ${round}-${i}`));
      }
      const normalBeforeMs = performance.now() - tNormB0;

      await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
      let peakQueueNormal = 0;
      let samplingNormal = true;
      const normalSampler = (async () => {
        while (samplingNormal) {
          const r = await ownerPool.query(
            `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'PENDING'`,
          );
          peakQueueNormal = Math.max(peakQueueNormal, r.rows[0]?.c ?? 0);
          await new Promise((res) => setTimeout(res, 60));
        }
      })();

      const normalAfterRaw = [];
      const normalSyncLagRaw = [];
      const tNormA0 = performance.now();
      for (let i = 0; i < 120; i++) {
        const isProbe = i % 5 === 0 && normalSyncLagRaw.length < 20;
        const probeToken = isProbe ? `normlag_${round}_${i}_${crypto.randomBytes(3).toString("hex")}` : null;
        const tWriteStart = performance.now();
        normalAfterRaw.push(
          await sendOneMsg(
            ownerJwt,
            probeToken
              ? `Tin nhan do do tre tai thuong ${probeToken}`
              : `Tai thuong sau trigger ${round}-${i}`,
          ),
        );
        if (probeToken) {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            const sRes = await apiJson(
              apiBase,
              ownerJwt,
              "GET",
              `/api/v1/workspaces/${wsId}/search?q=${encodeURIComponent(probeToken)}&type=MESSAGE&limit=5`,
            );
            if ((sRes.data.items ?? []).length > 0) {
              normalSyncLagRaw.push(performance.now() - tWriteStart);
              break;
            }
            await new Promise((res) => setTimeout(res, 25));
          }
        }
      }
      const normalAfterMs = performance.now() - tNormA0;
      await waitOutboxDrain();
      samplingNormal = false;
      await normalSampler;

      // --- B. KÊNH NÓNG (20 người gửi × 100 tin = 2.000 tin đồng thời trên 1 kênh) ---
      await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
      const hotBeforeRaw = [];
      const tHotB0 = performance.now();
      await Promise.all(
        senders.map(async (s, sIdx) => {
          for (let m = 0; m < 100; m++) {
            const dt = await sendOneMsg(s.jwt, `Kenh nong truoc trigger r${round} s${sIdx} m${m}`);
            hotBeforeRaw.push(dt);
          }
        }),
      );
      const hotBeforeTotalMs = performance.now() - tHotB0;

      await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
      let peakQueueHot = 0;
      let samplingHot = true;
      const hotQueueSamples = [];
      const hotSampler = (async () => {
        while (samplingHot) {
          const r = await ownerPool.query(
            `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'PENDING'`,
          );
          const qLen = r.rows[0]?.c ?? 0;
          peakQueueHot = Math.max(peakQueueHot, qLen);
          hotQueueSamples.push(qLen);
          await new Promise((res) => setTimeout(res, 80));
        }
      })();

      const hotAfterRaw = [];
      const hotProbeTokens = [];
      const tHotA0 = performance.now();
      await Promise.all(
        senders.map(async (s, sIdx) => {
          for (let m = 0; m < 100; m++) {
            // Lấy 20 tin mốc rải đều (mỗi sender gửi 1 tin mốc ở tin thứ 50) để đo độ trễ searchable giữa bão tải
            const isProbe = m === 50;
            const probeToken = isProbe
              ? `hotlag_${round}_${sIdx}_${crypto.randomBytes(3).toString("hex")}`
              : null;
            const tSent = performance.now();
            const dt = await sendOneMsg(
              s.jwt,
              probeToken
                ? `Kenh nong sau trigger ${probeToken}`
                : `Kenh nong sau trigger r${round} s${sIdx} m${m}`,
            );
            hotAfterRaw.push(dt);
            if (probeToken) {
              hotProbeTokens.push({ token: probeToken, sentAt: tSent });
            }
          }
        }),
      );
      const hotAfterWriteMs = performance.now() - tHotA0;

      // Chờ Worker lập chỉ mục xử lý hết 2.000 sự kiện & đo độ trễ tìm thấy các tin mốc
      const hotSyncLagRaw = [];
      await Promise.all(
        hotProbeTokens.map(async (p) => {
          const deadline = Date.now() + 60_000;
          while (Date.now() < deadline) {
            const sRes = await apiJson(
              apiBase,
              ownerJwt,
              "GET",
              `/api/v1/workspaces/${wsId}/search?q=${encodeURIComponent(p.token)}&type=MESSAGE&limit=5`,
            );
            if ((sRes.data.items ?? []).length > 0) {
              hotSyncLagRaw.push(performance.now() - p.sentAt);
              return;
            }
            await new Promise((res) => setTimeout(res, 60));
          }
        }),
      );
      await waitOutboxDrain();
      const hotDrainTotalMs = performance.now() - tHotA0;
      samplingHot = false;
      await hotSampler;

      // Xác minh Prometheus /metrics của Worker có xuất đủ metric search_outbox
      const workerMetricsText = await (await fetch("http://worker:3102/metrics")).text();
      const metricsPresent = {
        pendingGauge: workerMetricsText.includes("nexushub_search_outbox_pending_count"),
        oldestAgeGauge: workerMetricsText.includes("nexushub_search_outbox_oldest_age_seconds"),
        dlqGauge: workerMetricsText.includes("nexushub_search_outbox_dlq_count"),
        indexedTotalCounter: workerMetricsText.includes("nexushub_search_outbox_indexed_total"),
        lagWarningsCounter: workerMetricsText.includes("nexushub_search_outbox_lag_warnings_total"),
      };

      console.log(
        JSON.stringify({
          round,
          normalLoad: {
            before: {
              ...summarize(normalBeforeRaw),
              throughputMsgPerSec: Number((120 / (normalBeforeMs / 1000)).toFixed(1)),
              raw: normalBeforeRaw,
            },
            after: {
              ...summarize(normalAfterRaw),
              throughputMsgPerSec: Number((120 / (normalAfterMs / 1000)).toFixed(1)),
              raw: normalAfterRaw,
            },
            syncLagMs: summarize(normalSyncLagRaw),
            rawSyncLag: normalSyncLagRaw,
            peakQueueDepth: peakQueueNormal,
          },
          hotChannel20x100: {
            before: {
              ...summarize(hotBeforeRaw),
              throughputMsgPerSec: Number((2000 / (hotBeforeTotalMs / 1000)).toFixed(1)),
              totalWriteMs: Number(hotBeforeTotalMs.toFixed(1)),
              raw: hotBeforeRaw,
            },
            after: {
              ...summarize(hotAfterRaw),
              throughputMsgPerSec: Number((2000 / (hotAfterWriteMs / 1000)).toFixed(1)),
              totalWriteMs: Number(hotAfterWriteMs.toFixed(1)),
              raw: hotAfterRaw,
            },
            syncLagMs: summarize(hotSyncLagRaw),
            rawSyncLag: hotSyncLagRaw,
            peakQueueDepth: peakQueueHot,
            drainTotalMs: Number(hotDrainTotalMs.toFixed(1)),
            indexerEffectiveThroughputEventsPerSec: Number(
              (2000 / (hotDrainTotalMs / 1000)).toFixed(1),
            ),
          },
          workerPrometheusMetricsPresent: metricsPresent,
        }),
      );
      return;
    }

    if (mode === "multi-channel-indexer-scaling") {
      await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
      await ownerPool.query(`ALTER TABLE documents DISABLE TRIGGER trg_search_documents`);
      await ownerPool.query(`ALTER TABLE wiki_pages DISABLE TRIGGER trg_search_wiki_pages`);
      await ownerPool.query(`ALTER TABLE channels DISABLE TRIGGER trg_search_channels`);
      await ownerPool.query(
        `ALTER TABLE workspace_memberships DISABLE TRIGGER trg_search_memberships`,
      );
      await ownerPool.query(`DELETE FROM search_outbox_events`);
      await ownerPool.query(`DELETE FROM search_index_state`);
      await ownerPool.query(`DELETE FROM wiki_pages`);
      await ownerPool.query(`DELETE FROM documents`);
      await ownerPool.query(`DELETE FROM workspaces`);
      await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
      await ownerPool.query(`ALTER TABLE documents ENABLE TRIGGER trg_search_documents`);
      await ownerPool.query(`ALTER TABLE wiki_pages ENABLE TRIGGER trg_search_wiki_pages`);
      await ownerPool.query(`ALTER TABLE channels ENABLE TRIGGER trg_search_channels`);
      await ownerPool.query(
        `ALTER TABLE workspace_memberships ENABLE TRIGGER trg_search_memberships`,
      );

      const delIdxRes = await fetch(`${meiliUrl}/indexes/nexushub_search`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${indexerKey}` },
      });
      if (delIdxRes.ok) {
        const taskInfo = await delIdxRes.json();
        if (taskInfo?.taskUid !== undefined) {
          await meiliClient.waitForTask(taskInfo.taskUid, 60_000);
        }
      }
      await meiliClient.ensureIndexSettings("nexushub_search");

      const workersArgIdx = args.indexOf("--workers");
      const workersLabel = workersArgIdx >= 0 ? Number(args[workersArgIdx + 1]) : 1;
      const tag = `mc-w${workersLabel}-r${round}-${Date.now().toString(36)}`;
      const pass = "multi_ch_indexer_strong_pass_2026";

      const regOwner = await fetch(`${apiBase}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: `mc-owner-${tag}@nexushub.local`,
          password: pass,
          displayName: "MC Owner",
        }),
      }).then((r) => r.json());
      const wsRes = await apiJson(apiBase, regOwner.accessToken, "POST", "/api/v1/workspaces", {
        name: `MultiCh Scale W${workersLabel} R${round}`,
        slug: `mc-ws-${tag}`,
      });
      const wsId = wsRes.data.workspace.id;
      const ownerJwt = wsRes.data.accessToken;

      const channelIds = [];
      for (let c = 0; c < 10; c++) {
        const ch = await apiJson(apiBase, ownerJwt, "POST", `/api/v1/workspaces/${wsId}/channels`, {
          name: `scale-ch-${c}`,
          type: "PUBLIC",
        });
        if (ch.status !== 201) {
          throw new Error(`Failed creating channel ${c}: ${ch.status}`);
        }
        channelIds.push(ch.data.id);
      }

      const senders = [{ jwt: ownerJwt }];
      for (let s = 1; s < 20; s++) {
        const reg = await fetch(`${apiBase}/api/v1/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: `mc-sender-${s}-${tag}@nexushub.local`,
            password: pass,
            displayName: `MC Sender ${s}`,
          }),
        }).then((r) => r.json());
        const inv = await apiJson(apiBase, ownerJwt, "POST", `/api/v1/workspaces/${wsId}/invites`, {
          role: "MEMBER",
        });
        await apiJson(apiBase, reg.accessToken, "POST", "/api/v1/invites/accept", {
          token: inv.data.token,
        });
        const sel = await apiJson(
          apiBase,
          reg.accessToken,
          "POST",
          "/api/v1/auth/select-workspace",
          { workspaceId: wsId },
        );
        const chIdToJoin = channelIds[s % channelIds.length];
        const joinRes = await apiJson(
          apiBase,
          sel.data.accessToken,
          "POST",
          `/api/v1/workspaces/${wsId}/channels/${chIdToJoin}/join`,
          {},
        );
        if (joinRes.status !== 200 && joinRes.status !== 201) {
          throw new Error(`Failed joining channel ${chIdToJoin}: ${joinRes.status}`);
        }
        senders.push({ jwt: sel.data.accessToken });
      }

      // Chờ xả sạch các sự kiện tạo kênh/thành viên trước khi đo bão đa kênh 10 kênh x 200 tin = 2.000 tin
      const waitOutboxDrain = async (timeoutMs = 120_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const r = await ownerPool.query(
            `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'PENDING'`,
          );
          if ((r.rows[0]?.c ?? 0) === 0) return;
          await new Promise((res) => setTimeout(res, 50));
        }
        throw new Error("Timed out waiting for multi-channel search_outbox_events to drain");
      };
      await waitOutboxDrain();

      let peakQueueDepth = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          const r = await ownerPool.query(
            `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'PENDING'`,
          );
          peakQueueDepth = Math.max(peakQueueDepth, r.rows[0]?.c ?? 0);
          await new Promise((res) => setTimeout(res, 60));
        }
      })();

      const writeLatencies = [];
      const probeTokens = [];
      const tStart = performance.now();
      await Promise.all(
        senders.map(async (s, sIdx) => {
          const chId = channelIds[sIdx % channelIds.length];
          for (let m = 0; m < 100; m++) {
            const isProbe = m === 50;
            const token = isProbe
              ? `mcscale_${workersLabel}_${round}_${sIdx}_${crypto.randomBytes(3).toString("hex")}`
              : null;
            const sentAt = performance.now();
            const r = await apiJson(
              apiBase,
              s.jwt,
              "POST",
              `/api/v1/workspaces/${wsId}/channels/${chId}/messages`,
              {
                content: token
                  ? `Multi channel scale probe ${token}`
                  : `Multi channel write burst w${workersLabel} r${round} s${sIdx} m${m}`,
                clientMessageId: crypto.randomUUID(),
              },
            );
            const dt = performance.now() - sentAt;
            if (r.status !== 201) {
              throw new Error(`Multi-ch sendMessage failed HTTP ${r.status}`);
            }
            writeLatencies.push(dt);
            if (token) {
              probeTokens.push({ token, sentAt });
            }
          }
        }),
      );
      const writePhaseMs = performance.now() - tStart;

      const syncLagRaw = [];
      await Promise.all(
        probeTokens.map(async (p) => {
          const deadline = Date.now() + 60_000;
          while (Date.now() < deadline) {
            const sr = await apiJson(
              apiBase,
              ownerJwt,
              "GET",
              `/api/v1/workspaces/${wsId}/search?q=${encodeURIComponent(p.token)}&type=MESSAGE&limit=5`,
            );
            if ((sr.data.items ?? []).length > 0) {
              syncLagRaw.push(performance.now() - p.sentAt);
              return;
            }
            await new Promise((res) => setTimeout(res, 50));
          }
        }),
      );
      await waitOutboxDrain();
      const totalDrainMs = performance.now() - tStart;
      sampling = false;
      await sampler;

      const dlqRes = await ownerPool.query(
        `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'DLQ'`,
      );
      const indexedDoneRes = await ownerPool.query(
        `SELECT COUNT(*)::int AS c FROM search_outbox_events WHERE status = 'DONE' AND entity_type = 'MESSAGE'`,
      );

      console.log(
        JSON.stringify({
          round,
          workers: workersLabel,
          totalMessages: 2000,
          writePhaseMs: Number(writePhaseMs.toFixed(1)),
          writeBurstMsgPerSec: Number((2000 / (writePhaseMs / 1000)).toFixed(1)),
          writeLatencyMs: summarize(writeLatencies),
          drainTotalMs: Number(totalDrainMs.toFixed(1)),
          indexerEffectiveEventsPerSec: Number((2000 / (totalDrainMs / 1000)).toFixed(1)),
          peakQueueDepth,
          syncLagMs: summarize(syncLagRaw),
          rawSyncLag: syncLagRaw,
          dlqCount: dlqRes.rows[0]?.c ?? 0,
          indexedMessagesDone: indexedDoneRes.rows[0]?.c ?? 0,
        }),
      );
      return;
    }

    if (mode === "meili-ablation-50k") {
      const delIdxRes = await fetch(`${meiliUrl}/indexes/nexushub_search`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${indexerKey}` },
      });
      if (delIdxRes.ok) {
        const taskInfo = await delIdxRes.json();
        if (taskInfo?.taskUid !== undefined) {
          await meiliClient.waitForTask(taskInfo.taskUid, 60_000);
        }
      }

      const ctx = await ensureBenchUsersAndWorkspace(ownerPool, apiBase, round, 50000);
      await seedCorpusCount(ownerPool, ctx, 50000);
      const reindexStart = performance.now();
      const reindexStats = await reindexSearchFromPostgres({
        searchIndexerPool,
        meiliClient,
      });
      const reindexMs = Number((performance.now() - reindexStart).toFixed(2));

      const searchKey = process.env.MEILI_SEARCH_KEY;
      const searchKeyUid = process.env.MEILI_SEARCH_KEY_UID;
      if (!searchKey || !searchKeyUid) {
        throw new Error("Missing MEILI_SEARCH_KEY or MEILI_SEARCH_KEY_UID in bench-driver");
      }
      const searchClient = new MeiliHttpClient(meiliUrl, searchKey, 30_000);
      const buildScopeTokens = (userId, extraCount) => {
        const tokens = [
          `user:${userId}`,
          `ws:${ctx.wsId}:public_channels`,
          `ws:${ctx.wsId}:workspace_spaces`,
          `ws:${ctx.wsId}:workspace_docs`,
          `ws:${ctx.wsId}:members_directory`,
        ];
        const chTake = Math.min(320, extraCount);
        const spTake = Math.max(0, extraCount - chTake);
        for (let i = 0; i < chTake; i++) tokens.push(`ch:${ctx.privChannels[i].id}`);
        for (let i = 0; i < spTake; i++) tokens.push(`sp:${ctx.restSpaces[i].id}`);
        return tokens;
      };
      const filter500 = `workspace_id = "${ctx.wsId}" AND acl_tokens IN [${buildScopeTokens(ctx.u500.userId, 495).map((t) => `"${t}"`).join(", ")}]`;
      const filter100 = `workspace_id = "${ctx.wsId}" AND acl_tokens IN [${buildScopeTokens(ctx.u100.userId, 95).map((t) => `"${t}"`).join(", ")}]`;

      const freshTenantToken = () =>
        createMeiliWorkspaceTenantToken({
          searchKey,
          searchKeyUid,
          workspaceId: ctx.wsId,
          indexUid: "nexushub_search",
          ttlSeconds: 120,
        });

      const runVariant = async (variantName, queriesList, filterExpr, makeReq, options = {}) => {
        const concurrency = options.concurrency ?? 1;
        const useDirectKey = options.directKey ?? false;
        const durations = [];
        const processingTimes = [];
        const byteSizes = [];

        // Warmup 6 queries
        for (let w = 0; w < 6; w++) {
          const bearer = useDirectKey ? undefined : freshTenantToken();
          await searchClient.search(
            makeReq(queriesList[w % queriesList.length].replace(/đ/g, "d").replace(/Đ/g, "D"), filterExpr),
            { bearerTokenOverride: bearer },
          );
        }

        if (concurrency <= 1) {
          for (const rawQ of queriesList) {
            const q = rawQ.replace(/đ/g, "d").replace(/Đ/g, "D");
            const t0 = performance.now();
            const bearer = useDirectKey ? undefined : freshTenantToken();
            const res = await searchClient.search(makeReq(q, filterExpr), {
              bearerTokenOverride: bearer,
            });
            durations.push(performance.now() - t0);
            processingTimes.push(res.processingTimeMs ?? 0);
            byteSizes.push(Buffer.byteLength(JSON.stringify(res), "utf8"));
          }
        } else {
          let cursor = 0;
          const workerTask = async () => {
            while (cursor < queriesList.length) {
              const idx = cursor++;
              const q = queriesList[idx].replace(/đ/g, "d").replace(/Đ/g, "D");
              const t0 = performance.now();
              const bearer = useDirectKey ? undefined : freshTenantToken();
              const res = await searchClient.search(makeReq(q, filterExpr), {
                bearerTokenOverride: bearer,
              });
              durations.push(performance.now() - t0);
              processingTimes.push(res.processingTimeMs ?? 0);
              byteSizes.push(Buffer.byteLength(JSON.stringify(res), "utf8"));
            }
          };
          await Promise.all(Array.from({ length: concurrency }, () => workerTask()));
        }

        const avgBytes = Math.round(byteSizes.reduce((s, x) => s + x, 0) / Math.max(1, byteSizes.length));
        return {
          variantName,
          concurrency,
          queriesCount: queriesList.length,
          httpMs: summarize(durations),
          meiliProcessingMs: summarize(processingTimes),
          avgResponseBytes: avgBytes,
          rawHttpMs: durations,
          rawProcessingMs: processingTimes,
        };
      };

      const hlOpen = "__NH_HL_O_bench0123456__";
      const hlClose = "__NH_HL_C_bench0123456__";

      const variants = {};
      // A0: GD5 Baseline (highlight title+content + crop content@36 + all attrs + tenant token)
      variants.A0_gd5_baseline_500 = await runVariant(
        "A0_gd5_baseline_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
      );
      // A1: Tắt crop (giữ highlight + tenant token)
      variants.A1_no_crop_500 = await runVariant(
        "A1_no_crop_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
        }),
      );
      // A2: Tắt crop + rút gọn attributesToRetrieve (bỏ title_folded, content_folded, acl_tokens...)
      variants.A2_no_crop_slim_attrs_500 = await runVariant(
        "A2_no_crop_slim_attrs_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToRetrieve: ["id", "entity_id", "kind", "title", "content"],
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
        }),
      );
      // A3: Chỉ highlight title (tắt crop & tắt highlight content, giữ slim attrs)
      variants.A3_title_hl_only_slim_500 = await runVariant(
        "A3_title_hl_only_slim_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToRetrieve: ["id", "entity_id", "kind", "title", "content"],
          attributesToHighlight: ["title"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
        }),
      );
      // A4: Tắt cả highlight & crop trong Meilisearch + chỉ lấy ["id", "entity_id", "kind", "content"]
      variants.A4_no_hl_no_crop_slim_500 = await runVariant(
        "A4_no_hl_no_crop_slim_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToRetrieve: ["id", "entity_id", "kind", "content"],
        }),
      );
      // A5: Tắt highlight & crop + chỉ lấy ID tối thiểu (kiểm chi phí serialize content)
      variants.A5_id_only_minimal_500 = await runVariant(
        "A5_id_only_minimal_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToRetrieve: ["id", "entity_id", "kind"],
        }),
      );
      // A6: So Tenant Token HS256 vs MEILI_SEARCH_KEY tĩnh trực tiếp
      variants.A6_direct_search_key_500 = await runVariant(
        "A6_direct_search_key_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
        { directKey: true },
      );
      // A7: Tách 20 câu selectivity cao (IND-01..20: 1-3 hits) vs 40 câu lặp từ corpus (VN_SUBJECTS/ACTIONS: hàng nghìn hits)
      variants.A7_selective_20_queries_500 = await runVariant(
        "A7_selective_20_queries_500",
        BENCH_QUERIES_60.slice(0, 20),
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
      );
      variants.A8_template_40_queries_500 = await runVariant(
        "A8_template_40_queries_500",
        BENCH_QUERIES_60.slice(20, 60),
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
      );
      // A9: 100 scopes baseline (đối chiếu ảnh hưởng độ dài filter)
      variants.A9_gd5_baseline_100 = await runVariant(
        "A9_gd5_baseline_100",
        BENCH_QUERIES_60,
        filter100,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
      );
      // A10 & A11: Ảnh hưởng tải đồng thời (concurrency = 4 và 8)
      variants.A10_concurrent_4_500 = await runVariant(
        "A10_concurrent_4_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
        { concurrency: 4 },
      );
      variants.A11_concurrent_8_500 = await runVariant(
        "A11_concurrent_8_500",
        BENCH_QUERIES_60,
        filter500,
        (q, filter) => ({
          q,
          filter,
          limit: 25,
          attributesToHighlight: ["title", "content"],
          highlightPreTag: hlOpen,
          highlightPostTag: hlClose,
          attributesToCrop: ["content"],
          cropLength: 36,
        }),
        { concurrency: 8 },
      );

      console.log(
        JSON.stringify({
          round,
          indexedCount: reindexStats.indexedCount,
          reindexMs,
          variants,
        }),
      );
      return;
    }

    if (mode === "meili-tcp-probe") {
      const delIdxRes = await fetch(`${meiliUrl}/indexes/nexushub_search`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${indexerKey}` },
      });
      if (delIdxRes.ok) {
        const taskInfo = await delIdxRes.json();
        if (taskInfo?.taskUid !== undefined) {
          await meiliClient.waitForTask(taskInfo.taskUid, 60_000);
        }
      }
      const ctx = await ensureBenchUsersAndWorkspace(ownerPool, apiBase, 1, 50000);
      await seedCorpusCount(ownerPool, ctx, 50000);
      await reindexSearchFromPostgres({ searchIndexerPool, meiliClient });

      const searchKey = process.env.MEILI_SEARCH_KEY;
      const searchKeyUid = process.env.MEILI_SEARCH_KEY_UID;
      const tokens = [
        `user:${ctx.u500.userId}`,
        `ws:${ctx.wsId}:public_channels`,
        `ws:${ctx.wsId}:workspace_spaces`,
        `ws:${ctx.wsId}:workspace_docs`,
        `ws:${ctx.wsId}:members_directory`,
        ...ctx.privChannels.slice(0, 320).map((c) => `ch:${c.id}`),
        ...ctx.restSpaces.slice(0, 175).map((s) => `sp:${s.id}`),
      ];
      const filter500 = `workspace_id = "${ctx.wsId}" AND acl_tokens IN [${tokens.map((t) => `"${t}"`).join(", ")}]`;
      const hlOpen = "__NH_HL_O_bench0123456__";
      const hlClose = "__NH_HL_C_bench0123456__";
      const meiliSearchClient = new MeiliHttpClient(meiliUrl, searchKey, 30_000);
      const keepAliveAgent = new http.Agent({ keepAlive: true, noDelay: true, maxSockets: 32 });
      const parsedMeiliUrl = new URL(meiliUrl);

      const nodeHttpSearch = (reqBody, token) =>
        new Promise((resolve, reject) => {
          const payloadBuf = Buffer.from(JSON.stringify(reqBody), "utf8");
          const req = http.request(
            {
              protocol: parsedMeiliUrl.protocol,
              hostname: parsedMeiliUrl.hostname,
              port: parsedMeiliUrl.port || 80,
              path: "/indexes/nexushub_search/search",
              method: "POST",
              agent: keepAliveAgent,
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "Content-Length": String(payloadBuf.byteLength),
                Authorization: `Bearer ${token}`,
              },
            },
            (res) => {
              const chunks = [];
              res.on("data", (c) => chunks.push(c));
              res.on("end", () => {
                const bodyStr = Buffer.concat(chunks).toString("utf8");
                resolve(JSON.parse(bodyStr));
              });
            },
          );
          req.setNoDelay(true);
          req.on("error", reject);
          req.end(payloadBuf);
        });

      const mkToken = () =>
        createMeiliWorkspaceTenantToken({
          searchKey,
          searchKeyUid,
          workspaceId: ctx.wsId,
          indexUid: "nexushub_search",
          ttlSeconds: 120,
        });

      const runProbe = async (name, fn) => {
        for (let w = 0; w < 6; w++) {
          await fn(BENCH_QUERIES_60[w].replace(/đ/g, "d").replace(/Đ/g, "D"));
        }
        const lat = [];
        const proc = [];
        for (const rawQ of BENCH_QUERIES_60) {
          const q = rawQ.replace(/đ/g, "d").replace(/Đ/g, "D");
          const t0 = performance.now();
          const res = await fn(q);
          lat.push(performance.now() - t0);
          proc.push(res.processingTimeMs ?? 0);
        }
        return { name, httpMs: summarize(lat), meiliProcessingMs: summarize(proc) };
      };

      const fetchBase = await runProbe("fetch_baseline", (q) =>
        meiliSearchClient.search(
          {
            q,
            filter: filter500,
            limit: 25,
            attributesToHighlight: ["title", "content"],
            highlightPreTag: hlOpen,
            highlightPostTag: hlClose,
            attributesToCrop: ["content"],
            cropLength: 36,
          },
          { bearerTokenOverride: mkToken() },
        ),
      );
      const httpNoDelayBase = await runProbe("node_http_keepalive_nodelay_base", (q) =>
        nodeHttpSearch(
          {
            q,
            filter: filter500,
            limit: 25,
            attributesToHighlight: ["title", "content"],
            highlightPreTag: hlOpen,
            highlightPostTag: hlClose,
            attributesToCrop: ["content"],
            cropLength: 36,
          },
          mkToken(),
        ),
      );
      const httpNoDelayNoCropSlim = await runProbe("node_http_nodelay_nocrop_slim", (q) =>
        nodeHttpSearch(
          {
            q,
            filter: filter500,
            limit: 25,
            attributesToRetrieve: ["id", "entity_id", "kind", "title", "content"],
            attributesToHighlight: ["title", "content"],
            highlightPreTag: hlOpen,
            highlightPostTag: hlClose,
          },
          mkToken(),
        ),
      );
      const httpNoDelayMinimal = await runProbe("node_http_nodelay_no_hl_minimal", (q) =>
        nodeHttpSearch(
          {
            q,
            filter: filter500,
            limit: 25,
            attributesToRetrieve: ["id", "entity_id", "kind"],
          },
          mkToken(),
        ),
      );
      keepAliveAgent.destroy();

      console.log(
        JSON.stringify({
          fetchBase,
          httpNoDelayBase,
          httpNoDelayNoCropSlim,
          httpNoDelayMinimal,
        }),
      );
      return;
    }

    if (mode === "phase-breakdown-50k") {
      const compareMeiliOpt = args.includes("--meili-opt-compare");
      const delIdxRes = await fetch(`${meiliUrl}/indexes/nexushub_search`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${indexerKey}` },
      });
      if (delIdxRes.ok) {
        const taskInfo = await delIdxRes.json();
        if (taskInfo?.taskUid !== undefined) {
          await meiliClient.waitForTask(taskInfo.taskUid, 60_000);
        }
      }

      const ctx = await ensureBenchUsersAndWorkspace(ownerPool, apiBase, round, 50000);
      await seedCorpusCount(ownerPool, ctx, 50000);
      const reindexStart = performance.now();
      const reindexStats = await reindexSearchFromPostgres({
        searchIndexerPool,
        meiliClient,
      });
      const reindexMs = Number((performance.now() - reindexStart).toFixed(2));

      const measureInterleaved = async (jwt) => {
        const initBucket = () => ({
          totalHttp: [],
          authAndHttpOverhead: [],
          rateLimit: [],
          scopeRead: [],
          meili: [],
          pgPostCheck: [],
          format: [],
          totalService: [],
          rawHitsSum: 0,
        });
        const before = initBucket();
        const after = initBucket();

        const runOne = async (q, batchMode, meiliMode, bucket) => {
          const t0 = performance.now();
          const res = await apiJson(
            apiBase,
            jwt,
            "GET",
            `/api/v1/workspaces/${ctx.wsId}/search?q=${encodeURIComponent(q)}&limit=20`,
            undefined,
            {
              "x-bench-sql-mode": "optimized",
              "x-bench-batch-mode": batchMode,
              "x-bench-meili-mode": meiliMode,
              "x-bench-timing": "true",
            },
          );
          const totalHttpMs = performance.now() - t0;
          if (res.status !== 200) {
            throw new Error(`Breakdown HTTP ${res.status} (${batchMode}/${meiliMode}) for q="${q}"`);
          }
          const timingRaw = res.headers.get("x-search-phase-ms");
          const timing = timingRaw ? JSON.parse(timingRaw) : null;
          bucket.totalHttp.push(totalHttpMs);
          if (timing) {
            bucket.authAndHttpOverhead.push(Math.max(0, totalHttpMs - timing.totalServiceMs));
            bucket.rateLimit.push(timing.rateLimitMs);
            bucket.scopeRead.push(timing.scopeReadMs);
            bucket.meili.push(timing.meiliMs);
            bucket.pgPostCheck.push(timing.pgPostCheckMs);
            bucket.format.push(timing.formatMs);
            bucket.totalService.push(timing.totalServiceMs);
            bucket.rawHitsSum += timing.rawHitsCount ?? 0;
          }
        };

        const beforeBatch = compareMeiliOpt ? "adaptive" : "legacy_3x";
        const beforeMeili = compareMeiliOpt ? "legacy_fetch_crop" : "legacy_fetch_crop";
        const afterBatch = "adaptive";
        const afterMeili = "optimized_nodelay_slim";

        // Warmup 6 cặp truy vấn
        for (let w = 0; w < 6; w++) {
          const q = BENCH_QUERIES_60[w];
          await runOne(q, beforeBatch, beforeMeili, initBucket());
          await runOne(q, afterBatch, afterMeili, initBucket());
        }

        // Đo xen kẽ 60 truy vấn để triệt tiêu trôi môi trường giữa Trước và Sau
        for (let i = 0; i < BENCH_QUERIES_60.length; i++) {
          const q = BENCH_QUERIES_60[i];
          if (i % 2 === 0) {
            await runOne(q, beforeBatch, beforeMeili, before);
            await runOne(q, afterBatch, afterMeili, after);
          } else {
            await runOne(q, afterBatch, afterMeili, after);
            await runOne(q, beforeBatch, beforeMeili, before);
          }
        }

        return {
          beforeRaw: before,
          afterRaw: after,
          beforeSummary: {
            totalHttp: summarize(before.totalHttp),
            authAndHttpOverhead: summarize(before.authAndHttpOverhead),
            rateLimit: summarize(before.rateLimit),
            scopeRead: summarize(before.scopeRead),
            meili: summarize(before.meili),
            pgPostCheck: summarize(before.pgPostCheck),
            format: summarize(before.format),
            totalService: summarize(before.totalService),
            avgRawHitsPerQuery: Number((before.rawHitsSum / BENCH_QUERIES_60.length).toFixed(1)),
          },
          afterSummary: {
            totalHttp: summarize(after.totalHttp),
            authAndHttpOverhead: summarize(after.authAndHttpOverhead),
            rateLimit: summarize(after.rateLimit),
            scopeRead: summarize(after.scopeRead),
            meili: summarize(after.meili),
            pgPostCheck: summarize(after.pgPostCheck),
            format: summarize(after.format),
            totalService: summarize(after.totalService),
            avgRawHitsPerQuery: Number((after.rawHitsSum / BENCH_QUERIES_60.length).toFixed(1)),
          },
        };
      };

      const scopes100 = await measureInterleaved(ctx.u100.jwt);
      const scopes300 = await measureInterleaved(ctx.u300.jwt);
      const scopes500 = await measureInterleaved(ctx.u500.jwt);

      console.log(
        JSON.stringify({
          round,
          indexedCount: reindexStats.indexedCount,
          reindexMs,
          scopes100,
          scopes300,
          scopes500,
        }),
      );
      return;
    }

    if (mode === "seed-and-scale") {
      // Dọn sạch index Meilisearch trước mỗi mốc để không mang nợ xoá 49k docs từ mốc 50k sang mốc 1k
      const delIdxRes = await fetch(`${meiliUrl}/indexes/nexushub_search`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${indexerKey}` },
      });
      if (delIdxRes.ok) {
        const taskInfo = await delIdxRes.json();
        if (taskInfo?.taskUid !== undefined) {
          await meiliClient.waitForTask(taskInfo.taskUid, 60_000);
        }
      }

      const ctx = await ensureBenchUsersAndWorkspace(ownerPool, apiBase, round, targetCount);
      await seedCorpusCount(ownerPool, ctx, targetCount);

      const reindexStart = performance.now();
      const reindexStats = await reindexSearchFromPostgres({
        searchIndexerPool,
        meiliClient,
      });
      const reindexMs = Number((performance.now() - reindexStart).toFixed(2));
      const stats = await meiliClient.getGlobalStats();

      const s100 = await runHttpSearchQueries(apiBase, ctx.wsId, ctx.u100.jwt, BENCH_QUERIES_60, "optimized");
      const s300 = await runHttpSearchQueries(apiBase, ctx.wsId, ctx.u300.jwt, BENCH_QUERIES_60, "optimized");
      const s500 = await runHttpSearchQueries(apiBase, ctx.wsId, ctx.u500.jwt, BENCH_QUERIES_60, "optimized");

      let sqlComparison = null;
      if (targetCount === 50000) {
        // So sánh Trước (legacy_multi_query: 5 SQL + 2 lần checkout PoolClient) vs Sau (optimized: 1 SQL + dùng chung 1 PoolClient)
        // Đan xen từng cặp trên cùng 60 câu truy vấn để triệt tiêu nhiễu trôi môi trường giữa Trước & Sau!
        const compareScope = async (jwt) => {
          const beforeSamples = [];
          const afterSamples = [];
          for (let w = 0; w < 6; w++) {
            const q = BENCH_QUERIES_60[w];
            await apiJson(apiBase, jwt, "GET", `/api/v1/workspaces/${ctx.wsId}/search?q=${encodeURIComponent(q)}&limit=20`, undefined, { "x-bench-sql-mode": "legacy_multi_query" });
            await apiJson(apiBase, jwt, "GET", `/api/v1/workspaces/${ctx.wsId}/search?q=${encodeURIComponent(q)}&limit=20`, undefined, { "x-bench-sql-mode": "optimized" });
          }
          for (let i = 0; i < BENCH_QUERIES_60.length; i++) {
            const q = BENCH_QUERIES_60[i];
            const path = `/api/v1/workspaces/${ctx.wsId}/search?q=${encodeURIComponent(q)}&limit=20`;
            if (i % 2 === 0) {
              const b0 = performance.now();
              await apiJson(apiBase, jwt, "GET", path, undefined, { "x-bench-sql-mode": "legacy_multi_query" });
              beforeSamples.push(performance.now() - b0);
              const a0 = performance.now();
              await apiJson(apiBase, jwt, "GET", path, undefined, { "x-bench-sql-mode": "optimized" });
              afterSamples.push(performance.now() - a0);
            } else {
              const a0 = performance.now();
              await apiJson(apiBase, jwt, "GET", path, undefined, { "x-bench-sql-mode": "optimized" });
              afterSamples.push(performance.now() - a0);
              const b0 = performance.now();
              await apiJson(apiBase, jwt, "GET", path, undefined, { "x-bench-sql-mode": "legacy_multi_query" });
              beforeSamples.push(performance.now() - b0);
            }
          }
          return {
            beforeLegacyMultiSql: summarize(beforeSamples),
            afterSingleSqlSharedClient: summarize(afterSamples),
            rawBefore: beforeSamples,
            rawAfter: afterSamples,
          };
        };

        sqlComparison = {
          scopes100: await compareScope(ctx.u100.jwt),
          scopes300: await compareScope(ctx.u300.jwt),
          scopes500: await compareScope(ctx.u500.jwt),
        };
      }

      console.log(
        JSON.stringify({
          round,
          targetCount,
          indexedCount: reindexStats.indexedCount,
          reindexMs,
          meiliDbSizeMiB: Number((stats.databaseSize / (1024 * 1024)).toFixed(2)),
          e2eOptimized: {
            scopes100: summarize(s100),
            scopes300: summarize(s300),
            scopes500: summarize(s500),
            raw100: s100,
            raw300: s300,
            raw500: s500,
          },
          sqlComparison,
          wsId: ctx.wsId,
          generalChId: ctx.generalChId,
          ownerJwt: ctx.owner.jwt,
        }),
      );
      return;
    }

    if (mode === "sync-and-write-impact") {
      // Tái sử dụng nguyên trạng workspace 50.000 tài liệu và JWT owner vừa tạo ở bước 50k trước đó
      const wsIdArgIdx = args.indexOf("--ws-id");
      const chIdArgIdx = args.indexOf("--channel-id");
      const jwtArgIdx = args.indexOf("--owner-jwt");
      const wsId = wsIdArgIdx >= 0 ? args[wsIdArgIdx + 1] : null;
      const generalChId = chIdArgIdx >= 0 ? args[chIdArgIdx + 1] : null;
      const ownerJwt = jwtArgIdx >= 0 ? args[jwtArgIdx + 1] : null;
      if (!wsId || !generalChId || !ownerJwt) {
        throw new Error("Missing --ws-id, --channel-id, or --owner-jwt for sync-and-write-impact");
      }
      const ctx = { wsId, generalChId, owner: { jwt: ownerJwt } };

      // 1) Đo độ trễ đồng bộ chỉ mục từ lúc POST /messages -> tìm thấy qua GET /search (25 mẫu / vòng)
      const syncLagSamples = [];
      for (let i = 1; i <= 25; i++) {
        const uniqueToken = `dongbo_${round}_${i}_${crypto.randomBytes(4).toString("hex")}`;
        const t0 = performance.now();
        const sendRes = await apiJson(
          apiBase,
          ctx.owner.jwt,
          "POST",
          `/api/v1/workspaces/${ctx.wsId}/channels/${ctx.generalChId}/messages`,
          {
            content: `Tin nhắn đo độ trễ lập chỉ mục trực tiếp ${uniqueToken}`,
            clientMessageId: crypto.randomUUID(),
          },
        );
        if (sendRes.status !== 201) {
          throw new Error(`sendMessage failed in sync benchmark: ${sendRes.status}`);
        }
        const deadline = Date.now() + 5000;
        let found = false;
        while (Date.now() < deadline) {
          const sr = await apiJson(
            apiBase,
            ctx.owner.jwt,
            "GET",
            `/api/v1/workspaces/${ctx.wsId}/search?q=${uniqueToken}&limit=5`,
          );
          if (sr.status === 200 && sr.data.items.length > 0) {
            syncLagSamples.push(performance.now() - t0);
            found = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 6));
        }
        if (!found) {
          throw new Error(`Timed out waiting for message ${uniqueToken} to become searchable`);
        }
      }

      // 2) Đo tác động lên đường ghi Chat `sendMessage` (120 tin KHÔNG có trigger search vs 120 tin CÓ trigger search + worker indexer đang chạy)
      await ownerPool.query(`ALTER TABLE messages DISABLE TRIGGER trg_search_messages`);
      // Warm-up 10 tin
      for (let w = 0; w < 10; w++) {
        await apiJson(
          apiBase,
          ctx.owner.jwt,
          "POST",
          `/api/v1/workspaces/${ctx.wsId}/channels/${ctx.generalChId}/messages`,
          { content: `Warmup no-trigger ${w}`, clientMessageId: crypto.randomUUID() },
        );
      }
      const noTrigSamples = [];
      const noTrigStart = performance.now();
      for (let i = 0; i < 120; i++) {
        const m0 = performance.now();
        const r = await apiJson(
          apiBase,
          ctx.owner.jwt,
          "POST",
          `/api/v1/workspaces/${ctx.wsId}/channels/${ctx.generalChId}/messages`,
          {
            content: `Tin nhắn đối chứng chưa bật trigger tìm kiếm vòng ${round} câu ${i}`,
            clientMessageId: crypto.randomUUID(),
          },
        );
        if (r.status !== 201) throw new Error(`sendMessage no-trig HTTP ${r.status}`);
        noTrigSamples.push(performance.now() - m0);
      }
      const noTrigWallMs = performance.now() - noTrigStart;

      await ownerPool.query(`ALTER TABLE messages ENABLE TRIGGER trg_search_messages`);
      for (let w = 0; w < 10; w++) {
        await apiJson(
          apiBase,
          ctx.owner.jwt,
          "POST",
          `/api/v1/workspaces/${ctx.wsId}/channels/${ctx.generalChId}/messages`,
          { content: `Warmup with-trigger ${w}`, clientMessageId: crypto.randomUUID() },
        );
      }
      const withTrigSamples = [];
      const withTrigStart = performance.now();
      for (let i = 0; i < 120; i++) {
        const m0 = performance.now();
        const r = await apiJson(
          apiBase,
          ctx.owner.jwt,
          "POST",
          `/api/v1/workspaces/${ctx.wsId}/channels/${ctx.generalChId}/messages`,
          {
            content: `Tin nhắn có bật trigger tìm kiếm GĐ5 kèm worker lập chỉ mục vòng ${round} câu ${i}`,
            clientMessageId: crypto.randomUUID(),
          },
        );
        if (r.status !== 201) throw new Error(`sendMessage with-trig HTTP ${r.status}`);
        withTrigSamples.push(performance.now() - m0);
      }
      const withTrigWallMs = performance.now() - withTrigStart;

      console.log(
        JSON.stringify({
          round,
          indexSyncLagMs: summarize(syncLagSamples),
          rawSyncLag: syncLagSamples,
          chatWriteWithoutSearchTrigger: {
            ...summarize(noTrigSamples),
            throughputMsgPerSec: Number(((120 * 1000) / noTrigWallMs).toFixed(1)),
            raw: noTrigSamples,
          },
          chatWriteWithSearchTriggerAndWorker: {
            ...summarize(withTrigSamples),
            throughputMsgPerSec: Number(((120 * 1000) / withTrigWallMs).toFixed(1)),
            raw: withTrigSamples,
          },
          encodeYjsSmokeBytes: encodeYjsBody("kiem tra").byteLength,
        }),
      );
      return;
    }

    throw new Error(`Unknown benchmark mode: ${mode}`);
  } finally {
    await searchIndexerPool.end().catch(() => undefined);
    await ownerPool.end().catch(() => undefined);
  }
}

await main();
