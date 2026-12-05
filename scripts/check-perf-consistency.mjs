import fs from "node:fs";

function readText(file) {
  return fs.readFileSync(file, "utf8");
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function normalizeNumText(val) {
  return String(val).replace(".", ",");
}

const readme = readText("README.md");
const loadReport = readText("docs/05-quality/load-test-report.md");
const baselineRls = readText("docs/05-quality/baseline-rls.md");
const riskReg = readText("docs/08-project/risk-register.md");
const deployGuide = readText("docs/04-operations/deployment-guide.md");

const meiliOpt = readJson("docs/05-quality/benchmark-gd5-meili-opt.json");
const indexerScaling = readJson("docs/05-quality/benchmark-gd5-indexer-scaling.json");
const writeImpact = readJson("docs/05-quality/benchmark-gd5-write-impact.json");
const composeNet = readJson("docs/05-quality/benchmark-compose-net-results.json");

const errors = [];

function assertAbsent(text, label, forbiddenTokens) {
  for (const tok of forbiddenTokens) {
    if (text.includes(tok)) {
      errors.push(`${label}: contains stale metric "${tok}"`);
    }
  }
}

function assertPresentAll(text, label, tokens) {
  for (const tok of tokens) {
    if (!text.includes(tok)) {
      errors.push(`${label}: missing expected metric "${tok}"`);
    }
  }
}

// 1. Chặn tái xuất hiện số cũ trước tách tiến trình GĐ3c hoặc kích thước worker cũ
assertAbsent(readme, "README.md", ["174.32 ms", "243.78 ms", "328.08 ms", "317MB"]);
assertAbsent(riskReg, "docs/08-project/risk-register.md", [
  "174,32 ms",
  "243,78 ms",
  "p95 = 7,97 ms",
]);

// 2. Đối chiếu từng con số chính trong README với báo cáo gốc tương ứng
assertPresentAll(readme, "README.md", [
  "149,53 ms",
  "191,48 ms",
  "313,17 ms",
  "321,57 ms",
  "468,25 ms",
  "553,15 ms",
  "283.81 msg/s",
  "47,68 ms",
  "1.283,1 batches/s",
  "77,57 ms",
  "14.214",
  "93,02 ms",
  "24,58..25,35 ms",
  "6,74..7,83 ms",
  "170,2 ev/s",
  "31/36",
  "347MB",
  "292MB",
  "316MB",
  "314MB",
]);

// Đối chiếu với load-test-report.md
assertPresentAll(loadReport, "load-test-report.md", [
  "149,53",
  "191,48",
  "313,17",
  "321,57",
  "468,25",
  "553,15",
  "47,68",
  "1.283,1",
  "77,57",
  "14.214",
  "93,02",
  "25,35",
  "7,83",
  "170,2",
]);

// Đối chiếu với baseline-rls.md & deployment-guide.md & risk-register.md
assertPresentAll(baselineRls, "baseline-rls.md", ["283,81", "7.729 / 15.555"]);
assertPresentAll(deployGuide, "deployment-guide.md", ["347 MB", "292 MB", "316 MB", "314 MB"]);
assertPresentAll(riskReg, "risk-register.md", [
  "149,53 ms",
  "191,48 ms",
  "283,81 msg/s",
  "24,58..25,35 ms",
  "6,74..7,83 ms",
  "170,2 ev/s",
  "31/36",
]);

// 3. Đối chiếu JSON thực nghiệm GĐ5 với markdown
const opt500P95 = normalizeNumText(meiliOpt.combined50k.scopes500.afterAdaptiveBatch.totalHttp.p95);
const opt500MeiliP95 = normalizeNumText(
  meiliOpt.combined50k.scopes500.afterAdaptiveBatch.meili.p95,
);
const opt300P95 = normalizeNumText(meiliOpt.combined50k.scopes300.afterAdaptiveBatch.totalHttp.p95);
const opt100MeiliP95 = normalizeNumText(
  meiliOpt.combined50k.scopes100.afterAdaptiveBatch.meili.p95,
);
const max1Worker = normalizeNumText(writeImpact.combined.hotChannel20x100.indexerThroughputEventsPerSecMax);
const avg1Worker = normalizeNumText(indexerScaling.oneWorker.avgIndexerEventsPerSec);
const avg2Worker = normalizeNumText(indexerScaling.twoShardedWorkers.avgIndexerEventsPerSec);
const peak1Worker = String(indexerScaling.oneWorker.peakQueueDepthMax);
const peak2Worker = String(indexerScaling.twoShardedWorkers.peakQueueDepthMax);

for (const token of [
  opt500P95,
  opt500MeiliP95,
  opt300P95,
  opt100MeiliP95,
  max1Worker,
  avg1Worker,
  avg2Worker,
  peak1Worker,
  peak2Worker,
]) {
  assertPresentAll(loadReport, "load-test-report.md (JSON parity)", [token]);
  assertPresentAll(readme, "README.md (JSON parity)", [token]);
}

// 4. Kiểm tra bảng "## 0. Kết quả Hiện hành" và đánh dấu mục cũ "đã được thay thế"
const startIdx = loadReport.indexOf("## 0. Kết quả Hiện hành");
const endIdx = loadReport.indexOf("## 1. Cấu hình Máy");
if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
  errors.push('load-test-report.md: missing "## 0. Kết quả Hiện hành" summary table at top');
} else {
  const activeTableSection = loadReport.slice(startIdx, endIdx);
  assertPresentAll(activeTableSection, "load-test-report.md §0", [
    "macOS Host",
    "Linux Docker Compose",
    "149,53 ms",
    normalizeNumText(composeNet.load500Ws.p50MedianMs),
    normalizeNumText(composeNet.load500Ws.p95MedianMs),
    normalizeNumText(composeNet.containerStats.after["nhcomposenet-gateway-nodelay-1"].usedMiB),
    normalizeNumText(composeNet.internalHttp.hydrateBatchRange.afterNoDelayP50Median),
    normalizeNumText(composeNet.internalHttp.hydrateBatchRange.afterNoDelayP95Median),
    normalizeNumText(composeNet.wsHydrateE2e.afterNoDelayP50Median),
    normalizeNumText(composeNet.wsHydrateE2e.afterNoDelayP95Median),
    opt500P95,
    opt500MeiliP95,
    max1Worker,
    avg1Worker,
    avg2Worker,
    peak1Worker,
    peak2Worker,
    "47,68 ms",
    "1.283,1 batches/s",
    "77,57 ms",
    "14.214",
    "93,02 ms",
  ]);
}

if (!loadReport.toLowerCase().includes("đã được thay thế")) {
  errors.push('load-test-report.md: superseded sections must be marked "đã được thay thế"');
}

if (errors.length > 0) {
  console.error("Performance consistency check failed:\n" + errors.map((e) => ` - ${e}`).join("\n"));
  process.exit(1);
}

console.log(
  "Performance consistency check passed: README.md, load-test-report.md, baseline-rls.md, deployment-guide.md, risk-register.md, and GĐ5 JSON reports are aligned.",
);
