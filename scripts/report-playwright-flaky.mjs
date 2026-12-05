import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPORT_PATH = "test-results/playwright-report.json";

export function extractPlaywrightOutcomes(report) {
  const flaky = [];
  const failed = [];
  let total = 0;
  let passedFirstTry = 0;

  function walkSuite(suite, parentTitles = []) {
    const titles = suite.title ? [...parentTitles, suite.title] : parentTitles;
    for (const spec of suite.specs ?? []) {
      const fullTitle = [...titles, spec.title].filter(Boolean).join(" > ");
      for (const testCase of spec.tests ?? []) {
        total += 1;
        const results = Array.isArray(testCase.results) ? testCase.results : [];
        const status = testCase.status;
        const isFlaky =
          status === "flaky" ||
          (results.length > 1 &&
            results.some((r) => r.status !== "passed") &&
            results[results.length - 1]?.status === "passed");
        if (isFlaky) {
          flaky.push({
            title: fullTitle,
            file: spec.file ?? suite.file ?? "unknown",
            line: spec.line ?? null,
            attempts: results.length,
            errors: results
              .filter((r) => r.status !== "passed")
              .map((r) => r.error?.message ?? r.status)
              .slice(0, 2),
          });
        } else if (status === "unexpected" || results[results.length - 1]?.status === "failed") {
          failed.push({
            title: fullTitle,
            file: spec.file ?? suite.file ?? "unknown",
            line: spec.line ?? null,
            attempts: results.length,
          });
        } else if (status === "expected") {
          passedFirstTry += 1;
        }
      }
    }
    for (const child of suite.suites ?? []) {
      walkSuite(child, titles);
    }
  }

  for (const suite of report.suites ?? []) {
    walkSuite(suite, []);
  }

  return { total, passedFirstTry, flaky, failed };
}

function escapeWorkflowProperty(value) {
  return String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

function escapeWorkflowMessage(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeMarkdownCell(value) {
  return String(value).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function main() {
  const args = process.argv.slice(2);
  const failOnFlaky = args.includes("--fail-on-flaky");
  const reportArg = args.find((a) => !a.startsWith("-"));
  const reportPath = path.resolve(reportArg ?? DEFAULT_REPORT_PATH);

  if (!fs.existsSync(reportPath)) {
    console.log(`Playwright JSON report not found at ${reportPath} (skipping flaky check).`);
    return;
  }

  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const summary = extractPlaywrightOutcomes(report);

  console.log(
    JSON.stringify(
      {
        reportPath,
        totalTests: summary.total,
        passedFirstTry: summary.passedFirstTry,
        flakyCount: summary.flaky.length,
        failedCount: summary.failed.length,
        flakyTests: summary.flaky,
        failedTests: summary.failed,
      },
      null,
      2,
    ),
  );

  if (process.env.GITHUB_ACTIONS === "true") {
    for (const item of summary.flaky) {
      const safeFile = escapeWorkflowProperty(item.file);
      const loc = item.line ? `file=${safeFile},line=${Number(item.line)}` : `file=${safeFile}`;
      const msg = escapeWorkflowMessage(
        `Flaky Playwright test (${item.attempts} attempts): ${item.title}`,
      );
      console.log(`::warning ${loc}::${msg}`);
    }
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      "### Playwright Flaky Test Summary",
      `- Total: **${summary.total}** | Passed 1st try: **${summary.passedFirstTry}** | Flaky (passed on retry): **${summary.flaky.length}** | Failed: **${summary.failed.length}**`,
    ];
    if (summary.flaky.length > 0) {
      lines.push("", "| Test | File | Attempts | First Failure |", "|---|---|---:|---|");
      for (const item of summary.flaky) {
        const firstErr = escapeMarkdownCell((item.errors[0] ?? "").slice(0, 120));
        const safeTitle = escapeMarkdownCell(item.title);
        const safeFile = escapeMarkdownCell(`${item.file}:${item.line ?? ""}`);
        lines.push(`| ${safeTitle} | \`${safeFile}\` | ${item.attempts} | ${firstErr} |`);
      }
    }
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  }

  if (failOnFlaky && summary.flaky.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
