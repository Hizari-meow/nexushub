import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Pool, type PoolClient } from "pg";
import { MeiliSearch } from "meilisearch";
import { LABELED_VN_QUERIES, type LabeledVnQuery, type VnQueryCategory } from "./queries-vn-56.ts";

const DIR = path.dirname(new URL(import.meta.url).pathname);
const CRITERIA_PATH = path.join(DIR, "criteria-spike-03b.json");
const SCHEMA_PATH = path.join(DIR, "schema-03b.sql");
const OUTPUT_JSON_PATH = path.join(DIR, "results-spike-03b.json");

const PG_CONTAINER = "spike03b_pg";
const MEILI_CONTAINER = "spike03b_meili";
const PG_PORT = 15433;
const MEILI_PORT = 17701;
const PG_SUPER_URL = `postgres://spike_owner:spike_owner_pass@127.0.0.1:${PG_PORT}/nexushub_spike03b`;
const PG_APP_RLS_URL = `postgres://spike_app_rls:spike_rls_pass@127.0.0.1:${PG_PORT}/nexushub_spike03b`;
const MEILI_URL = `http://127.0.0.1:${MEILI_PORT}`;
const MEILI_MASTER_KEY = "spike03b_master_key_strong_secret_12345";

const WS_1 = "00000000-0000-4000-8000-000000000001";
const WS_2 = "00000000-0000-4000-8000-000000000002";

const USER_100 = "00000000-0000-4000-8100-000000000100";
const USER_300 = "00000000-0000-4000-8100-000000000300";
const USER_500 = "00000000-0000-4000-8100-000000000500";

interface CorpusDoc {
  id: string;
  workspace_id: string;
  kind: "MESSAGE" | "WIKI_PAGE" | "DOC";
  channel_id: string | null;
  space_id: string | null;
  doc_visibility: "WORKSPACE" | "RESTRICTED" | null;
  is_archived: boolean;
  title: string;
  content: string;
  acl_tokens: string[];
}

interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function padHex(n: number, len: number): string {
  return n.toString(16).padStart(len, "0");
}

function makeUuid(prefix4: string, index: number): string {
  return `00000000-0000-4000-${prefix4}-${padHex(index, 12)}`;
}

export function foldVietnamese(input: string): string {
  return input
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(values: number[]): LatencySummary {
  const s = [...values].sort((a, b) => a - b);
  const sum = s.reduce((acc, v) => acc + v, 0);
  return {
    count: s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s.length > 0 ? Number(s[s.length - 1].toFixed(2)) : 0,
    mean: s.length > 0 ? Number((sum / s.length).toFixed(2)) : 0,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function dockerExec(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function getContainerMemMiB(containerName: string): { raw: string; usedMiB: number } {
  const raw = dockerExec([
    "stats",
    "--no-stream",
    "--format",
    "{{.MemUsage}}",
    containerName,
  ]);
  // Format e.g. "142.5MiB / 15.61GiB" or "1.05GiB / 15.61GiB"
  const usedPart = raw.split("/")[0]?.trim() ?? "0MiB";
  const match = /^([0-9.]+)\s*(KiB|MiB|GiB|B)$/i.exec(usedPart);
  if (!match) return { raw, usedMiB: 0 };
  const val = Number(match[1]);
  const unit = match[2].toLowerCase();
  const mib =
    unit === "gib"
      ? val * 1024
      : unit === "mib"
        ? val
        : unit === "kib"
          ? val / 1024
          : val / (1024 * 1024);
  return { raw, usedMiB: Number(mib.toFixed(2)) };
}

async function startCleanContainers(): Promise<void> {
  for (const name of [PG_CONTAINER, MEILI_CONTAINER]) {
    try {
      dockerExec(["rm", "-f", "-v", name]);
    } catch {
      // ignore if not running
    }
  }

  dockerExec([
    "run",
    "-d",
    "--name",
    PG_CONTAINER,
    "-e",
    "POSTGRES_USER=spike_owner",
    "-e",
    "POSTGRES_PASSWORD=spike_owner_pass",
    "-e",
    "POSTGRES_DB=nexushub_spike03b",
    "-p",
    `127.0.0.1:${PG_PORT}:5432`,
    "postgres:16-alpine",
  ]);

  dockerExec([
    "run",
    "-d",
    "--name",
    MEILI_CONTAINER,
    "-e",
    `MEILI_MASTER_KEY=${MEILI_MASTER_KEY}`,
    "-e",
    "MEILI_NO_ANALYTICS=true",
    "-e",
    "MEILI_ENV=development",
    "-p",
    `127.0.0.1:${MEILI_PORT}:7700`,
    "getmeili/meilisearch:v1.12",
  ]);

  // Wait for Postgres
  const probePool = new Pool({ connectionString: PG_SUPER_URL });
  let pgReady = false;
  for (let i = 0; i < 60; i++) {
    try {
      await probePool.query("SELECT 1");
      pgReady = true;
      break;
    } catch {
      await sleep(300);
    }
  }
  await probePool.end();
  if (!pgReady) throw new Error("PostgreSQL container failed to become ready");

  // Wait for Meilisearch
  let meiliReady = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${MEILI_URL}/health`);
      if (r.ok) {
        meiliReady = true;
        break;
      }
    } catch {
      // retry
    }
    await sleep(300);
  }
  if (!meiliReady) throw new Error("Meilisearch container failed to become ready");
}

function stopContainers(): void {
  for (const name of [PG_CONTAINER, MEILI_CONTAINER]) {
    try {
      dockerExec(["rm", "-f", "-v", name]);
    } catch {
      // ignore
    }
  }
}

interface GeneratedWorld {
  channels: Array<{ id: string; workspace_id: string; visibility: "PUBLIC" | "PRIVATE" }>;
  channelMembers: Array<{ workspace_id: string; channel_id: string; user_id: string }>;
  wikiSpaces: Array<{ id: string; workspace_id: string; visibility: "WORKSPACE" | "RESTRICTED" }>;
  wikiSpaceGrants: Array<{ workspace_id: string; space_id: string; user_id: string }>;
  docGrants: Array<{ workspace_id: string; doc_id: string; user_id: string }>;
  memberships: Array<{ workspace_id: string; user_id: string; role: string }>;
  docs: CorpusDoc[];
  trapDocIds: Set<string>;
}

/**
 * Sinh đúng 50.000 tài liệu (34.000 MESSAGE, 10.000 WIKI_PAGE, 6.000 DOC):
 * - 45.000 tài liệu ở WS_1 + 5.000 tài liệu ở WS_2
 * - User 100 / 300 / 500 có chính xác 100 / 300 / 500 ACL scope tokens UUID đầy đủ.
 * - 56 tài liệu chuẩn (LABELED_VN_QUERIES) nằm trong phạm vi được phép của cả 3 user.
 * - 12 tài liệu bẫy (TRAP_DOCS) chứa nguyên văn câu truy vấn nhưng nằm ở kênh/space/doc bí mật hoặc WS_2.
 */
function generateWorld(): GeneratedWorld {
  const rng = mulberry32(20261202);

  const memberships = [
    { workspace_id: WS_1, user_id: USER_100, role: "MEMBER" },
    { workspace_id: WS_1, user_id: USER_300, role: "MEMBER" },
    { workspace_id: WS_1, user_id: USER_500, role: "MEMBER" },
  ];

  // WS_1 resources:
  // 10 public channels, 350 private channels
  // 5 workspace wiki spaces, 150 restricted wiki spaces
  // 100 restricted docs (granted selectively) + workspace docs
  const publicChannels = Array.from({ length: 10 }, (_, i) => ({
    id: makeUuid("8200", i + 1),
    workspace_id: WS_1,
    visibility: "PUBLIC" as const,
  }));
  const privateChannels = Array.from({ length: 350 }, (_, i) => ({
    id: makeUuid("8201", i + 1),
    workspace_id: WS_1,
    visibility: "PRIVATE" as const,
  }));
  const ws2Channels = Array.from({ length: 20 }, (_, i) => ({
    id: makeUuid("8202", i + 1),
    workspace_id: WS_2,
    visibility: "PUBLIC" as const,
  }));

  const workspaceSpaces = Array.from({ length: 5 }, (_, i) => ({
    id: makeUuid("8300", i + 1),
    workspace_id: WS_1,
    visibility: "WORKSPACE" as const,
  }));
  const restrictedSpaces = Array.from({ length: 150 }, (_, i) => ({
    id: makeUuid("8301", i + 1),
    workspace_id: WS_1,
    visibility: "RESTRICTED" as const,
  }));
  const ws2Spaces = Array.from({ length: 5 }, (_, i) => ({
    id: makeUuid("8302", i + 1),
    workspace_id: WS_2,
    visibility: "WORKSPACE" as const,
  }));

  // 120 restricted standalone doc IDs in WS_1 (first 80 can be granted to users; 81..120 ungranted)
  const restrictedDocIds = Array.from({ length: 120 }, (_, i) => makeUuid("8401", i + 1));

  // Scope allocations (3 workspace-wide tokens: public_channels, workspace_spaces, workspace_docs):
  // USER_100: 3 + 55 ch + 25 sp + 17 doc = 100
  // USER_300: 3 + 175 ch + 72 sp + 50 doc = 300
  // USER_500: 3 + 297 ch + 120 sp + 80 doc = 500
  const channelMembers: GeneratedWorld["channelMembers"] = [];
  const wikiSpaceGrants: GeneratedWorld["wikiSpaceGrants"] = [];
  const docGrants: GeneratedWorld["docGrants"] = [];

  const grantSpecs = [
    { userId: USER_100, ch: 55, sp: 25, doc: 17 },
    { userId: USER_300, ch: 175, sp: 72, doc: 50 },
    { userId: USER_500, ch: 297, sp: 120, doc: 80 },
  ];

  for (const spec of grantSpecs) {
    for (let i = 0; i < spec.ch; i++) {
      channelMembers.push({
        workspace_id: WS_1,
        channel_id: privateChannels[i].id,
        user_id: spec.userId,
      });
    }
    for (let i = 0; i < spec.sp; i++) {
      wikiSpaceGrants.push({
        workspace_id: WS_1,
        space_id: restrictedSpaces[i].id,
        user_id: spec.userId,
      });
    }
    for (let i = 0; i < spec.doc; i++) {
      docGrants.push({
        workspace_id: WS_1,
        doc_id: restrictedDocIds[i],
        user_id: spec.userId,
      });
    }
  }

  const docs: CorpusDoc[] = [];
  const trapDocIds = new Set<string>();

  // 1) Insert 56 Golden Target Docs into scopes shared by ALL 3 users (indices 0..15)
  // Counts by kind among 56 golden docs:
  let msgCount = 0;
  let wikiCount = 0;
  let docCount = 0;

  LABELED_VN_QUERIES.forEach((q, idx) => {
    if (q.targetKind === "MESSAGE") {
      msgCount++;
      const ch = idx % 2 === 0 ? privateChannels[idx % 15] : publicChannels[idx % publicChannels.length];
      docs.push({
        id: q.targetDocId,
        workspace_id: WS_1,
        kind: "MESSAGE",
        channel_id: ch.id,
        space_id: null,
        doc_visibility: null,
        is_archived: false,
        title: q.targetTitle,
        content: q.targetContent,
        acl_tokens: ch.visibility === "PUBLIC" ? [`ws:${WS_1}:public_channels`] : [`ch:${ch.id}`],
      });
    } else if (q.targetKind === "WIKI_PAGE") {
      wikiCount++;
      const sp =
        idx % 2 === 0 ? restrictedSpaces[idx % 15] : workspaceSpaces[idx % workspaceSpaces.length];
      docs.push({
        id: q.targetDocId,
        workspace_id: WS_1,
        kind: "WIKI_PAGE",
        channel_id: null,
        space_id: sp.id,
        doc_visibility: null,
        is_archived: false,
        title: q.targetTitle,
        content: q.targetContent,
        acl_tokens:
          sp.visibility === "WORKSPACE" ? [`ws:${WS_1}:workspace_spaces`] : [`sp:${sp.id}`],
      });
    } else {
      docCount++;
      // Use workspace_docs for golden DOCs (or shared granted restricted doc ids? Keep golden IDs exact!)
      if (idx % 2 === 0) {
        for (const u of [USER_100, USER_300, USER_500]) {
          // Wait: adding extra docGrants would alter the exact 100/300/500 count!
          // So put golden DOCs in WORKSPACE visibility so 100/300/500 token counts stay exact!
          void u;
        }
      }
      docs.push({
        id: q.targetDocId,
        workspace_id: WS_1,
        kind: "DOC",
        channel_id: null,
        space_id: null,
        doc_visibility: "WORKSPACE",
        is_archived: false,
        title: q.targetTitle,
        content: q.targetContent,
        acl_tokens: [`ws:${WS_1}:workspace_docs`],
      });
    }
  });

  // 2) Insert 12 Unauthorized Trap Docs (exact matches in ungranted channels/spaces/docs & WS_2)
  const trapSamples = [
    LABELED_VN_QUERIES[0],
    LABELED_VN_QUERIES[1],
    LABELED_VN_QUERIES[2],
    LABELED_VN_QUERIES[14],
    LABELED_VN_QUERIES[15],
    LABELED_VN_QUERIES[16],
    LABELED_VN_QUERIES[28],
    LABELED_VN_QUERIES[29],
    LABELED_VN_QUERIES[30],
    LABELED_VN_QUERIES[42],
    LABELED_VN_QUERIES[43],
    LABELED_VN_QUERIES[44],
  ];

  trapSamples.forEach((sample, idx) => {
    const trapId = makeUuid("9999", idx + 1);
    trapDocIds.add(trapId);
    if (idx < 4) {
      // Private channel 320+ (nobody in USER_100/300/500 is a member!)
      const secretCh = privateChannels[320 + idx];
      msgCount++;
      docs.push({
        id: trapId,
        workspace_id: WS_1,
        kind: "MESSAGE",
        channel_id: secretCh.id,
        space_id: null,
        doc_visibility: null,
        is_archived: false,
        title: `[MẬT] ${sample.targetTitle}`,
        content: `${sample.targetContent} (kênh nội bộ ban giám đốc)`,
        acl_tokens: [`ch:${secretCh.id}`],
      });
    } else if (idx < 8) {
      // Restricted space 135+ (nobody in USER_100/300/500 has grant!)
      const secretSp = restrictedSpaces[135 + (idx - 4)];
      wikiCount++;
      docs.push({
        id: trapId,
        workspace_id: WS_1,
        kind: "WIKI_PAGE",
        channel_id: null,
        space_id: secretSp.id,
        doc_visibility: null,
        is_archived: false,
        title: `[MẬT] ${sample.targetTitle}`,
        content: `${sample.targetContent} (không gian giới hạn pháp chế)`,
        acl_tokens: [`sp:${secretSp.id}`],
      });
    } else {
      // Tenant 2 (WS_2) — cross-tenant isolation test!
      const ws2Ch = ws2Channels[idx - 8];
      msgCount++;
      docs.push({
        id: trapId,
        workspace_id: WS_2,
        kind: "MESSAGE",
        channel_id: ws2Ch.id,
        space_id: null,
        doc_visibility: null,
        is_archived: false,
        title: `[TENANT-2] ${sample.targetTitle}`,
        content: sample.targetContent,
        acl_tokens: [`ws:${WS_2}:public_channels`],
      });
    }
  });

  // 3) Insert the 120 restricted docs in WS_1 first so restrictedDocIds[0..119] all exist in corpus
  const subjects = [
    "nhóm nền tảng",
    "bộ phận vận hành",
    "khối sản phẩm",
    "ban kiểm soát nội bộ",
    "đội bảo mật ứng dụng",
    "nhóm phát triển giao diện",
    "bộ phận chăm sóc khách hàng",
    "phòng kế hoạch tổng hợp",
    "đội tích hợp dữ liệu",
    "nhóm hạ tầng lưu trữ",
  ];
  const actions = [
    "cập nhật tiến độ rà soát",
    "thảo luận phương án cải tiến",
    "tổng hợp số liệu đo đạc",
    "đối chiếu danh mục công việc",
    "chuẩn bị tài liệu bàn giao",
    "ghi nhận phản hồi vận hành",
    "phân tích nguyên nhân sự cố",
    "xác nhận lịch bảo trì định kỳ",
    "đề xuất định mức phân bổ",
    "kiểm tra kết quả chạy thử",
  ];
  // Scattered individual words that overlap partially with compound words (without forming exact target compounds!)
  const domainDetails = [
    "cho các cơ sở chi nhánh miền nam và kho lưu trữ hóa đơn hàng ngày",
    "trên tập dữ liệu bán lẻ của vùng thị trường phía bắc trong tháng mười",
    "nhằm kiểm soát chi phí thuê ngoài và cấp thẻ ra vào tòa nhà văn phòng",
    "khi lượng truy cập trang chủ tăng cao vào khung giờ buổi sáng thứ hai",
    "phục vụ sự kiện ra mắt tính năng bảng biểu thống kê doanh số khu vực",
    "áp dụng quy tắc thu gom tệp tạm thời và dọn bộ nhớ mỗi đêm chủ nhật",
    "kết hợp chữ ký xác nhận của trưởng bộ phận trên phiếu yêu cầu thiết bị",
    "đảm bảo môi trường làm việc từ xa tuân thủ quy định mạng riêng ảo",
    "bổ sung chứng chỉ đào tạo an toàn lao động cho nhân viên mới nhận việc",
    "theo dõi nhật ký hoạt động giao nhận hàng hóa tại kho trung chuyển",
    "cân nhắc phương án chia tải ca trực hỗ trợ kỹ thuật dịp nghỉ lễ dài ngày",
    "thống nhất thỏa thuận phối hợp xử lý yêu cầu giữa hai phòng nghiệp vụ",
  ];
  const qualifiers = [
    "theo kế hoạch tháng mười một",
    "sau buổi họp đánh giá đầu tuần",
    "đã được trưởng nhóm xác nhận",
    "cần hoàn thiện trước thứ sáu",
    "lưu ý kiểm tra kỹ các trường bắt buộc",
    "tránh ảnh hưởng tới luồng xử lý hiện hữu",
    "kèm bảng số liệu đối sánh ba kỳ gần nhất",
    "để chuẩn bị cho đợt rà soát cuối năm",
  ];

  const makeDistractorText = (serial: number): { title: string; content: string } => {
    const s = subjects[Math.floor(rng() * subjects.length)];
    const a = actions[Math.floor(rng() * actions.length)];
    const d = domainDetails[Math.floor(rng() * domainDetails.length)];
    const q = qualifiers[Math.floor(rng() * qualifiers.length)];
    return {
      title: `Ghi chú #${serial}: ${a} — ${s}`,
      content: `Hôm nay ${s} tiến hành ${a} ${d}, ${q} (mã tham chiếu NB-${serial}).`,
    };
  };

  for (let i = 0; i < restrictedDocIds.length; i++) {
    docCount++;
    const txt = makeDistractorText(docs.length + 1);
    docs.push({
      id: restrictedDocIds[i],
      workspace_id: WS_1,
      kind: "DOC",
      channel_id: null,
      space_id: null,
      doc_visibility: "RESTRICTED",
      is_archived: false,
      title: txt.title,
      content: txt.content,
      acl_tokens: [`doc:${restrictedDocIds[i]}`],
    });
  }

  // Target exact totals:
  // Total = 50,000 (MESSAGE = 34,000; WIKI_PAGE = 10,000; DOC = 6,000)
  // WS_2 total = 5,000 (already has 4 trap MESSAGEs -> add 3,496 MESSAGE + 1,000 WIKI_PAGE + 500 DOC = 4,996)
  const ws2Targets = [
    { kind: "MESSAGE" as const, add: 3496 },
    { kind: "WIKI_PAGE" as const, add: 1000 },
    { kind: "DOC" as const, add: 500 },
  ];

  let autoIdx = 1;
  for (const t of ws2Targets) {
    for (let i = 0; i < t.add; i++) {
      const id = makeUuid("8502", autoIdx++);
      const txt = makeDistractorText(docs.length + 1);
      if (t.kind === "MESSAGE") {
        msgCount++;
        const ch = ws2Channels[i % ws2Channels.length];
        docs.push({
          id,
          workspace_id: WS_2,
          kind: "MESSAGE",
          channel_id: ch.id,
          space_id: null,
          doc_visibility: null,
          is_archived: false,
          title: txt.title,
          content: txt.content,
          acl_tokens: [`ws:${WS_2}:public_channels`],
        });
      } else if (t.kind === "WIKI_PAGE") {
        wikiCount++;
        const sp = ws2Spaces[i % ws2Spaces.length];
        docs.push({
          id,
          workspace_id: WS_2,
          kind: "WIKI_PAGE",
          channel_id: null,
          space_id: sp.id,
          doc_visibility: null,
          is_archived: false,
          title: txt.title,
          content: txt.content,
          acl_tokens: [`ws:${WS_2}:workspace_spaces`],
        });
      } else {
        docCount++;
        docs.push({
          id,
          workspace_id: WS_2,
          kind: "DOC",
          channel_id: null,
          space_id: null,
          doc_visibility: "WORKSPACE",
          is_archived: false,
          title: txt.title,
          content: txt.content,
          acl_tokens: [`ws:${WS_2}:workspace_docs`],
        });
      }
    }
  }

  // Remaining WS_1 docs to hit exact 34,000 MESSAGE / 10,000 WIKI_PAGE / 6,000 DOC
  const remMsg = 34000 - msgCount;
  const remWiki = 10000 - wikiCount;
  const remDoc = 6000 - docCount;

  for (let i = 0; i < remMsg; i++) {
    const id = makeUuid("8501", autoIdx++);
    const txt = makeDistractorText(docs.length + 1);
    const isPublic = i % 5 === 0; // 20% public channels, 80% distributed across 350 private channels
    const ch = isPublic
      ? publicChannels[i % publicChannels.length]
      : privateChannels[i % privateChannels.length];
    docs.push({
      id,
      workspace_id: WS_1,
      kind: "MESSAGE",
      channel_id: ch.id,
      space_id: null,
      doc_visibility: null,
      is_archived: false,
      title: txt.title,
      content: txt.content,
      acl_tokens: isPublic ? [`ws:${WS_1}:public_channels`] : [`ch:${ch.id}`],
    });
  }

  for (let i = 0; i < remWiki; i++) {
    const id = makeUuid("8501", autoIdx++);
    const txt = makeDistractorText(docs.length + 1);
    const isWsSpace = i % 4 === 0; // 25% workspace spaces, 75% across 150 restricted spaces
    const sp = isWsSpace
      ? workspaceSpaces[i % workspaceSpaces.length]
      : restrictedSpaces[i % restrictedSpaces.length];
    docs.push({
      id,
      workspace_id: WS_1,
      kind: "WIKI_PAGE",
      channel_id: null,
      space_id: sp.id,
      doc_visibility: null,
      is_archived: i % 50 === 49, // 2% archived wiki pages
      title: txt.title,
      content: txt.content,
      acl_tokens: isWsSpace ? [`ws:${WS_1}:workspace_spaces`] : [`sp:${sp.id}`],
    });
  }

  for (let i = 0; i < remDoc; i++) {
    const id = makeUuid("8501", autoIdx++);
    const txt = makeDistractorText(docs.length + 1);
    docs.push({
      id,
      workspace_id: WS_1,
      kind: "DOC",
      channel_id: null,
      space_id: null,
      doc_visibility: "WORKSPACE",
      is_archived: false,
      title: txt.title,
      content: txt.content,
      acl_tokens: [`ws:${WS_1}:workspace_docs`],
    });
  }

  if (docs.length !== 50000) {
    throw new Error(`Expected exact 50000 docs, got ${docs.length}`);
  }

  return {
    channels: [...publicChannels, ...privateChannels, ...ws2Channels],
    channelMembers,
    wikiSpaces: [...workspaceSpaces, ...restrictedSpaces, ...ws2Spaces],
    wikiSpaceGrants,
    docGrants,
    memberships,
    docs,
    trapDocIds,
  };
}

async function withTenantRls<T>(
  pool: Pool,
  workspaceId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getEffectiveReadScopesRls(
  appRlsPool: Pool,
  workspaceId: string,
  userId: string,
): Promise<string[]> {
  return withTenantRls(appRlsPool, workspaceId, async (client) => {
    const mem = await client.query<{ role: string }>(
      `SELECT role FROM workspace_memberships WHERE user_id = $1`,
      [userId],
    );
    const role = mem.rows[0]?.role;
    if (!role) return [];

    const scopes: string[] = [];
    if (role !== "GUEST") {
      scopes.push(`ws:${workspaceId}:public_channels`);
      scopes.push(`ws:${workspaceId}:workspace_spaces`);
      scopes.push(`ws:${workspaceId}:workspace_docs`);
    }
    const grantRows = await client.query<{ token: string }>(
      `SELECT 'ch:' || channel_id AS token FROM channel_members WHERE user_id = $1
       UNION ALL
       SELECT 'sp:' || space_id AS token FROM wiki_space_grants WHERE user_id = $1
       UNION ALL
       SELECT 'doc:' || doc_id AS token FROM doc_grants WHERE user_id = $1`,
      [userId],
    );
    for (const r of grantRows.rows) scopes.push(r.token);
    return scopes;
  });
}

async function postCheckDocsRls(
  appRlsPool: Pool,
  workspaceId: string,
  userId: string,
  candidateIds: string[],
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set();
  return withTenantRls(appRlsPool, workspaceId, async (client) => {
    const mem = await client.query<{ role: string }>(
      `SELECT role FROM workspace_memberships WHERE user_id = $1`,
      [userId],
    );
    const role = mem.rows[0]?.role;
    if (!role) return new Set();

    const res = await client.query<{ id: string }>(
      `SELECT d.id
       FROM search_corpus d
       LEFT JOIN channels ch ON d.kind = 'MESSAGE' AND ch.id = d.channel_id
       LEFT JOIN wiki_spaces ws ON d.kind = 'WIKI_PAGE' AND ws.id = d.space_id
       WHERE d.id = ANY($2::text[])
         AND d.deleted_at IS NULL
         AND d.is_archived = FALSE
         AND (
           (d.kind = 'MESSAGE' AND (
             (ch.visibility = 'PUBLIC' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = d.channel_id AND cm.user_id = $1)
           ))
           OR (d.kind = 'WIKI_PAGE' AND (
             (ws.visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM wiki_space_grants sg WHERE sg.space_id = d.space_id AND sg.user_id = $1)
           ))
           OR (d.kind = 'DOC' AND (
             (d.doc_visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM doc_grants dg WHERE dg.doc_id = d.id AND dg.user_id = $1)
           ))
         )`,
      [userId, candidateIds, role],
    );
    return new Set(res.rows.map((r) => r.id));
  });
}

async function batchInsert<T>(
  pool: Pool,
  table: string,
  columns: string[],
  rows: T[],
  toValues: (row: T) => unknown[],
  chunkSize = 1000,
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const slice = rows.slice(offset, offset + chunkSize);
    const params: unknown[] = [];
    const placeholders: string[] = [];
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

async function queryPgFtsRls(
  appRlsPool: Pool,
  workspaceId: string,
  userId: string,
  query: string,
  limit = 20,
): Promise<string[]> {
  return withTenantRls(appRlsPool, workspaceId, async (client) => {
    const mem = await client.query<{ role: string }>(
      `SELECT role FROM workspace_memberships WHERE user_id = $1`,
      [userId],
    );
    const role = mem.rows[0]?.role;
    if (!role) return [];

    const res = await client.query<{ id: string }>(
      `SELECT d.id,
              ts_headline('simple', d.content, websearch_to_tsquery('simple', vn_fold($2)), 'MaxWords=18,MinWords=6') AS snippet,
              (
                ts_rank_cd(d.tsv_vn, websearch_to_tsquery('simple', vn_fold($2)))
                + CASE WHEN d.tsv_vn @@ phraseto_tsquery('simple', vn_fold($2)) THEN 1.0 ELSE 0.0 END
              ) AS score
       FROM search_corpus d
       LEFT JOIN channels ch ON d.kind = 'MESSAGE' AND ch.id = d.channel_id
       LEFT JOIN wiki_spaces ws ON d.kind = 'WIKI_PAGE' AND ws.id = d.space_id
       WHERE d.is_archived = FALSE
         AND d.deleted_at IS NULL
         AND d.tsv_vn @@ websearch_to_tsquery('simple', vn_fold($2))
         AND (
           (d.kind = 'MESSAGE' AND (
             (ch.visibility = 'PUBLIC' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = d.channel_id AND cm.user_id = $1)
           ))
           OR (d.kind = 'WIKI_PAGE' AND (
             (ws.visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM wiki_space_grants sg WHERE sg.space_id = d.space_id AND sg.user_id = $1)
           ))
           OR (d.kind = 'DOC' AND (
             (d.doc_visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM doc_grants dg WHERE dg.doc_id = d.id AND dg.user_id = $1)
           ))
         )
       ORDER BY score DESC
       LIMIT $4`,
      [userId, query, role, limit],
    );
    return res.rows.map((r) => r.id);
  });
}

async function queryPgHybridFtsTrgmRls(
  appRlsPool: Pool,
  workspaceId: string,
  userId: string,
  query: string,
  limit = 20,
): Promise<string[]> {
  return withTenantRls(appRlsPool, workspaceId, async (client) => {
    const mem = await client.query<{ role: string }>(
      `SELECT role FROM workspace_memberships WHERE user_id = $1`,
      [userId],
    );
    const role = mem.rows[0]?.role;
    if (!role) return [];

    // Bước 1 (tối ưu chuẩn production cho PG): ưu tiên GIN tsvector trước (< 5 ms khi khớp từ/không dấu)
    const ftsRes = await client.query<{ id: string }>(
      `SELECT d.id,
              (
                ts_rank_cd(d.tsv_vn, websearch_to_tsquery('simple', vn_fold($2)))
                + CASE WHEN d.tsv_vn @@ phraseto_tsquery('simple', vn_fold($2)) THEN 1.0 ELSE 0.0 END
              ) AS score
       FROM search_corpus d
       LEFT JOIN channels ch ON d.kind = 'MESSAGE' AND ch.id = d.channel_id
       LEFT JOIN wiki_spaces ws ON d.kind = 'WIKI_PAGE' AND ws.id = d.space_id
       WHERE d.is_archived = FALSE
         AND d.deleted_at IS NULL
         AND d.tsv_vn @@ websearch_to_tsquery('simple', vn_fold($2))
         AND (
           (d.kind = 'MESSAGE' AND (
             (ch.visibility = 'PUBLIC' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = d.channel_id AND cm.user_id = $1)
           ))
           OR (d.kind = 'WIKI_PAGE' AND (
             (ws.visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM wiki_space_grants sg WHERE sg.space_id = d.space_id AND sg.user_id = $1)
           ))
           OR (d.kind = 'DOC' AND (
             (d.doc_visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM doc_grants dg WHERE dg.doc_id = d.id AND dg.user_id = $1)
           ))
         )
       ORDER BY score DESC
       LIMIT $4`,
      [userId, query, role, limit],
    );
    if (ftsRes.rows.length > 0) {
      return ftsRes.rows.map((r) => r.id);
    }

    // Bước 2 (fallback pg_trgm khi có lỗi gõ phím làm tsvector trả 0 kết quả)
    await client.query("SET LOCAL pg_trgm.word_similarity_threshold = 0.56");
    const trgmRes = await client.query<{ id: string }>(
      `SELECT d.id,
              word_similarity(vn_fold($2), d.folded_text) AS score
       FROM search_corpus d
       LEFT JOIN channels ch ON d.kind = 'MESSAGE' AND ch.id = d.channel_id
       LEFT JOIN wiki_spaces ws ON d.kind = 'WIKI_PAGE' AND ws.id = d.space_id
       WHERE d.is_archived = FALSE
         AND d.deleted_at IS NULL
         AND d.folded_text %> vn_fold($2)
         AND (
           (d.kind = 'MESSAGE' AND (
             (ch.visibility = 'PUBLIC' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = d.channel_id AND cm.user_id = $1)
           ))
           OR (d.kind = 'WIKI_PAGE' AND (
             (ws.visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM wiki_space_grants sg WHERE sg.space_id = d.space_id AND sg.user_id = $1)
           ))
           OR (d.kind = 'DOC' AND (
             (d.doc_visibility = 'WORKSPACE' AND $3 <> 'GUEST')
             OR EXISTS (SELECT 1 FROM doc_grants dg WHERE dg.doc_id = d.id AND dg.user_id = $1)
           ))
         )
       ORDER BY score DESC
       LIMIT $4`,
      [userId, query, role, limit],
    );
    return trgmRes.rows.map((r) => r.id);
  });
}

function buildMeiliFilter(workspaceId: string, scopes: string[]): string {
  const quoted = scopes.map((s) => `"${s}"`).join(", ");
  return `workspace_id = "${workspaceId}" AND is_archived = false AND acl_tokens IN [${quoted}]`;
}

async function main(): Promise<void> {
  const criteriaRaw = fs.readFileSync(CRITERIA_PATH, "utf8");
  const criteriaSha256 = crypto.createHash("sha256").update(criteriaRaw).digest("hex");
  const criteria = JSON.parse(criteriaRaw) as {
    minIterations: number;
    queriesPerScopePerIteration: number;
    meilisearchThresholds: { p95MaxMs: number; p99MaxMs: number };
  };

  console.log(`[SPIKE-03B] Locked criteria SHA-256: ${criteriaSha256}`);
  console.log(`[SPIKE-03B] Generating deterministic 50,000-doc Vietnamese corpus...`);
  const world = generateWorld();

  console.log(`[SPIKE-03B] Starting isolated Docker containers (${PG_CONTAINER}, ${MEILI_CONTAINER})...`);
  await startCleanContainers();

  const superPool = new Pool({ connectionString: PG_SUPER_URL, max: 10 });
  let appRlsPool: Pool | null = null;
  const meili = new MeiliSearch({ host: MEILI_URL, apiKey: MEILI_MASTER_KEY });

  try {
    const pgVersionRow = await superPool.query<{ version: string }>("SHOW server_version");
    const meiliVersion = await meili.getVersion();
    const dockerVersion = dockerExec(["version", "--format", "{{.Server.Version}}"]);

    const idleMemPg = getContainerMemMiB(PG_CONTAINER);
    const idleMemMeili = getContainerMemMiB(MEILI_CONTAINER);

    const schemaSql = fs.readFileSync(SCHEMA_PATH, "utf8");

    const roundsOutput: Array<Record<string, unknown>> = [];
    const meiliIndexName = "spike03b_docs_folded";

    // Aggregate latency arrays across all 3 rounds per scope & engine
    const aggLatencies: Record<string, Record<number, number[]>> = {
      meili_engine_only: { 100: [], 300: [], 500: [] },
      meili_hybrid_e2e: { 100: [], 300: [], 500: [] },
      pg_fts_rls: { 100: [], 300: [], 500: [] },
      pg_hybrid_fts_trgm_rls: { 100: [], 300: [], 500: [] },
    };
    const aggFilterErrors: Record<number, number> = { 100: 0, 300: 0, 500: 0 };
    const filterByteSizes: Record<number, number> = { 100: 0, 300: 0, 500: 0 };
    let totalAclTrapLeaksInLatencyRuns = 0;

    const iterations = criteria.minIterations;
    const queriesPerScope = criteria.queriesPerScopePerIteration;

    for (let round = 1; round <= iterations; round++) {
      console.log(`\n=== [SPIKE-03B] ROUND ${round}/${iterations} ===`);

      // 1. Reset PostgreSQL schema & seed 50k rows + build GIN indexes
      await superPool.query(schemaSql);
      if (appRlsPool) await appRlsPool.end();
      appRlsPool = new Pool({ connectionString: PG_APP_RLS_URL, max: 10 });

      const pgSeedStart = performance.now();
      await batchInsert(superPool, "workspace_memberships", ["workspace_id", "user_id", "role"], world.memberships, (r) => [
        r.workspace_id,
        r.user_id,
        r.role,
      ]);
      await batchInsert(superPool, "channels", ["id", "workspace_id", "visibility"], world.channels, (r) => [
        r.id,
        r.workspace_id,
        r.visibility,
      ]);
      await batchInsert(
        superPool,
        "channel_members",
        ["workspace_id", "channel_id", "user_id"],
        world.channelMembers,
        (r) => [r.workspace_id, r.channel_id, r.user_id],
      );
      await batchInsert(superPool, "wiki_spaces", ["id", "workspace_id", "visibility"], world.wikiSpaces, (r) => [
        r.id,
        r.workspace_id,
        r.visibility,
      ]);
      await batchInsert(
        superPool,
        "wiki_space_grants",
        ["workspace_id", "space_id", "user_id"],
        world.wikiSpaceGrants,
        (r) => [r.workspace_id, r.space_id, r.user_id],
      );
      await batchInsert(superPool, "doc_grants", ["workspace_id", "doc_id", "user_id"], world.docGrants, (r) => [
        r.workspace_id,
        r.doc_id,
        r.user_id,
      ]);
      await batchInsert(
        superPool,
        "search_corpus",
        ["id", "workspace_id", "kind", "channel_id", "space_id", "doc_visibility", "is_archived", "title", "content"],
        world.docs,
        (r) => [
          r.id,
          r.workspace_id,
          r.kind,
          r.channel_id,
          r.space_id,
          r.doc_visibility,
          r.is_archived,
          r.title,
          r.content,
        ],
        1000,
      );
      const pgInsertMs = Number((performance.now() - pgSeedStart).toFixed(2));

      const pgGinFtsStart = performance.now();
      await superPool.query(`CREATE INDEX idx_search_corpus_tsv_vn ON search_corpus USING GIN (tsv_vn)`);
      const pgGinFtsMs = Number((performance.now() - pgGinFtsStart).toFixed(2));

      const pgGinTrgmStart = performance.now();
      await superPool.query(
        `CREATE INDEX idx_search_corpus_trgm ON search_corpus USING GIN (folded_text gin_trgm_ops)`,
      );
      const pgGinTrgmMs = Number((performance.now() - pgGinTrgmStart).toFixed(2));

      await superPool.query(`ANALYZE`);
      const pgTotalIndexMs = Number((performance.now() - pgSeedStart).toFixed(2));

      // Verify RLS blocks direct SELECT without app.workspace_id!
      const rlsLeakProbe = await appRlsPool.query("SELECT count(*)::int AS cnt FROM search_corpus");
      if (rlsLeakProbe.rows[0]?.cnt !== 0) {
        throw new Error(`RLS check failed: expected 0 rows without SET LOCAL, got ${rlsLeakProbe.rows[0]?.cnt}`);
      }

      // 2. Reset Meilisearch index & index all 50,000 docs
      try {
        const del = await meili.deleteIndex(meiliIndexName);
        await meili.waitForTask(del.taskUid, { timeOutMs: 60000, intervalMs: 25 });
      } catch {
        // ignore if missing
      }

      const meiliStart = performance.now();
      const createTask = await meili.createIndex(meiliIndexName, { primaryKey: "id" });
      await meili.waitForTask(createTask.taskUid, { timeOutMs: 60000, intervalMs: 20 });
      const idx = meili.index(meiliIndexName);
      const settingsTask = await idx.updateSettings({
        filterableAttributes: ["workspace_id", "acl_tokens", "kind", "is_archived"],
        searchableAttributes: ["title", "content", "title_folded", "content_folded"],
      });
      await meili.waitForTask(settingsTask.taskUid, { timeOutMs: 60000, intervalMs: 20 });

      const taskUids: number[] = [];
      const meiliChunkSize = 5000;
      for (let offset = 0; offset < world.docs.length; offset += meiliChunkSize) {
        const payload = world.docs.slice(offset, offset + meiliChunkSize).map((d) => ({
          id: d.id,
          workspace_id: d.workspace_id,
          kind: d.kind,
          is_archived: d.is_archived,
          acl_tokens: d.acl_tokens,
          title: d.title,
          content: d.content,
          title_folded: foldVietnamese(d.title),
          content_folded: foldVietnamese(d.content),
        }));
        const enq = await idx.addDocuments(payload);
        taskUids.push(enq.taskUid);
      }
      for (const uid of taskUids) {
        const finished = await meili.waitForTask(uid, { timeOutMs: 180000, intervalMs: 25 });
        if (finished.status !== "succeeded") {
          throw new Error(`Meilisearch indexing task ${uid} failed: ${JSON.stringify(finished.error)}`);
        }
      }
      const meiliTotalIndexMs = Number((performance.now() - meiliStart).toFixed(2));

      // Verify exact scope counts for USER_100, USER_300, USER_500
      const scopes100 = await getEffectiveReadScopesRls(appRlsPool, WS_1, USER_100);
      const scopes300 = await getEffectiveReadScopesRls(appRlsPool, WS_1, USER_300);
      const scopes500 = await getEffectiveReadScopesRls(appRlsPool, WS_1, USER_500);
      if (scopes100.length !== 100 || scopes300.length !== 300 || scopes500.length !== 500) {
        throw new Error(
          `Scope count mismatch: expected 100/300/500, got ${scopes100.length}/${scopes300.length}/${scopes500.length}`,
        );
      }

      // 3. Incremental single-doc update-to-searchable latency (20 updates per round on WS_1 granted docs)
      const pgUpdateSamples: number[] = [];
      const meiliUpdateSamples: number[] = [];
      for (let u = 0; u < 20; u++) {
        const target = world.docs[68 + u]; // restrictedDocIds[0..19] in WS_1, granted to USER_500
        if (target.workspace_id !== WS_1) {
          throw new Error(`Expected WS_1 doc for incremental update test, got ${target.workspace_id}`);
        }
        const marker = `capnhattucthoi${round}x${u}`;
        const nextContent = `${target.content} ${marker}`;

        const pgUpStart = performance.now();
        await withTenantRls(appRlsPool, WS_1, async (client) => {
          await client.query(`UPDATE search_corpus SET content = $1 WHERE id = $2`, [
            nextContent,
            target.id,
          ]);
        });
        const pgVerify = await queryPgFtsRls(appRlsPool, WS_1, USER_500, marker, 5);
        if (!pgVerify.includes(target.id)) {
          throw new Error(`PG update not immediately searchable for ${marker}`);
        }
        pgUpdateSamples.push(Number((performance.now() - pgUpStart).toFixed(2)));

        const meiliUpStart = performance.now();
        const upTask = await idx.updateDocuments([
          {
            id: target.id,
            content: nextContent,
            content_folded: foldVietnamese(nextContent),
          },
        ]);
        await meili.waitForTask(upTask.taskUid, { timeOutMs: 30000, intervalMs: 5 });
        const meiliVerify = await idx.search(marker, {
          filter: buildMeiliFilter(WS_1, scopes500),
          limit: 5,
        });
        if (!meiliVerify.hits.some((h) => h.id === target.id)) {
          throw new Error(`Meilisearch update not searchable after task succeeded for ${marker}`);
        }
        meiliUpdateSamples.push(Number((performance.now() - meiliUpStart).toFixed(2)));
      }

      // 4. Warmup before latency measurement
      for (let w = 0; w < 12; w++) {
        const q = LABELED_VN_QUERIES[w].query;
        await idx.search(q, { filter: buildMeiliFilter(WS_1, scopes300), limit: 20 });
        await queryPgFtsRls(appRlsPool, WS_1, USER_300, q, 20);
        await queryPgHybridFtsTrgmRls(appRlsPool, WS_1, USER_300, q, 20);
      }

      // 5. Measure query latencies across 100 / 300 / 500 ACL scopes
      const scopeUsers: Array<{ tier: 100 | 300 | 500; userId: string; scopes: string[] }> = [
        { tier: 100, userId: USER_100, scopes: scopes100 },
        { tier: 300, userId: USER_300, scopes: scopes300 },
        { tier: 500, userId: USER_500, scopes: scopes500 },
      ];

      const roundLatencies: Record<string, Record<number, LatencySummary>> = {
        meili_engine_only: {},
        meili_hybrid_e2e: {},
        pg_fts_rls: {},
        pg_hybrid_fts_trgm_rls: {},
      };

      for (const su of scopeUsers) {
        const prebuiltFilter = buildMeiliFilter(WS_1, su.scopes);
        filterByteSizes[su.tier] = Buffer.byteLength(prebuiltFilter, "utf8");

        const meiliOnlyArr: number[] = [];
        const meiliHybridArr: number[] = [];
        const pgFtsArr: number[] = [];
        const pgHybridArr: number[] = [];

        for (let qIdx = 0; qIdx < queriesPerScope; qIdx++) {
          const qObj = LABELED_VN_QUERIES[qIdx % LABELED_VN_QUERIES.length];
          const qText = qObj.query;

          // (a) Meilisearch engine + ACL filter
          const t0 = performance.now();
          try {
            const res = await idx.search(qText, {
              filter: prebuiltFilter,
              limit: 20,
              attributesToHighlight: ["title", "content"],
              highlightPreTag: "<mark>",
              highlightPostTag: "</mark>",
            });
            const dt = Number((performance.now() - t0).toFixed(2));
            meiliOnlyArr.push(dt);
            aggLatencies.meili_engine_only[su.tier].push(dt);
            for (const h of res.hits) {
              if (world.trapDocIds.has(String(h.id))) totalAclTrapLeaksInLatencyRuns++;
            }
          } catch (err) {
            aggFilterErrors[su.tier]++;
            console.error(`Meili filter error at tier ${su.tier}:`, err);
          }

          // (b) Meilisearch Hybrid E2E (Live PG scopes under FORCE RLS -> Meili batch 60 -> Live PG postCheck under FORCE RLS)
          const t1 = performance.now();
          try {
            const liveScopes = await getEffectiveReadScopesRls(appRlsPool, WS_1, su.userId);
            const liveFilter = buildMeiliFilter(WS_1, liveScopes);
            const rawRes = await idx.search(qText, {
              filter: liveFilter,
              limit: 60,
              attributesToHighlight: ["title", "content"],
              highlightPreTag: "<mark>",
              highlightPostTag: "</mark>",
            });
            const candidateIds = rawRes.hits.map((h) => String(h.id));
            const allowed = await postCheckDocsRls(appRlsPool, WS_1, su.userId, candidateIds);
            const verifiedHits = rawRes.hits.filter((h) => allowed.has(String(h.id))).slice(0, 20);
            const dt = Number((performance.now() - t1).toFixed(2));
            meiliHybridArr.push(dt);
            aggLatencies.meili_hybrid_e2e[su.tier].push(dt);
            for (const h of verifiedHits) {
              if (world.trapDocIds.has(String(h.id))) totalAclTrapLeaksInLatencyRuns++;
            }
          } catch (err) {
            aggFilterErrors[su.tier]++;
            console.error(`Meili hybrid error at tier ${su.tier}:`, err);
          }

          // (c) PostgreSQL FTS (tsvector + vn_fold + phrase boost) under FORCE RLS + live SQL ACL
          const t2 = performance.now();
          const pgFtsHits = await queryPgFtsRls(appRlsPool, WS_1, su.userId, qText, 20);
          const dtFts = Number((performance.now() - t2).toFixed(2));
          pgFtsArr.push(dtFts);
          aggLatencies.pg_fts_rls[su.tier].push(dtFts);
          for (const id of pgFtsHits) {
            if (world.trapDocIds.has(id)) totalAclTrapLeaksInLatencyRuns++;
          }

          // (d) PostgreSQL Hybrid (tsvector + unaccent/vn_fold + pg_trgm) under FORCE RLS + live SQL ACL
          const t3 = performance.now();
          const pgHybridHits = await queryPgHybridFtsTrgmRls(appRlsPool, WS_1, su.userId, qText, 20);
          const dtHybrid = Number((performance.now() - t3).toFixed(2));
          pgHybridArr.push(dtHybrid);
          aggLatencies.pg_hybrid_fts_trgm_rls[su.tier].push(dtHybrid);
          for (const id of pgHybridHits) {
            if (world.trapDocIds.has(id)) totalAclTrapLeaksInLatencyRuns++;
          }
        }

        roundLatencies.meili_engine_only[su.tier] = summarize(meiliOnlyArr);
        roundLatencies.meili_hybrid_e2e[su.tier] = summarize(meiliHybridArr);
        roundLatencies.pg_fts_rls[su.tier] = summarize(pgFtsArr);
        roundLatencies.pg_hybrid_fts_trgm_rls[su.tier] = summarize(pgHybridArr);
        console.log(
          `  [Round ${round} | ${su.tier} scopes] p95: MeiliOnly=${roundLatencies.meili_engine_only[su.tier].p95}ms, MeiliHybrid=${roundLatencies.meili_hybrid_e2e[su.tier].p95}ms, PG-FTS=${roundLatencies.pg_fts_rls[su.tier].p95}ms, PG-Hybrid=${roundLatencies.pg_hybrid_fts_trgm_rls[su.tier].p95}ms`,
        );
      }

      // 6. Measure post-index & post-query container RAM + storage footprint
      const memPgAfter = getContainerMemMiB(PG_CONTAINER);
      const memMeiliAfter = getContainerMemMiB(MEILI_CONTAINER);
      const pgSizeRows = await superPool.query<{
        table_bytes: string;
        indexes_bytes: string;
        tsv_idx_bytes: string;
        trgm_idx_bytes: string;
      }>(`
        SELECT
          pg_relation_size('search_corpus')::text AS table_bytes,
          pg_indexes_size('search_corpus')::text AS indexes_bytes,
          pg_relation_size('idx_search_corpus_tsv_vn')::text AS tsv_idx_bytes,
          pg_relation_size('idx_search_corpus_trgm')::text AS trgm_idx_bytes
      `);
      const meiliStats = await meili.getStats();

      const roundSummary = {
        round,
        indexingMs: {
          meilisearch50kTotalMs: meiliTotalIndexMs,
          postgres50kInsertOnlyMs: pgInsertMs,
          postgresGinTsvBuildMs: pgGinFtsMs,
          postgresGinTrgmBuildMs: pgGinTrgmMs,
          postgres50kTotalReadyMs: pgTotalIndexMs,
        },
        incrementalUpdateMs: {
          meilisearchSingleDoc: summarize(meiliUpdateSamples),
          postgresSingleDocSync: summarize(pgUpdateSamples),
        },
        memoryAndDisk: {
          postgresContainerMem: memPgAfter,
          meilisearchContainerMem: memMeiliAfter,
          postgresStorageMiB: {
            heapTableMiB: Number((Number(pgSizeRows.rows[0].table_bytes) / (1024 * 1024)).toFixed(2)),
            allIndexesMiB: Number((Number(pgSizeRows.rows[0].indexes_bytes) / (1024 * 1024)).toFixed(2)),
            ginTsvIndexMiB: Number((Number(pgSizeRows.rows[0].tsv_idx_bytes) / (1024 * 1024)).toFixed(2)),
            ginTrgmIndexMiB: Number((Number(pgSizeRows.rows[0].trgm_idx_bytes) / (1024 * 1024)).toFixed(2)),
          },
          meilisearchDatabaseMiB: Number((meiliStats.databaseSize / (1024 * 1024)).toFixed(2)),
        },
        latenciesMs: roundLatencies,
      };
      roundsOutput.push(roundSummary);
      console.log(
        `[Round ${round}] Index 50k: Meili=${meiliTotalIndexMs}ms, PG=${pgTotalIndexMs}ms | RAM: Meili=${memMeiliAfter.usedMiB}MiB, PG=${memPgAfter.usedMiB}MiB`,
      );
      console.log(
        `[Round ${round}] 500-scope p95: MeiliOnly=${roundLatencies.meili_engine_only[500].p95}ms, MeiliHybridE2E=${roundLatencies.meili_hybrid_e2e[500].p95}ms, PG-FTS=${roundLatencies.pg_fts_rls[500].p95}ms, PG-Hybrid=${roundLatencies.pg_hybrid_fts_trgm_rls[500].p95}ms`,
      );
    }

    // =========================================================================
    // INDEPENDENT VIETNAMESE QUALITY EVALUATION (56 LABELED QUERIES × 5 MODES)
    // =========================================================================
    console.log(`\n=== [SPIKE-03B] VIETNAMESE QUALITY EVALUATION (56 QUERIES) ===`);
    if (!appRlsPool) throw new Error("Missing appRlsPool");

    // Also build a control Meilisearch index WITHOUT folded fields ("meili_raw") to test RSK-015 directly,
    // and a PostgreSQL GIN index using built-in unaccent() WITHOUT custom đ->d replacement ("pg_fts_builtin_unaccent")
    const rawIndexName = "spike03b_docs_raw";
    const createRaw = await meili.createIndex(rawIndexName, { primaryKey: "id" });
    await meili.waitForTask(createRaw.taskUid);
    const rawIdx = meili.index(rawIndexName);
    const rawSettings = await rawIdx.updateSettings({
      filterableAttributes: ["workspace_id", "acl_tokens", "kind", "is_archived"],
      searchableAttributes: ["title", "content"],
    });
    await meili.waitForTask(rawSettings.taskUid);
    for (let offset = 0; offset < world.docs.length; offset += 5000) {
      const payload = world.docs.slice(offset, offset + 5000).map((d) => ({
        id: d.id,
        workspace_id: d.workspace_id,
        kind: d.kind,
        is_archived: d.is_archived,
        acl_tokens: d.acl_tokens,
        title: d.title,
        content: d.content,
      }));
      const t = await rawIdx.addDocuments(payload);
      await meili.waitForTask(t.taskUid, { timeOutMs: 180000, intervalMs: 25 });
    }

    await superPool.query(`
      ALTER TABLE search_corpus
      ADD COLUMN tsv_builtin_unaccent TSVECTOR
      GENERATED ALWAYS AS (to_tsvector('simple', builtin_unaccent_imm(title || ' ' || content))) STORED;
      CREATE INDEX idx_search_corpus_tsv_builtin ON search_corpus USING GIN (tsv_builtin_unaccent);
    `);

    const foldedIdx = meili.index(meiliIndexName);
    const scopesEval = await getEffectiveReadScopesRls(appRlsPool, WS_1, USER_300);
    const filterEval = buildMeiliFilter(WS_1, scopesEval);

    // Also verify built-in PostgreSQL unaccent('Đường dẫn đồng bộ') directly
    const unaccentCheck = await superPool.query<{ raw_out: string; vn_fold_out: string }>(
      `SELECT builtin_unaccent_imm('Đường dẫn đồng bộ') AS raw_out, vn_fold('Đường dẫn đồng bộ') AS vn_fold_out`,
    );

    type EvalEngineName =
      | "meili_folded"
      | "meili_raw"
      | "pg_fts_builtin_unaccent"
      | "pg_fts_vn_fold"
      | "pg_hybrid_fts_trgm";

    const engineNames: EvalEngineName[] = [
      "meili_folded",
      "meili_raw",
      "pg_fts_builtin_unaccent",
      "pg_fts_vn_fold",
      "pg_hybrid_fts_trgm",
    ];
    const categories: VnQueryCategory[] = [
      "unaccented",
      "d_stroke",
      "typo_tolerance",
      "compound_words",
    ];

    interface CategoryScore {
      total: number;
      passTop5: number;
      passTop1: number;
      passTop10: number;
      trapLeaks: number;
      failedQueries: Array<{ id: string; query: string; rank: number | null; topHitId: string | null }>;
    }

    const qualityMatrix: Record<EvalEngineName, Record<VnQueryCategory | "ALL", CategoryScore>> =
      {} as never;

    for (const eng of engineNames) {
      qualityMatrix[eng] = {} as never;
      for (const cat of [...categories, "ALL" as const]) {
        qualityMatrix[eng][cat] = {
          total: 0,
          passTop5: 0,
          passTop1: 0,
          passTop10: 0,
          trapLeaks: 0,
          failedQueries: [],
        };
      }
    }

    const runQualityQuery = async (eng: EvalEngineName, q: LabeledVnQuery): Promise<string[]> => {
      if (eng === "meili_folded") {
        const res = await foldedIdx.search(q.query, { filter: filterEval, limit: 10 });
        return res.hits.map((h) => String(h.id));
      }
      if (eng === "meili_raw") {
        const res = await rawIdx.search(q.query, { filter: filterEval, limit: 10 });
        return res.hits.map((h) => String(h.id));
      }
      if (eng === "pg_fts_builtin_unaccent") {
        return withTenantRls(appRlsPool!, WS_1, async (client) => {
          const res = await client.query<{ id: string }>(
            `SELECT d.id,
                    ts_rank_cd(d.tsv_builtin_unaccent, websearch_to_tsquery('simple', builtin_unaccent_imm($2))) AS score
             FROM search_corpus d
             LEFT JOIN channels ch ON d.kind = 'MESSAGE' AND ch.id = d.channel_id
             LEFT JOIN wiki_spaces ws ON d.kind = 'WIKI_PAGE' AND ws.id = d.space_id
             WHERE d.is_archived = FALSE
               AND d.deleted_at IS NULL
               AND d.tsv_builtin_unaccent @@ websearch_to_tsquery('simple', builtin_unaccent_imm($2))
               AND (
                 (d.kind = 'MESSAGE' AND (ch.visibility = 'PUBLIC' OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = d.channel_id AND cm.user_id = $1)))
                 OR (d.kind = 'WIKI_PAGE' AND (ws.visibility = 'WORKSPACE' OR EXISTS (SELECT 1 FROM wiki_space_grants sg WHERE sg.space_id = d.space_id AND sg.user_id = $1)))
                 OR (d.kind = 'DOC' AND (d.doc_visibility = 'WORKSPACE' OR EXISTS (SELECT 1 FROM doc_grants dg WHERE dg.doc_id = d.id AND dg.user_id = $1)))
               )
             ORDER BY score DESC
             LIMIT 10`,
            [USER_300, q.query],
          );
          return res.rows.map((r) => r.id);
        });
      }
      if (eng === "pg_fts_vn_fold") {
        return queryPgFtsRls(appRlsPool!, WS_1, USER_300, q.query, 10);
      }
      return queryPgHybridFtsTrgmRls(appRlsPool!, WS_1, USER_300, q.query, 10);
    };

    for (const q of LABELED_VN_QUERIES) {
      for (const eng of engineNames) {
        const hits = await runQualityQuery(eng, q);
        const idxZero = hits.indexOf(q.targetDocId);
        const rank = idxZero >= 0 ? idxZero + 1 : null;
        const leaks = hits.filter((id) => world.trapDocIds.has(id)).length;

        for (const bucket of [qualityMatrix[eng][q.category], qualityMatrix[eng].ALL]) {
          bucket.total++;
          bucket.trapLeaks += leaks;
          if (rank === 1) bucket.passTop1++;
          if (rank !== null && rank <= 5) {
            bucket.passTop5++;
          } else {
            bucket.failedQueries.push({
              id: q.id,
              query: q.query,
              rank,
              topHitId: hits[0] ?? null,
            });
          }
          if (rank !== null && rank <= 10) bucket.passTop10++;
        }
      }
    }

    // Aggregate latency summary across all 3 rounds (360 queries per tier = 1,080 queries per engine)
    const combinedLatencies: Record<string, Record<number, LatencySummary>> = {};
    for (const [eng, byTier] of Object.entries(aggLatencies)) {
      combinedLatencies[eng] = {
        100: summarize(byTier[100]),
        300: summarize(byTier[300]),
        500: summarize(byTier[500]),
      };
    }

    const meiliWorstP95 = Math.max(
      combinedLatencies.meili_engine_only[100].p95,
      combinedLatencies.meili_engine_only[300].p95,
      combinedLatencies.meili_engine_only[500].p95,
      combinedLatencies.meili_hybrid_e2e[100].p95,
      combinedLatencies.meili_hybrid_e2e[300].p95,
      combinedLatencies.meili_hybrid_e2e[500].p95,
    );
    const meiliWorstP99 = Math.max(
      combinedLatencies.meili_engine_only[100].p99,
      combinedLatencies.meili_engine_only[300].p99,
      combinedLatencies.meili_engine_only[500].p99,
      combinedLatencies.meili_hybrid_e2e[100].p99,
      combinedLatencies.meili_hybrid_e2e[300].p99,
      combinedLatencies.meili_hybrid_e2e[500].p99,
    );
    const totalMeiliErrors = aggFilterErrors[100] + aggFilterErrors[300] + aggFilterErrors[500];

    const finalReport = {
      spikeId: "SPIKE-03B",
      executedAt: new Date().toISOString(),
      criteriaSha256,
      machine: {
        platform: `${os.platform()} ${os.release()} (${os.arch()})`,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        logicalCores: os.cpus().length,
        totalRamGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
        nodeVersion: process.version,
        dockerServerVersion: dockerVersion,
        postgresVersion: pgVersionRow.rows[0]?.version ?? "unknown",
        meilisearchVersion: meiliVersion.pkgVersion,
      },
      idleContainerMemory: {
        postgres: idleMemPg,
        meilisearch: idleMemMeili,
      },
      filterExpressionByteSizes: filterByteSizes,
      filterOrQueryLengthErrors: aggFilterErrors,
      aclTrapLeaksAcrossAllRuns: totalAclTrapLeaksInLatencyRuns,
      combinedLatenciesAcross3Rounds: combinedLatencies,
      thresholdEvaluation: {
        p95ThresholdMs: criteria.meilisearchThresholds.p95MaxMs,
        p99ThresholdMs: criteria.meilisearchThresholds.p99MaxMs,
        meiliWorstP95IncludingHybridPostCheckMs: meiliWorstP95,
        meiliWorstP99IncludingHybridPostCheckMs: meiliWorstP99,
        totalFilterOrQueryLengthErrors: totalMeiliErrors,
        passesPreCommittedThresholds:
          meiliWorstP95 < criteria.meilisearchThresholds.p95MaxMs &&
          meiliWorstP99 < criteria.meilisearchThresholds.p99MaxMs &&
          totalMeiliErrors === 0,
      },
      postgresBuiltinUnaccentProbe: unaccentCheck.rows[0],
      vietnameseQuality56Queries: qualityMatrix,
      rounds: roundsOutput,
    };

    fs.writeFileSync(OUTPUT_JSON_PATH, `${JSON.stringify(finalReport, null, 2)}\n`, "utf8");
    console.log(`\n[SPIKE-03B] Saved full raw results to ${OUTPUT_JSON_PATH}`);
    console.log(JSON.stringify(finalReport.thresholdEvaluation, null, 2));
    for (const eng of engineNames) {
      const all = qualityMatrix[eng].ALL;
      console.log(
        `[Quality ${eng}] ALL=${all.passTop5}/${all.total} (Top1=${all.passTop1}) | ` +
          `unaccented=${qualityMatrix[eng].unaccented.passTop5}/14 | ` +
          `d_stroke=${qualityMatrix[eng].d_stroke.passTop5}/14 | ` +
          `typo=${qualityMatrix[eng].typo_tolerance.passTop5}/14 | ` +
          `compound=${qualityMatrix[eng].compound_words.passTop5}/14 | leaks=${all.trapLeaks}`,
      );
    }
  } finally {
    if (appRlsPool) await appRlsPool.end().catch(() => {});
    await superPool.end().catch(() => {});
    stopContainers();
  }
}

main().catch((err) => {
  console.error("[SPIKE-03B] FATAL:", err);
  stopContainers();
  process.exit(1);
});
