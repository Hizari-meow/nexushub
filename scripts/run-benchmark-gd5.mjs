import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

function runDocker(args, opts = {}) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function parseMemMiB(memUsageField) {
  // Ví dụ: "148.2MiB / 768MiB" hoặc "1.12GiB / 2GiB"
  const usedPart = (memUsageField.split("/")[0] ?? "").trim();
  const match = usedPart.match(/^([\d.]+)\s*([KMG]i?B|B)$/i);
  if (!match) return 0;
  const val = Number(match[1]);
  const unit = match[2].toUpperCase();
  if (unit.startsWith("G")) return Number((val * 1024).toFixed(2));
  if (unit.startsWith("M")) return Number(val.toFixed(2));
  if (unit.startsWith("K")) return Number((val / 1024).toFixed(2));
  return Number((val / (1024 * 1024)).toFixed(2));
}

function captureContainerStats(projectName) {
  const out = runDocker([
    "stats",
    "--no-stream",
    "--format",
    "{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}",
  ]);
  const stats = {};
  for (const line of out.trim().split("\n")) {
    if (!line.startsWith(projectName)) continue;
    const [name, memUsage, cpuPerc] = line.split("|");
    stats[name] = {
      rawMem: memUsage,
      usedMiB: parseMemMiB(memUsage),
      cpuPerc,
    };
  }
  return stats;
}

const projectName = "nhgd5bench";
const composeFile = path.resolve(".docker-compose.bench-gd5.tmp.yml");
const workerScriptAbs = path.resolve("scripts/bench-gd5-container-worker.mjs");
const outputJsonPath = path.resolve("docs/05-quality/benchmark-gd5-results.json");

const pgOwnerPass = "gd5_bench_pg_owner_strong_secret_2026";
const pgSchemaPass = "gd5_bench_pg_schema_strong_secret_2026";
const pgAppPass = "gd5_bench_pg_app_strong_secret_2026";
const pgAuthPass = "gd5_bench_pg_auth_strong_secret_2026";
const pgWorkerPass = "gd5_bench_pg_worker_strong_secret_2026";
const pgSearchIdxPass = "gd5_bench_pg_sidx_strong_secret_2026";
const redisPass = "gd5_bench_redis_strong_secret_2026";
const meiliMasterKey = "gd5_bench_meili_master_strong_secret_key_2026";
const jwtSecret = "gd5_bench_jwt_signing_strong_secret_key_minimum_32b";
const internalSecret = "gd5_bench_internal_api_strong_secret_key_minimum_32b";

function buildComposeYaml(
  keys = {
    searchKey: "pending",
    searchKeyUid: "00000000-0000-4000-8800-000000000001",
    indexerKey: "pending",
  },
  workerShardOpts = { workerCount: 1, workerIndex: 0 },
) {
  return `services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: nexushub_owner
      POSTGRES_PASSWORD: ${pgOwnerPass}
      POSTGRES_DB: nexushub
    networks:
      - gd5_internal
    mem_limit: 1024m
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U nexushub_owner -d nexushub"]
      interval: 2s
      timeout: 3s
      retries: 20

  redis:
    image: redis:7.2-alpine
    command: ["redis-server", "--requirepass", "${redisPass}", "--appendonly", "no"]
    environment:
      REDISCLI_AUTH: ${redisPass}
    networks:
      - gd5_internal
    mem_limit: 512m
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 2s
      timeout: 3s
      retries: 20

  meilisearch:
    image: getmeili/meilisearch:v1.12
    environment:
      MEILI_ENV: production
      MEILI_MASTER_KEY: ${meiliMasterKey}
      MEILI_NO_ANALYTICS: "true"
    networks:
      - gd5_internal
    mem_limit: 768m
    healthcheck:
      test: ["CMD-SHELL", "wget -q --spider http://127.0.0.1:7700/health || exit 1"]
      interval: 2s
      timeout: 3s
      retries: 20

  migrate:
    image: nexushub/api:prod
    profiles: ["init"]
    command: ["node", "node_modules/@nexushub/db/dist/migrate-cli.js"]
    environment:
      NODE_ENV: production
      PG_HOST: postgres
      PG_PORT: "5432"
      PG_DB: nexushub
      PG_OWNER_USER: nexushub_owner
      PG_OWNER_PASS: ${pgOwnerPass}
      PG_SCHEMA_OWNER_USER: nexushub_schema_owner
      PG_SCHEMA_OWNER_PASS: ${pgSchemaPass}
      PG_APP_PASS: ${pgAppPass}
      PG_AUTH_PASS: ${pgAuthPass}
      PG_WORKER_PASS: ${pgWorkerPass}
      PG_SEARCH_INDEXER_PASS: ${pgSearchIdxPass}
      REDIS_PASSWORD: ${redisPass}
    networks:
      - gd5_internal

  meili-init:
    image: nexushub/api:prod
    profiles: ["init"]
    command:
      [
        "node",
        "-e",
        "Promise.all([import('@nexushub/shared'),import('@nexushub/shared/meili-client')]).then(async ([s,m])=>{s.assertProductionSecurityConfig('meili-bootstrap');const r=await m.bootstrapMeiliScopedKeys({host:m.resolveMeiliUrlFromEnv(),masterKey:process.env.MEILI_MASTER_KEY});console.log(JSON.stringify(r));}).catch(e=>{console.error(e);process.exit(1)})",
      ]
    environment:
      NODE_ENV: production
      MEILI_URL: http://meilisearch:7700
      MEILI_MASTER_KEY: ${meiliMasterKey}
    networks:
      - gd5_internal

  api:
    image: nexushub/api:prod
    environment:
      NODE_ENV: production
      API_PORT: "3100"
      PG_HOST: postgres
      PG_PORT: "5432"
      PG_DB: nexushub
      PG_APP_USER: app_rls_user
      PG_APP_PASS: ${pgAppPass}
      PG_AUTH_USER: auth_lookup_user
      PG_AUTH_PASS: ${pgAuthPass}
      REDIS_HOST: redis
      REDIS_PORT: "6379"
      REDIS_PASSWORD: ${redisPass}
      MEILI_URL: http://meilisearch:7700
      MEILI_SEARCH_KEY: ${keys.searchKey}
      MEILI_SEARCH_KEY_UID: ${keys.searchKeyUid}
      JWT_SECRET: ${jwtSecret}
      INTERNAL_API_SECRET: ${internalSecret}
      COOKIE_SECURE: "true"
      ALLOWED_WS_ORIGINS: https://bench.nexushub.internal
      CHAT_RATE_LIMIT_MAX: "100000"
      SEARCH_RATE_LIMIT_MAX: "100000"
      SEARCH_BENCH_ALLOW_SQL_MODE_HEADER: "true"
    networks:
      - gd5_internal
    mem_limit: 512m
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3100/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20
      start_period: 3s

  worker:
    image: nexushub/worker:prod
    environment:
      NODE_ENV: production
      WORKER_PORT: "3102"
      PG_HOST: postgres
      PG_PORT: "5432"
      PG_DB: nexushub
      PG_WORKER_USER: worker_system_user
      PG_WORKER_PASS: ${pgWorkerPass}
      PG_SEARCH_INDEXER_USER: search_indexer_user
      PG_SEARCH_INDEXER_PASS: ${pgSearchIdxPass}
      REDIS_HOST: redis
      REDIS_PORT: "6379"
      REDIS_PASSWORD: ${redisPass}
      MEILI_URL: http://meilisearch:7700
      MEILI_INDEXER_KEY: ${keys.indexerKey}
      SEARCH_INDEX_POLL_MS: "50"
      SEARCH_INDEX_WORKER_COUNT: "${workerShardOpts.workerCount}"
      SEARCH_INDEX_WORKER_INDEX: "${workerShardOpts.workerIndex}"
    networks:
      - gd5_internal
    mem_limit: 512m
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3102/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20
      start_period: 3s

  worker2:
    image: nexushub/worker:prod
    profiles: ["scale2"]
    environment:
      NODE_ENV: production
      WORKER_PORT: "3103"
      PG_HOST: postgres
      PG_PORT: "5432"
      PG_DB: nexushub
      PG_WORKER_USER: worker_system_user
      PG_WORKER_PASS: ${pgWorkerPass}
      PG_SEARCH_INDEXER_USER: search_indexer_user
      PG_SEARCH_INDEXER_PASS: ${pgSearchIdxPass}
      REDIS_HOST: redis
      REDIS_PORT: "6379"
      REDIS_PASSWORD: ${redisPass}
      MEILI_URL: http://meilisearch:7700
      MEILI_INDEXER_KEY: ${keys.indexerKey}
      SEARCH_INDEX_POLL_MS: "50"
      SEARCH_INDEX_WORKER_COUNT: "2"
      SEARCH_INDEX_WORKER_INDEX: "1"
    networks:
      - gd5_internal
    mem_limit: 512m
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3103/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20
      start_period: 3s

  bench-driver:
    image: nexushub/worker:prod
    profiles: ["bench"]
    volumes:
      - ${workerScriptAbs}:/app/bench-gd5-container-worker.mjs:ro
    environment:
      NODE_ENV: production
      PG_HOST: postgres
      PG_PORT: "5432"
      PG_DB: nexushub
      PG_OWNER_USER: nexushub_owner
      PG_OWNER_PASS: ${pgOwnerPass}
      PG_SEARCH_INDEXER_PASS: ${pgSearchIdxPass}
      MEILI_URL: http://meilisearch:7700
      MEILI_INDEXER_KEY: ${keys.indexerKey}
      MEILI_SEARCH_KEY: ${keys.searchKey}
      MEILI_SEARCH_KEY_UID: ${keys.searchKeyUid}
      BENCH_API_ORIGIN: http://api:3100
    networks:
      - gd5_internal

networks:
  gd5_internal:
    driver: bridge
    internal: true
`;
}

function waitHealthy(serviceName, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = runDocker([
      "compose",
      "-p",
      projectName,
      "-f",
      composeFile,
      "ps",
      "--format",
      "json",
      serviceName,
    ]).trim();
    if (out) {
      const parsed = JSON.parse(out.split("\n")[0]);
      if (parsed.Health === "healthy") return parsed;
    }
    execFileSync("sleep", ["1"]);
  }
  const logs = runDocker(["compose", "-p", projectName, "-f", composeFile, "logs", serviceName]);
  console.error(logs);
  throw new Error(`Timed out waiting for ${serviceName} to become healthy`);
}

async function main() {
  console.log("[GD5-BENCH] 1/4 Building production images nexushub/api:prod & nexushub/worker:prod...");
  runDocker(["build", "-f", "apps/api/Dockerfile", "-t", "nexushub/api:prod", "."], {
    stdio: "inherit",
  });
  runDocker(["build", "-f", "apps/worker/Dockerfile", "-t", "nexushub/worker:prod", "."], {
    stdio: "inherit",
  });

  fs.writeFileSync(composeFile, buildComposeYaml(), "utf8");

  try {
    console.log("[GD5-BENCH] 2/4 Starting internal Docker Compose data layer (0 host-mapped ports)...");
    runDocker([
      "compose",
      "-p",
      projectName,
      "-f",
      composeFile,
      "up",
      "-d",
      "postgres",
      "redis",
      "meilisearch",
    ]);
    waitHealthy("postgres");
    waitHealthy("redis");
    waitHealthy("meilisearch");

    // Chạy migrate + meili-init bên trong mạng Compose internal
    runDocker(
      ["compose", "-p", projectName, "-f", composeFile, "run", "--rm", "migrate"],
      { stdio: "inherit" },
    );
    const meiliInitOut = runDocker([
      "compose",
      "-p",
      projectName,
      "-f",
      composeFile,
      "run",
      "--rm",
      "meili-init",
    ]).trim();
    const lastJsonLine = meiliInitOut.split("\n").pop();
    const scopedKeys = JSON.parse(lastJsonLine);

    // Cập nhật file compose với khóa chỉ-tìm cho API & khóa ghi cho Worker (KHÔNG truyền MEILI_MASTER_KEY)
    fs.writeFileSync(composeFile, buildComposeYaml(scopedKeys), "utf8");
    runDocker(["compose", "-p", projectName, "-f", composeFile, "up", "-d", "api", "worker"]);
    waitHealthy("api");
    waitHealthy("worker");

    // Xác minh tuyệt đối 0 cổng mapped ra host trên toàn bộ cụm Compose!
    const psRaw = runDocker([
      "compose",
      "-p",
      projectName,
      "-f",
      composeFile,
      "ps",
      "--format",
      "json",
    ]).trim();
    const runningServices = psRaw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const publishedPorts = runningServices.flatMap((s) => s.Publishers ?? []).filter((p) => p.PublishedPort > 0);
    if (publishedPorts.length > 0) {
      throw new Error(`Expected 0 host-mapped ports, found: ${JSON.stringify(publishedPorts)}`);
    }

    const idleStats = captureContainerStats(projectName);

    const rounds = 3;
    const scaleSizes = [1000, 10000, 50000];
    const scaleAgg = {
      1000: { 100: [], 300: [], 500: [], reindexMs: [], meiliDbSizeMiB: [], meiliRamMiB: [] },
      10000: { 100: [], 300: [], 500: [], reindexMs: [], meiliDbSizeMiB: [], meiliRamMiB: [] },
      50000: { 100: [], 300: [], 500: [], reindexMs: [], meiliDbSizeMiB: [], meiliRamMiB: [] },
    };
    const sqlCompareAgg = {
      100: { before: [], after: [] },
      300: { before: [], after: [] },
      500: { before: [], after: [] },
    };
    const syncLagAll = [];
    const writeNoTrigAll = [];
    const writeWithTrigAll = [];
    const perRoundDetails = [];

    const meiliTcpProbe = process.argv.includes("--meili-tcp-probe");
    if (meiliTcpProbe) {
      const out = runDocker([
        "compose",
        "-p",
        projectName,
        "-f",
        composeFile,
        "run",
        "--rm",
        "bench-driver",
        "node",
        "/app/bench-gd5-container-worker.mjs",
        "meili-tcp-probe",
      ]).trim();
      console.log(JSON.stringify(JSON.parse(out.split("\n").pop()), null, 2));
      return;
    }

    const meiliAblationOnly = process.argv.includes("--meili-ablation");
    if (meiliAblationOnly) {
      console.log(
        "[GD5-BENCH] 3/4 Running 3 rounds of 50k Meilisearch factor ablation (highlight, crop, payload, tenant token, selectivity, concurrency)...",
      );
      const variantAgg = {};
      const roundsOut = [];
      for (let r = 1; r <= rounds; r++) {
        console.log(`  -> Meili Ablation Round ${r}/${rounds}...`);
        const out = runDocker([
          "compose",
          "-p",
          projectName,
          "-f",
          composeFile,
          "run",
          "--rm",
          "bench-driver",
          "node",
          "/app/bench-gd5-container-worker.mjs",
          "meili-ablation-50k",
          "--round",
          String(r),
        ]).trim();
        const parsed = JSON.parse(out.split("\n").pop());
        const compactVariants = {};
        for (const [k, v] of Object.entries(parsed.variants)) {
          if (!variantAgg[k]) {
            variantAgg[k] = {
              concurrency: v.concurrency,
              httpMs: [],
              meiliProcessingMs: [],
              bytes: [],
            };
          }
          variantAgg[k].httpMs.push(...v.rawHttpMs);
          variantAgg[k].meiliProcessingMs.push(...v.rawProcessingMs);
          variantAgg[k].bytes.push(v.avgResponseBytes);
          compactVariants[k] = {
            httpMs: v.httpMs,
            meiliProcessingMs: v.meiliProcessingMs,
            avgResponseBytes: v.avgResponseBytes,
          };
        }
        roundsOut.push({
          round: r,
          indexedCount: parsed.indexedCount,
          reindexMs: parsed.reindexMs,
          variants: compactVariants,
        });
        console.log(
          `     [Round ${r}] A0(base) p95=${compactVariants.A0_gd5_baseline_500.httpMs.p95}ms | A1(no-crop) p95=${compactVariants.A1_no_crop_500.httpMs.p95}ms | A2(slim) p95=${compactVariants.A2_no_crop_slim_attrs_500.httpMs.p95}ms | A4(no-hl/crop) p95=${compactVariants.A4_no_hl_no_crop_slim_500.httpMs.p95}ms | A7(selective) p95=${compactVariants.A7_selective_20_queries_500.httpMs.p95}ms`,
        );
      }

      const combined = {};
      for (const [k, bucket] of Object.entries(variantAgg)) {
        combined[k] = {
          concurrency: bucket.concurrency,
          httpMs: summarize(bucket.httpMs),
          meiliProcessingMs: summarize(bucket.meiliProcessingMs),
          avgResponseBytes: Math.round(
            bucket.bytes.reduce((s, x) => s + x, 0) / Math.max(1, bucket.bytes.length),
          ),
        };
      }
      const dockerVer = runDocker(["version", "--format", "{{.Server.Version}}"]).trim();
      const cpus = os.cpus();
      const ablationReport = {
        generatedAt: new Date().toISOString(),
        networkTopology: {
          type: "docker-compose bridge (internal: true)",
          hostMappedPortsCount: 0,
        },
        machineSpecs: {
          os: `${os.type()} ${os.release()} (${os.arch()})`,
          cpuModel: cpus[0]?.model ?? "unknown",
          logicalCores: cpus.length,
          totalRamGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          dockerEngineVersion: dockerVer,
        },
        roundsCount: rounds,
        combined,
        perRoundDetails: roundsOut,
      };
      const outPath = path.resolve("docs/05-quality/benchmark-gd5-meili-ablation.json");
      fs.writeFileSync(outPath, JSON.stringify(ablationReport, null, 2));
      console.log(`[GD5-BENCH] Saved Meilisearch ablation report to ${outPath}`);
      console.log(JSON.stringify(combined, null, 2));
      return;
    }

    const indexerScalingOnly = process.argv.includes("--indexer-scaling");
    if (indexerScalingOnly) {
      console.log(
        "[GD5-BENCH] 3/4 Measuring 1 worker vs 2 sharded workers (per-entity ordering) over 3 rounds (10 channels x 200 messages)...",
      );
      const runModeRounds = async (workersCount) => {
        const roundsOut = [];
        const lagAll = [];
        for (let r = 1; r <= rounds; r++) {
          const out = runDocker([
            "compose",
            "-p",
            projectName,
            "-f",
            composeFile,
            "run",
            "--rm",
            "bench-driver",
            "node",
            "/app/bench-gd5-container-worker.mjs",
            "multi-channel-indexer-scaling",
            "--round",
            String(r),
            "--workers",
            String(workersCount),
          ]).trim();
          const parsed = JSON.parse(out.split("\n").pop());
          lagAll.push(...parsed.rawSyncLag);
          roundsOut.push({
            round: parsed.round,
            workers: parsed.workers,
            writePhaseMs: parsed.writePhaseMs,
            writeBurstMsgPerSec: parsed.writeBurstMsgPerSec,
            writeLatencyMs: parsed.writeLatencyMs,
            drainTotalMs: parsed.drainTotalMs,
            indexerEffectiveEventsPerSec: parsed.indexerEffectiveEventsPerSec,
            peakQueueDepth: parsed.peakQueueDepth,
            syncLagMs: parsed.syncLagMs,
            dlqCount: parsed.dlqCount,
            indexedMessagesDone: parsed.indexedMessagesDone,
          });
          console.log(
            `     [Workers=${workersCount} | Round ${r}] writeBurst=${parsed.writeBurstMsgPerSec} msg/s | drain=${parsed.indexerEffectiveEventsPerSec} ev/s | peakQueue=${parsed.peakQueueDepth} | lag p95=${parsed.syncLagMs.p95}ms | dlq=${parsed.dlqCount}`,
          );
        }
        return {
          workersCount,
          rounds: roundsOut,
          avgWriteBurstMsgPerSec: Number(
            (roundsOut.reduce((s, x) => s + x.writeBurstMsgPerSec, 0) / roundsOut.length).toFixed(1),
          ),
          maxWriteBurstMsgPerSec: Math.max(...roundsOut.map((x) => x.writeBurstMsgPerSec)),
          avgIndexerEventsPerSec: Number(
            (
              roundsOut.reduce((s, x) => s + x.indexerEffectiveEventsPerSec, 0) / roundsOut.length
            ).toFixed(1),
          ),
          maxIndexerEventsPerSec: Math.max(
            ...roundsOut.map((x) => x.indexerEffectiveEventsPerSec),
          ),
          peakQueueDepthMax: Math.max(...roundsOut.map((x) => x.peakQueueDepth)),
          combinedSyncLagMs: summarize(lagAll),
        };
      };

      const singleWorkerStats = await runModeRounds(1);

      fs.writeFileSync(
        composeFile,
        buildComposeYaml(scopedKeys, { workerCount: 2, workerIndex: 0 }),
        "utf8",
      );
      runDocker([
        "compose",
        "-p",
        projectName,
        "-f",
        composeFile,
        "--profile",
        "scale2",
        "up",
        "-d",
        "worker",
        "worker2",
      ]);
      waitHealthy("worker");
      waitHealthy("worker2");

      const twoWorkerStats = await runModeRounds(2);
      const cStats = captureContainerStats(projectName);
      const dockerVer = runDocker(["version", "--format", "{{.Server.Version}}"]).trim();
      const cpus = os.cpus();
      const scaleReport = {
        generatedAt: new Date().toISOString(),
        networkTopology: {
          type: "docker-compose bridge (internal: true)",
          hostMappedPortsCount: 0,
        },
        machineSpecs: {
          os: `${os.type()} ${os.release()} (${os.arch()})`,
          cpuModel: cpus[0]?.model ?? "unknown",
          logicalCores: cpus.length,
          totalRamGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          dockerEngineVersion: dockerVer,
        },
        workload: "10 PUBLIC channels x 20 concurrent senders x 100 msgs = 2.000 messages/round",
        shardingInvariant:
          "((hashtext(entity_type || ':' || entity_id::text) & 2147483647) % workerCount) = workerIndex",
        containerStatsAfterTwoWorkers: cStats,
        oneWorker: singleWorkerStats,
        twoShardedWorkers: twoWorkerStats,
      };
      const outPath = path.resolve("docs/05-quality/benchmark-gd5-indexer-scaling.json");
      fs.writeFileSync(outPath, JSON.stringify(scaleReport, null, 2));
      console.log(`[GD5-BENCH] Saved indexer scaling report to ${outPath}`);
      console.log(
        JSON.stringify(
          { oneWorker: singleWorkerStats, twoShardedWorkers: twoWorkerStats },
          null,
          2,
        ),
      );
      return;
    }

    const writeImpactOnly = process.argv.includes("--write-impact-only");
    if (writeImpactOnly) {
      console.log(
        "[GD5-BENCH] 3/4 Running 3 rounds of normal + hot-channel (20x100) write-impact & indexer throughput benchmark...",
      );
      const normBeforeAll = [];
      const normAfterAll = [];
      const normLagAll = [];
      const hotBeforeAll = [];
      const hotAfterAll = [];
      const hotLagAll = [];
      const roundsOut = [];

      for (let r = 1; r <= rounds; r++) {
        console.log(`  -> Write-Impact Round ${r}/${rounds}...`);
        const out = runDocker([
          "compose",
          "-p",
          projectName,
          "-f",
          composeFile,
          "run",
          "--rm",
          "bench-driver",
          "node",
          "/app/bench-gd5-container-worker.mjs",
          "hot-channel-write-impact",
          "--round",
          String(r),
        ]).trim();
        const parsed = JSON.parse(out.split("\n").pop());
        normBeforeAll.push(...parsed.normalLoad.before.raw);
        normAfterAll.push(...parsed.normalLoad.after.raw);
        normLagAll.push(...parsed.normalLoad.rawSyncLag);
        hotBeforeAll.push(...parsed.hotChannel20x100.before.raw);
        hotAfterAll.push(...parsed.hotChannel20x100.after.raw);
        hotLagAll.push(...parsed.hotChannel20x100.rawSyncLag);

        roundsOut.push({
          round: r,
          normalLoad: {
            before: {
              p50: parsed.normalLoad.before.p50,
              p95: parsed.normalLoad.before.p95,
              p99: parsed.normalLoad.before.p99,
              throughputMsgPerSec: parsed.normalLoad.before.throughputMsgPerSec,
            },
            after: {
              p50: parsed.normalLoad.after.p50,
              p95: parsed.normalLoad.after.p95,
              p99: parsed.normalLoad.after.p99,
              throughputMsgPerSec: parsed.normalLoad.after.throughputMsgPerSec,
            },
            syncLagMs: parsed.normalLoad.syncLagMs,
            peakQueueDepth: parsed.normalLoad.peakQueueDepth,
          },
          hotChannel20x100: {
            before: {
              p50: parsed.hotChannel20x100.before.p50,
              p95: parsed.hotChannel20x100.before.p95,
              p99: parsed.hotChannel20x100.before.p99,
              throughputMsgPerSec: parsed.hotChannel20x100.before.throughputMsgPerSec,
            },
            after: {
              p50: parsed.hotChannel20x100.after.p50,
              p95: parsed.hotChannel20x100.after.p95,
              p99: parsed.hotChannel20x100.after.p99,
              throughputMsgPerSec: parsed.hotChannel20x100.after.throughputMsgPerSec,
            },
            syncLagMs: parsed.hotChannel20x100.syncLagMs,
            peakQueueDepth: parsed.hotChannel20x100.peakQueueDepth,
            drainTotalMs: parsed.hotChannel20x100.drainTotalMs,
            indexerEffectiveThroughputEventsPerSec:
              parsed.hotChannel20x100.indexerEffectiveThroughputEventsPerSec,
          },
          workerPrometheusMetricsPresent: parsed.workerPrometheusMetricsPresent,
        });
        console.log(
          `     [Round ${r}] Hot 20x100: before p50/p95=${parsed.hotChannel20x100.before.p50}/${parsed.hotChannel20x100.before.p95}ms (${parsed.hotChannel20x100.before.throughputMsgPerSec} msg/s) -> after ${parsed.hotChannel20x100.after.p50}/${parsed.hotChannel20x100.after.p95}ms (${parsed.hotChannel20x100.after.throughputMsgPerSec} msg/s) | peakQueue=${parsed.hotChannel20x100.peakQueueDepth} | indexer=${parsed.hotChannel20x100.indexerEffectiveThroughputEventsPerSec} ev/s`,
        );
      }

      const dockerVer = runDocker(["version", "--format", "{{.Server.Version}}"]).trim();
      const cpus = os.cpus();
      const writeReport = {
        generatedAt: new Date().toISOString(),
        networkTopology: {
          type: "docker-compose bridge (internal: true)",
          hostMappedPortsCount: 0,
        },
        machineSpecs: {
          os: `${os.type()} ${os.release()} (${os.arch()})`,
          cpuModel: cpus[0]?.model ?? "unknown",
          logicalCores: cpus.length,
          totalRamGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          dockerEngineVersion: dockerVer,
        },
        serverSqlStatementCountPerSendMessage: {
          clientSideSqlStatements: 6,
          triggerDmlStatements: 1,
          totalServerSqlDmlAndTxStatements: 7,
          breakdown:
            "3 tx control (BEGIN, SET LOCAL, COMMIT) + 3 API SQL (membership check, idempotency check, single-CTE UPDATE/INSERT) + 1 trigger DML (INSERT INTO search_outbox_events trong trg_search_messages_fn -> enqueue_search_outbox_item)",
        },
        roundsCount: rounds,
        combined: {
          normalLoad: {
            before: summarize(normBeforeAll),
            after: summarize(normAfterAll),
            syncLagMs: summarize(normLagAll),
            peakQueueDepthMax: Math.max(...roundsOut.map((x) => x.normalLoad.peakQueueDepth)),
          },
          hotChannel20x100: {
            before: summarize(hotBeforeAll),
            after: summarize(hotAfterAll),
            syncLagMs: summarize(hotLagAll),
            peakQueueDepthMax: Math.max(...roundsOut.map((x) => x.hotChannel20x100.peakQueueDepth)),
            indexerThroughputEventsPerSecRounds: roundsOut.map(
              (x) => x.hotChannel20x100.indexerEffectiveThroughputEventsPerSec,
            ),
            indexerThroughputEventsPerSecMax: Math.max(
              ...roundsOut.map((x) => x.hotChannel20x100.indexerEffectiveThroughputEventsPerSec),
            ),
          },
        },
        perRoundDetails: roundsOut,
      };
      const writeJsonPath = path.resolve("docs/05-quality/benchmark-gd5-write-impact.json");
      fs.writeFileSync(writeJsonPath, JSON.stringify(writeReport, null, 2));
      console.log(`[GD5-BENCH] Saved write-impact report to ${writeJsonPath}`);
      console.log(JSON.stringify(writeReport.combined, null, 2));
      return;
    }

    const breakdownOnly = process.argv.includes("--breakdown-only");
    const meiliOptCompare = process.argv.includes("--meili-opt-compare");
    if (breakdownOnly || meiliOptCompare) {
      console.log(
        meiliOptCompare
          ? "[GD5-BENCH] 3/4 Running 3 rounds of 50k Meili transport+payload optimization (Before legacy_fetch_crop vs After optimized_nodelay_slim)..."
          : "[GD5-BENCH] 3/4 Running 3 rounds of 50k phase-breakdown (Before legacy_3x vs After adaptive) inside Docker Compose internal network...",
      );
      const makeAgg = () => ({
        totalHttp: [],
        authAndHttpOverhead: [],
        rateLimit: [],
        scopeRead: [],
        meili: [],
        pgPostCheck: [],
        format: [],
        totalService: [],
        rawHitsSum: 0,
        queriesCount: 0,
      });
      const agg = {
        100: { before: makeAgg(), after: makeAgg() },
        300: { before: makeAgg(), after: makeAgg() },
        500: { before: makeAgg(), after: makeAgg() },
      };
      const pushBucket = (dst, src) => {
        dst.totalHttp.push(...src.totalHttp);
        dst.authAndHttpOverhead.push(...src.authAndHttpOverhead);
        dst.rateLimit.push(...src.rateLimit);
        dst.scopeRead.push(...src.scopeRead);
        dst.meili.push(...src.meili);
        dst.pgPostCheck.push(...src.pgPostCheck);
        dst.format.push(...src.format);
        dst.totalService.push(...src.totalService);
        dst.rawHitsSum += src.rawHitsSum;
        dst.queriesCount += src.totalHttp.length;
      };
      const sumAgg = (b) => ({
        totalHttp: summarize(b.totalHttp),
        authAndHttpOverhead: summarize(b.authAndHttpOverhead),
        rateLimit: summarize(b.rateLimit),
        scopeRead: summarize(b.scopeRead),
        meili: summarize(b.meili),
        pgPostCheck: summarize(b.pgPostCheck),
        format: summarize(b.format),
        totalService: summarize(b.totalService),
        avgRawHitsPerQuery: Number((b.rawHitsSum / Math.max(1, b.queriesCount)).toFixed(1)),
      });

      const roundsOut = [];
      for (let r = 1; r <= rounds; r++) {
        console.log(`  -> Breakdown Round ${r}/${rounds}...`);
        const workerArgs = [
          "compose",
          "-p",
          projectName,
          "-f",
          composeFile,
          "run",
          "--rm",
          "bench-driver",
          "node",
          "/app/bench-gd5-container-worker.mjs",
          "phase-breakdown-50k",
          "--round",
          String(r),
        ];
        if (meiliOptCompare) workerArgs.push("--meili-opt-compare");
        const out = runDocker(workerArgs).trim();
        const parsed = JSON.parse(out.split("\n").pop());
        const cStats = captureContainerStats(projectName);
        const meiliContainerKey = Object.keys(cStats).find((k) => k.includes("meilisearch"));
        const meiliRamMiB = meiliContainerKey ? cStats[meiliContainerKey].usedMiB : 0;

        for (const sc of [100, 300, 500]) {
          pushBucket(agg[sc].before, parsed[`scopes${sc}`].beforeRaw);
          pushBucket(agg[sc].after, parsed[`scopes${sc}`].afterRaw);
        }
        roundsOut.push({
          round: r,
          indexedCount: parsed.indexedCount,
          reindexMs: parsed.reindexMs,
          meiliRamMiB,
          scopes100: {
            before: parsed.scopes100.beforeSummary,
            after: parsed.scopes100.afterSummary,
          },
          scopes300: {
            before: parsed.scopes300.beforeSummary,
            after: parsed.scopes300.afterSummary,
          },
          scopes500: {
            before: parsed.scopes500.beforeSummary,
            after: parsed.scopes500.afterSummary,
          },
        });
        console.log(
          `     [Round ${r}] 500 scopes: Before p50/p95=${parsed.scopes500.beforeSummary.totalHttp.p50}/${parsed.scopes500.beforeSummary.totalHttp.p95}ms -> After p50/p95=${parsed.scopes500.afterSummary.totalHttp.p50}/${parsed.scopes500.afterSummary.totalHttp.p95}ms (meiliRam=${meiliRamMiB}MiB)`,
        );
      }

      const dockerVer = runDocker(["version", "--format", "{{.Server.Version}}"]).trim();
      const cpus = os.cpus();
      const breakdownReport = {
        generatedAt: new Date().toISOString(),
        networkTopology: {
          type: "docker-compose bridge (internal: true)",
          hostMappedPortsCount: 0,
        },
        machineSpecs: {
          os: `${os.type()} ${os.release()} (${os.arch()})`,
          cpuModel: cpus[0]?.model ?? "unknown",
          logicalCores: cpus.length,
          totalRamGiB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          dockerEngineVersion: dockerVer,
        },
        roundsCount: rounds,
        lockedCriteriaFromSpike03B: {
          p95MaxMs: 100,
          p99MaxMs: 200,
          borderlineWarningMs: 85,
        },
        combined50k: {
          scopes100: { beforeLegacyBatch60: sumAgg(agg[100].before), afterAdaptiveBatch: sumAgg(agg[100].after) },
          scopes300: { beforeLegacyBatch60: sumAgg(agg[300].before), afterAdaptiveBatch: sumAgg(agg[300].after) },
          scopes500: { beforeLegacyBatch60: sumAgg(agg[500].before), afterAdaptiveBatch: sumAgg(agg[500].after) },
        },
        perRoundDetails: roundsOut,
      };
      const breakdownJsonPath = path.resolve(
        meiliOptCompare
          ? "docs/05-quality/benchmark-gd5-meili-opt.json"
          : "docs/05-quality/benchmark-gd5-breakdown.json",
      );
      fs.writeFileSync(breakdownJsonPath, JSON.stringify(breakdownReport, null, 2));
      console.log(`[GD5-BENCH] Saved breakdown report to ${breakdownJsonPath}`);
      console.log(JSON.stringify(breakdownReport.combined50k, null, 2));
      return;
    }

    console.log("[GD5-BENCH] 3/4 Running 3 full rounds inside Docker Compose internal network...");
    for (let r = 1; r <= rounds; r++) {
      console.log(`  -> Round ${r}/${rounds}...`);
      const roundRecord = { round: r, milestones: {}, syncAndWrite: null };
      let last50kContext = null;

      for (const sz of scaleSizes) {
        const driverOut = runDocker([
          "compose",
          "-p",
          projectName,
          "-f",
          composeFile,
          "run",
          "--rm",
          "bench-driver",
          "node",
          "/app/bench-gd5-container-worker.mjs",
          "seed-and-scale",
          "--target-count",
          String(sz),
          "--round",
          String(r),
        ]).trim();
        const parsed = JSON.parse(driverOut.split("\n").pop());
        const cStats = captureContainerStats(projectName);
        const meiliContainerKey = Object.keys(cStats).find((k) => k.includes("meilisearch"));
        const meiliRam = meiliContainerKey ? cStats[meiliContainerKey].usedMiB : 0;

        scaleAgg[sz][100].push(...parsed.e2eOptimized.raw100);
        scaleAgg[sz][300].push(...parsed.e2eOptimized.raw300);
        scaleAgg[sz][500].push(...parsed.e2eOptimized.raw500);
        scaleAgg[sz].reindexMs.push(parsed.reindexMs);
        scaleAgg[sz].meiliDbSizeMiB.push(parsed.meiliDbSizeMiB);
        scaleAgg[sz].meiliRamMiB.push(meiliRam);

        if (sz === 50000 && parsed.sqlComparison) {
          sqlCompareAgg[100].before.push(...parsed.sqlComparison.scopes100.rawBefore);
          sqlCompareAgg[100].after.push(...parsed.sqlComparison.scopes100.rawAfter);
          sqlCompareAgg[300].before.push(...parsed.sqlComparison.scopes300.rawBefore);
          sqlCompareAgg[300].after.push(...parsed.sqlComparison.scopes300.rawAfter);
          sqlCompareAgg[500].before.push(...parsed.sqlComparison.scopes500.rawBefore);
          sqlCompareAgg[500].after.push(...parsed.sqlComparison.scopes500.rawAfter);
        }

        roundRecord.milestones[sz] = {
          indexedCount: parsed.indexedCount,
          reindexMs: parsed.reindexMs,
          meiliDbSizeMiB: parsed.meiliDbSizeMiB,
          meiliRamMiB: meiliRam,
          containerStats: cStats,
          e2eOptimized: {
            scopes100: parsed.e2eOptimized.scopes100,
            scopes300: parsed.e2eOptimized.scopes300,
            scopes500: parsed.e2eOptimized.scopes500,
          },
          sqlComparison: parsed.sqlComparison
            ? {
                scopes100: {
                  beforeLegacyMultiSql: parsed.sqlComparison.scopes100.beforeLegacyMultiSql,
                  afterSingleSqlSharedClient:
                    parsed.sqlComparison.scopes100.afterSingleSqlSharedClient,
                },
                scopes300: {
                  beforeLegacyMultiSql: parsed.sqlComparison.scopes300.beforeLegacyMultiSql,
                  afterSingleSqlSharedClient:
                    parsed.sqlComparison.scopes300.afterSingleSqlSharedClient,
                },
                scopes500: {
                  beforeLegacyMultiSql: parsed.sqlComparison.scopes500.beforeLegacyMultiSql,
                  afterSingleSqlSharedClient:
                    parsed.sqlComparison.scopes500.afterSingleSqlSharedClient,
                },
              }
            : null,
        };
        if (sz === 50000) {
          last50kContext = {
            wsId: parsed.wsId,
            generalChId: parsed.generalChId,
            ownerJwt: parsed.ownerJwt,
          };
        }
        console.log(
          `     [Round ${r}] size=${sz} indexed=${parsed.indexedCount} reindex=${parsed.reindexMs}ms meiliRam=${meiliRam}MiB p95(500)=${parsed.e2eOptimized.scopes500.p95}ms`,
        );
      }

      if (!last50kContext) {
        throw new Error("Missing 50k context for sync-and-write-impact");
      }
      const syncOut = runDocker([
        "compose",
        "-p",
        projectName,
        "-f",
        composeFile,
        "run",
        "--rm",
        "bench-driver",
        "node",
        "/app/bench-gd5-container-worker.mjs",
        "sync-and-write-impact",
        "--round",
        String(r),
        "--ws-id",
        last50kContext.wsId,
        "--channel-id",
        last50kContext.generalChId,
        "--owner-jwt",
        last50kContext.ownerJwt,
      ]).trim();
      const syncParsed = JSON.parse(syncOut.split("\n").pop());
      syncLagAll.push(...syncParsed.rawSyncLag);
      writeNoTrigAll.push(...syncParsed.chatWriteWithoutSearchTrigger.raw);
      writeWithTrigAll.push(...syncParsed.chatWriteWithSearchTriggerAndWorker.raw);
      roundRecord.syncAndWrite = {
        indexSyncLagMs: syncParsed.indexSyncLagMs,
        chatWriteWithoutSearchTrigger: {
          p50: syncParsed.chatWriteWithoutSearchTrigger.p50,
          p95: syncParsed.chatWriteWithoutSearchTrigger.p95,
          p99: syncParsed.chatWriteWithoutSearchTrigger.p99,
          throughputMsgPerSec: syncParsed.chatWriteWithoutSearchTrigger.throughputMsgPerSec,
        },
        chatWriteWithSearchTriggerAndWorker: {
          p50: syncParsed.chatWriteWithSearchTriggerAndWorker.p50,
          p95: syncParsed.chatWriteWithSearchTriggerAndWorker.p95,
          p99: syncParsed.chatWriteWithSearchTriggerAndWorker.p99,
          throughputMsgPerSec: syncParsed.chatWriteWithSearchTriggerAndWorker.throughputMsgPerSec,
        },
      };

      console.log(
        `     [Round ${r}] syncLag p50=${syncParsed.indexSyncLagMs.p50}ms p95=${syncParsed.indexSyncLagMs.p95}ms | write p95=${syncParsed.chatWriteWithoutSearchTrigger.p95}ms -> ${syncParsed.chatWriteWithSearchTriggerAndWorker.p95}ms`,
      );
      perRoundDetails.push(roundRecord);
    }

    const dockerVer = runDocker(["version", "--format", "{{.Server.Version}}"]).trim();
    const cpus = os.cpus();
    const finalReport = {
      generatedAt: new Date().toISOString(),
      networkTopology: {
        type: "docker-compose bridge (internal: true)",
        hostMappedPortsCount: 0,
        apiToMeiliEndpoint: "http://meilisearch:7700",
        apiToPostgresEndpoint: "postgres:5432",
        driverToApiEndpoint: "http://api:3100",
        meiliKeySeparation: {
          apiUsesSearchOnlyKey: true,
          workerUsesIndexerWriteKey: true,
          masterKeyPresentInRuntimeContainers: false,
          workspaceTenantTokenHs256Active: true,
        },
      },
      machineSpecs: {
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        cpuModel: cpus[0]?.model ?? "unknown",
        logicalCores: cpus.length,
        totalRamGiB: Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(2)),
        hostNodeVersion: process.version,
        containerNodeImage: "node:22-alpine",
        dockerEngineVersion: dockerVer,
        postgresImage: "postgres:16-alpine",
        meilisearchImage: "getmeili/meilisearch:v1.12",
        redisImage: "redis:7.2-alpine",
      },
      idleContainerStats: idleStats,
      roundsCount: rounds,
      combinedSummary: {
        scalingByCorpusSize: {
          1000: {
            scopes100: summarize(scaleAgg[1000][100]),
            scopes300: summarize(scaleAgg[1000][300]),
            scopes500: summarize(scaleAgg[1000][500]),
            reindexMsRounds: scaleAgg[1000].reindexMs,
            meiliDbSizeMiBRounds: scaleAgg[1000].meiliDbSizeMiB,
            meiliRamMiBRounds: scaleAgg[1000].meiliRamMiB,
          },
          10000: {
            scopes100: summarize(scaleAgg[10000][100]),
            scopes300: summarize(scaleAgg[10000][300]),
            scopes500: summarize(scaleAgg[10000][500]),
            reindexMsRounds: scaleAgg[10000].reindexMs,
            meiliDbSizeMiBRounds: scaleAgg[10000].meiliDbSizeMiB,
            meiliRamMiBRounds: scaleAgg[10000].meiliRamMiB,
          },
          50000: {
            scopes100: summarize(scaleAgg[50000][100]),
            scopes300: summarize(scaleAgg[50000][300]),
            scopes500: summarize(scaleAgg[50000][500]),
            reindexMsRounds: scaleAgg[50000].reindexMs,
            meiliDbSizeMiBRounds: scaleAgg[50000].meiliDbSizeMiB,
            meiliRamMiBRounds: scaleAgg[50000].meiliRamMiB,
          },
        },
        sqlOptimization50kInterleaved: {
          scopes100: {
            beforeLegacyMultiSql: summarize(sqlCompareAgg[100].before),
            afterSingleSqlSharedClient: summarize(sqlCompareAgg[100].after),
          },
          scopes300: {
            beforeLegacyMultiSql: summarize(sqlCompareAgg[300].before),
            afterSingleSqlSharedClient: summarize(sqlCompareAgg[300].after),
          },
          scopes500: {
            beforeLegacyMultiSql: summarize(sqlCompareAgg[500].before),
            afterSingleSqlSharedClient: summarize(sqlCompareAgg[500].after),
          },
        },
        outboxToSearchSyncLagMs: summarize(syncLagAll),
        chatSendMessageWriteImpact: {
          withoutSearchTrigger: summarize(writeNoTrigAll),
          withSearchTriggerAndWorker: summarize(writeWithTrigAll),
          clientSideSqlStatementsPerSendMessage: 6,
        },
      },
      perRoundDetails,
    };

    fs.writeFileSync(outputJsonPath, `${JSON.stringify(finalReport, null, 2)}\n`, "utf8");
    console.log(`[GD5-BENCH] 4/4 Saved complete results to ${outputJsonPath}`);
    console.log(JSON.stringify(finalReport.combinedSummary, null, 2));
  } finally {
    try {
      runDocker(["compose", "-p", projectName, "-f", composeFile, "down", "-v", "--remove-orphans"]);
    } catch {
      // ignore teardown errors
    }
    if (fs.existsSync(composeFile)) {
      fs.unlinkSync(composeFile);
    }
  }
}

await main();
