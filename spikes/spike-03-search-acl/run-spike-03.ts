import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { MeiliSearch } from "meilisearch";

const PG_URL = "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const MEILI_URL = "http://127.0.0.1:17700";
const MEILI_KEY = "spike_master_key_12345";
const WS_ID = "ws-spike-03";

const pool = new Pool({ connectionString: PG_URL });
const meili = new MeiliSearch({ host: MEILI_URL, apiKey: MEILI_KEY });

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function stats(values: number[]): { count: number; p50: number; p95: number; p99: number; max: number } {
  const s = [...values].sort((a, b) => a - b);
  return {
    count: s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s.length > 0 ? Number(s[s.length - 1].toFixed(2)) : 0,
  };
}

function foldVietnamese(input: string): string {
  return input
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

async function resetEnv(indexName: string): Promise<void> {
  const schema = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), "schema.sql"),
    "utf8",
  );
  await pool.query(schema);
  try {
    const task = await meili.deleteIndex(indexName);
    await meili.waitForTask(task.taskUid);
  } catch {
    // ignore if index does not exist
  }
  const createTask = await meili.createIndex(indexName, { primaryKey: "id" });
  await meili.waitForTask(createTask.taskUid);
  const idx = meili.index(indexName);
  const settingsTask = await idx.updateSettings({
    filterableAttributes: ["workspace_id", "acl_tokens", "kind"],
    searchableAttributes: ["content", "content_folded"],
  });
  await meili.waitForTask(settingsTask.taskUid);
}

// Live PG scope resolution (fail-closed, no stale Redis cache - F-03)
async function getEffectiveReadScopes(workspaceId: string, userId: string): Promise<string[]> {
  const memberRes = await pool.query<{ role: string }>(
    `SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId],
  );
  if (memberRes.rows.length === 0) return [];
  const role = memberRes.rows[0].role;

  const scopes: string[] = [];
  if (role !== "GUEST") {
    scopes.push(`ws:${workspaceId}:public_channels`);
    scopes.push(`ws:${workspaceId}:members_directory`);
  }
  const chRes = await pool.query<{ channel_id: string }>(
    `SELECT channel_id FROM channel_members WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId],
  );
  for (const r of chRes.rows) {
    scopes.push(`ch:${r.channel_id}`);
  }
  return scopes;
}

// Live PG batch post-check against current visibility/membership/deletion
async function postCheckDocs(
  workspaceId: string,
  userId: string,
  candidateIds: string[],
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set();
  const memberRes = await pool.query<{ role: string }>(
    `SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId],
  );
  const role = memberRes.rows[0]?.role;
  if (!role) return new Set();

  const res = await pool.query<{ id: string }>(
    `SELECT d.id
     FROM search_docs d
     LEFT JOIN channels c ON c.id = d.channel_id AND c.workspace_id = d.workspace_id
     LEFT JOIN channel_members cm ON cm.channel_id = d.channel_id AND cm.workspace_id = d.workspace_id AND cm.user_id = $2
     WHERE d.workspace_id = $1
       AND d.id = ANY($3::text[])
       AND d.deleted_at IS NULL
       AND (
         (d.kind = 'MEMBER' AND $4 <> 'GUEST')
         OR
         (d.kind = 'MESSAGE' AND (
           (c.visibility = 'PUBLIC' AND $4 <> 'GUEST')
           OR cm.user_id IS NOT NULL
         ))
       )`,
    [workspaceId, userId, candidateIds, role],
  );
  return new Set(res.rows.map((r) => r.id));
}

async function searchApi(
  indexName: string,
  workspaceId: string,
  userId: string,
  query: string,
  opts?: { limit?: number; offset?: number; oversampleFactor?: number; includeFolded?: boolean },
): Promise<{
  hits: Array<{ id: string; content: string; snippet?: string }>;
  totalHits: number;
  rawMeiliTotal: number;
  postCheckRemoved: number;
  latencyMs: number;
}> {
  const t0 = performance.now();
  const limit = opts?.limit ?? 10;
  const offset = opts?.offset ?? 0;
  const factor = opts?.oversampleFactor ?? 1;

  const scopes = await getEffectiveReadScopes(workspaceId, userId);
  if (scopes.length === 0) {
    return { hits: [], totalHits: 0, rawMeiliTotal: 0, postCheckRemoved: 0, latencyMs: performance.now() - t0 };
  }

  const escapedScopes = scopes.map((s) => `"${s}"`).join(", ");
  const filter = `workspace_id = "${workspaceId}" AND acl_tokens IN [${escapedScopes}]`;

  const idx = meili.index(indexName);
  const res = await idx.search<{ id: string; content: string }>(query, {
    filter,
    limit: limit * factor,
    offset: factor > 1 ? 0 : offset,
    attributesToHighlight: ["content"],
    attributesToSearchOn: opts?.includeFolded === false ? ["content"] : ["content", "content_folded"],
  });

  const candidateIds = res.hits.map((h) => h.id);
  const allowedSet = await postCheckDocs(workspaceId, userId, candidateIds);
  const filtered = res.hits
    .filter((h) => allowedSet.has(h.id))
    .map((h) => ({
      id: h.id,
      content: h.content,
      snippet: (h._formatted as { content?: string } | undefined)?.content,
    }));

  const removed = res.hits.length - filtered.length;
  const sliced = factor > 1 ? filtered.slice(offset, offset + limit) : filtered;
  const rawTotal = res.estimatedTotalHits ?? res.hits.length;

  // F-03: Nếu post-check có loại item, KHÔNG trả rawTotal của Meilisearch!
  const safeTotal = removed > 0 ? filtered.length : rawTotal;

  return {
    hits: sliced,
    totalHits: safeTotal,
    rawMeiliTotal: rawTotal,
    postCheckRemoved: removed,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
  };
}

async function runScenarioA_RevokeWhileSearching(): Promise<void> {
  const indexName = "spike03_a";
  await resetEnv(indexName);
  const idx = meili.index(indexName);

  const iterations = 20;
  let totalLeaks = 0;
  const indexSyncLagMsList: number[] = [];

  for (let i = 1; i <= iterations; i++) {
    const chPriv = `ch-priv-${i}`;
    const chPubFlip = `ch-pubflip-${i}`;
    const userId = `u-target-${i}`;

    await pool.query(`INSERT INTO workspace_memberships VALUES ($1, $2, $3, 'MEMBER')`, [WS_ID, userId, `User ${i}`]);
    await pool.query(`INSERT INTO channels VALUES ($1, $2, 'PRIVATE', 'Apollo Secret')`, [chPriv, WS_ID]);
    await pool.query(`INSERT INTO channels VALUES ($1, $2, 'PUBLIC', 'Apollo Flip')`, [chPubFlip, WS_ID]);
    await pool.query(`INSERT INTO channel_members VALUES ($1, $2, $3)`, [WS_ID, chPriv, userId]);

    const doc1 = `msg-priv-${i}`;
    const doc2 = `msg-pubflip-${i}`;
    await pool.query(`INSERT INTO search_docs (id, workspace_id, kind, channel_id, content) VALUES ($1, $2, 'MESSAGE', $3, $4)`, [
      doc1,
      WS_ID,
      chPriv,
      `ProjectApolloSecret_${i} blueprint`,
    ]);
    await pool.query(`INSERT INTO search_docs (id, workspace_id, kind, channel_id, content) VALUES ($1, $2, 'MESSAGE', $3, $4)`, [
      doc2,
      WS_ID,
      chPubFlip,
      `ProjectApolloFlip_${i} roadmap`,
    ]);

    const tAdd = await idx.addDocuments([
      {
        id: doc1,
        workspace_id: WS_ID,
        kind: "MESSAGE",
        acl_tokens: [`ch:${chPriv}`],
        content: `ProjectApolloSecret_${i} blueprint`,
        content_folded: foldVietnamese(`ProjectApolloSecret_${i} blueprint`),
      },
      {
        id: doc2,
        workspace_id: WS_ID,
        kind: "MESSAGE",
        acl_tokens: [`ws:${WS_ID}:public_channels`],
        content: `ProjectApolloFlip_${i} roadmap`,
        content_folded: foldVietnamese(`ProjectApolloFlip_${i} roadmap`),
      },
    ]);
    await meili.waitForTask(tAdd.taskUid);

    // Xác nhận trước T0 tìm thấy cả 2
    const pre = await searchApi(indexName, WS_ID, userId, `ProjectApollo`, { limit: 10 });
    const preHits = pre.hits.filter((h) => h.id === doc1 || h.id === doc2);
    if (preHits.length !== 2) throw new Error(`Expected 2 pre-revoke hits, got ${preHits.length}`);

    // T0: Thu quyền u-target khỏi chPriv VÀ lật chPubFlip PUBLIC -> PRIVATE (u-target không nằm trong channel_members)
    const t0 = Date.now();
    await pool.query(`DELETE FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`, [
      WS_ID,
      chPriv,
      userId,
    ]);
    await pool.query(`UPDATE channels SET visibility = 'PRIVATE' WHERE id = $1`, [chPubFlip]);

    // Mô phỏng độ trễ index 1.5s bất đồng bộ trong background
    const asyncIndexPromise = (async () => {
      await sleep(1500);
      const tUpd = await idx.updateDocuments([{ id: doc2, acl_tokens: [`ch:${chPubFlip}`] }]);
      await meili.waitForTask(tUpd.taskUid);
      indexSyncLagMsList.push(Date.now() - t0);
    })();

    // Trong lúc Meilisearch chưa sync (trong 1.7s), liên tục search mỗi 20ms!
    const stopAt = Date.now() + 1700;
    while (Date.now() < stopAt) {
      const r1 = await searchApi(indexName, WS_ID, userId, `ProjectApolloSecret_${i}`);
      const r2 = await searchApi(indexName, WS_ID, userId, `ProjectApolloFlip_${i}`);
      if (r1.hits.length > 0 || r1.totalHits > 0 || r2.hits.length > 0 || r2.totalHits > 0) {
        totalLeaks++;
      }
      await sleep(20);
    }
    await asyncIndexPromise;
  }

  console.log(
    JSON.stringify(
      {
        scenario: "A_REVOKE_WHILE_SEARCHING_1500MS_LAG",
        iterations,
        totalLeaksAfterRevoke: totalLeaks,
        indexConvergenceLagMs: stats(indexSyncLagMsList),
        pass: totalLeaks === 0,
      },
      null,
      2,
    ),
  );
}

async function runScenarioB_OutOfOrderEvents(): Promise<void> {
  const indexName = "spike03_b";
  await resetEnv(indexName);
  const idx = meili.index(indexName);
  const iterations = 20;
  let resurrectedCount = 0;

  await pool.query(`INSERT INTO workspace_memberships VALUES ($1, 'u1', 'User 1', 'MEMBER')`, [WS_ID]);
  await pool.query(`INSERT INTO channels VALUES ('ch-b', $1, 'PUBLIC', 'General')`, [WS_ID]);

  // Indexer có version check: luôn đọc trạng thái mới nhất từ PostgreSQL trước khi quyết định upsert hay delete (F-11)
  async function versionSafeIndexer(docId: string): Promise<void> {
    const row = await pool.query<{ id: string; content: string; deleted_at: Date | null; version: number }>(
      `SELECT id, content, deleted_at, version FROM search_docs WHERE id = $1`,
      [docId],
    );
    if (row.rows.length === 0 || row.rows[0].deleted_at !== null) {
      const t = await idx.deleteDocument(docId);
      await meili.waitForTask(t.taskUid);
      return;
    }
    const r = row.rows[0];
    const t = await idx.addDocuments([
      {
        id: r.id,
        workspace_id: WS_ID,
        kind: "MESSAGE",
        acl_tokens: [`ws:${WS_ID}:public_channels`],
        content: r.content,
        content_folded: foldVietnamese(r.content),
        source_version: r.version,
      },
    ]);
    await meili.waitForTask(t.taskUid);
  }

  for (let i = 1; i <= iterations; i++) {
    const docId = `ooo-msg-${i}`;
    // Tạo v1 -> sửa v2 -> xoá v3 trong DB
    await pool.query(`INSERT INTO search_docs VALUES ($1, $2, 'MESSAGE', 'ch-b', $3, 1, NULL)`, [
      docId,
      WS_ID,
      `GhostMessage_${i} v1`,
    ]);
    await pool.query(`UPDATE search_docs SET content = $2, version = 2 WHERE id = $1`, [docId, `GhostMessage_${i} v2`]);
    await pool.query(`UPDATE search_docs SET deleted_at = now(), version = 3 WHERE id = $1`, [docId]);

    // Ép thứ tự xử lý NGƯỢC: event Delete chạy trước, sau đó event Updated v2 và Created v1 mới tới!
    await versionSafeIndexer(docId); // Deleted event
    await versionSafeIndexer(docId); // Late Updated v2 event
    await versionSafeIndexer(docId); // Late Created v1 event

    const res = await searchApi(indexName, WS_ID, "u1", `GhostMessage_${i}`);
    if (res.hits.length > 0 || res.rawMeiliTotal > 0) {
      resurrectedCount++;
    }
  }

  console.log(
    JSON.stringify(
      {
        scenario: "B_OUT_OF_ORDER_DELETE_BEFORE_UPDATE",
        iterations,
        resurrectedCount,
        pass: resurrectedCount === 0,
      },
      null,
      2,
    ),
  );
}

async function runScenarioC_PaginationAfterPostCheck(): Promise<void> {
  const indexName = "spike03_c";
  await resetEnv(indexName);
  const idx = meili.index(indexName);

  await pool.query(`INSERT INTO workspace_memberships VALUES ($1, 'u1', 'User 1', 'MEMBER')`, [WS_ID]);
  await pool.query(`INSERT INTO channels VALUES ('ch-pub', $1, 'PUBLIC', 'Open')`, [WS_ID]);
  await pool.query(`INSERT INTO channels VALUES ('ch-flipped', $1, 'PUBLIC', 'Flipped')`, [WS_ID]);

  // Seed 40 kết quả khớp "QuarterlyReport": 30 cái ở ch-flipped, 10 cái ở ch-pub
  const docsToIndex: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 40; i++) {
    const isFlipped = i <= 30;
    const ch = isFlipped ? "ch-flipped" : "ch-pub";
    const id = `rep-${i}`;
    const content = `QuarterlyReport item ${i}`;
    await pool.query(`INSERT INTO search_docs VALUES ($1, $2, 'MESSAGE', $3, $4, 1, NULL)`, [id, WS_ID, ch, content]);
    docsToIndex.push({
      id,
      workspace_id: WS_ID,
      kind: "MESSAGE",
      acl_tokens: [`ws:${WS_ID}:public_channels`],
      content,
      content_folded: foldVietnamese(content),
    });
  }
  const t = await idx.addDocuments(docsToIndex);
  await meili.waitForTask(t.taskUid);

  // Lật ch-flipped -> PRIVATE (chỉ còn 10 kết quả hợp lệ, nhưng Meilisearch chưa sync xong!)
  await pool.query(`UPDATE channels SET visibility = 'PRIVATE' WHERE id = 'ch-flipped'`);

  const naiveLatencies: number[] = [];
  const oversampleLatencies: number[] = [];
  let naivePage1Count = 0;
  let oversamplePage1Count = 0;

  for (let r = 0; r < 20; r++) {
    const naive = await searchApi(indexName, WS_ID, "u1", "QuarterlyReport", { limit: 10, offset: 0, oversampleFactor: 1 });
    naiveLatencies.push(naive.latencyMs);
    naivePage1Count = naive.hits.length;

    const oversampled = await searchApi(indexName, WS_ID, "u1", "QuarterlyReport", {
      limit: 10,
      offset: 0,
      oversampleFactor: 4, // Quy ước lấy dư 4x (limit*4) rồi cắt đúng limit=10
    });
    oversampleLatencies.push(oversampled.latencyMs);
    oversamplePage1Count = oversampled.hits.length;
  }

  console.log(
    JSON.stringify(
      {
        scenario: "C_PAGINATION_AFTER_ACL_POST_CHECK",
        validTotalInDb: 10,
        staleFilteredOutRatio: "30/40 (75%)",
        naive_1x: { page1ItemsReturned: naivePage1Count, latencyMs: stats(naiveLatencies) },
        oversample_4x: { page1ItemsReturned: oversamplePage1Count, latencyMs: stats(oversampleLatencies) },
      },
      null,
      2,
    ),
  );
}

async function runScenarioD_Vietnamese(): Promise<void> {
  const indexName = "spike03_d";
  await resetEnv(indexName);
  const idx = meili.index(indexName);

  await pool.query(`INSERT INTO workspace_memberships VALUES ($1, 'u1', 'User 1', 'MEMBER')`, [WS_ID]);
  await pool.query(`INSERT INTO channels VALUES ('ch-vn', $1, 'PUBLIC', 'VN')`, [WS_ID]);

  const samples = [
    { id: "vn-1", content: "Quy trình điều phối đường dài" },
    { id: "vn-2", content: "Đà Nẵng mở rộng hệ thống" },
    { id: "vn-3", content: "Hướng dẫn triển khai máy chủ" },
    { id: "vn-4", content: "Đánh giá bảo mật định kỳ" },
  ];
  for (const s of samples) {
    await pool.query(`INSERT INTO search_docs VALUES ($1, $2, 'MESSAGE', 'ch-vn', $3, 1, NULL)`, [s.id, WS_ID, s.content]);
  }
  const t = await idx.addDocuments(
    samples.map((s) => ({
      id: s.id,
      workspace_id: WS_ID,
      kind: "MESSAGE",
      acl_tokens: [`ws:${WS_ID}:public_channels`],
      content: s.content,
      content_folded: foldVietnamese(s.content),
    })),
  );
  await meili.waitForTask(t.taskUid);

  const testCases = [
    { query: "quy trinh dieu phoi", expectedId: "vn-1", desc: "Không dấu + chữ đ->d" },
    { query: "duong dai", expectedId: "vn-1", desc: "Chữ đ->d + dấu" },
    { query: "da nang", expectedId: "vn-2", desc: "Chữ Đ hoa -> d" },
    { query: "trien kah", expectedId: "vn-3", desc: "Không dấu + typo nhẹ" },
    { query: "danh gia dinh ky", expectedId: "vn-4", desc: "Nhiều chữ đ trong cụm" },
  ];

  const results = [];
  for (const tc of testCases) {
    const rawOnly = await searchApi(indexName, WS_ID, "u1", tc.query, { includeFolded: false });
    const withFolded = await searchApi(indexName, WS_ID, "u1", tc.query, { includeFolded: true });
    results.push({
      query: tc.query,
      desc: tc.desc,
      rawMeiliMatched: rawOnly.hits.some((h) => h.id === tc.expectedId),
      withFoldedFieldMatched: withFolded.hits.some((h) => h.id === tc.expectedId),
    });
  }

  console.log(JSON.stringify({ scenario: "D_VIETNAMESE_AND_D_STROKE", results }, null, 2));
}

async function runScenarioE_GuestMemberSearch(): Promise<void> {
  const indexName = "spike03_e";
  await resetEnv(indexName);
  const idx = meili.index(indexName);

  await pool.query(`INSERT INTO workspace_memberships VALUES ($1, 'u-emp', 'Nguyen Van Noi Bo', 'MEMBER')`, [WS_ID]);
  await pool.query(`INSERT INTO workspace_memberships VALUES ($1, 'u-guest', 'Thu Ha Guest', 'GUEST')`, [WS_ID]);

  await pool.query(`INSERT INTO search_docs VALUES ('mem-emp', $1, 'MEMBER', NULL, 'Nguyen Van Noi Bo', 1, NULL)`, [
    WS_ID,
  ]);
  const t = await idx.addDocuments([
    {
      id: "mem-emp",
      workspace_id: WS_ID,
      kind: "MEMBER",
      acl_tokens: [`ws:${WS_ID}:members_directory`],
      content: "Nguyen Van Noi Bo",
      content_folded: "Nguyen Van Noi Bo",
    },
  ]);
  await meili.waitForTask(t.taskUid);

  const iterations = 20;
  let guestLeaks = 0;
  let memberHits = 0;
  for (let i = 0; i < iterations; i++) {
    const g = await searchApi(indexName, WS_ID, "u-guest", "Nguyen Van Noi Bo");
    if (g.hits.length > 0 || g.totalHits > 0) guestLeaks++;
    const m = await searchApi(indexName, WS_ID, "u-emp", "Nguyen Van Noi Bo");
    if (m.hits.length === 1) memberHits++;
  }

  console.log(
    JSON.stringify(
      {
        scenario: "E_GUEST_MEMBER_DIRECTORY_ISOLATION",
        iterations,
        guestLeaks,
        memberFoundCount: memberHits,
        pass: guestLeaks === 0 && memberHits === iterations,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  console.log("=== SPIKE-03 START ===");
  await runScenarioA_RevokeWhileSearching();
  await runScenarioB_OutOfOrderEvents();
  await runScenarioC_PaginationAfterPostCheck();
  await runScenarioD_Vietnamese();
  await runScenarioE_GuestMemberSearch();
  console.log("=== SPIKE-03 END ===");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
