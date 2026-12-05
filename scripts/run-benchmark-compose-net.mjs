import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectName = "nhcomposenet";
const composeFile = path.resolve(".docker-compose.compose-net.tmp.yml");
const seedTmpPath = path.resolve(".bench-compose-seed.tmp.json");
const outTmpPath = path.resolve(".bench-compose-out.tmp.json");
const workerScriptAbs = path.resolve("scripts/bench-compose-net-worker.mjs");
const resultPath = path.resolve("docs/05-quality/benchmark-compose-net-results.json");

const pgOwnerPass = "compose_bench_pg_owner_secret_2026";
const pgSchemaPass = "compose_bench_pg_schema_secret_2026";
const pgAppPass = "compose_bench_pg_app_secret_2026";
const pgAuthPass = "compose_bench_pg_auth_secret_2026";
const pgWorkerPass = "compose_bench_pg_worker_secret_2026";
const pgSearchIdxPass = "compose_bench_pg_sidx_secret_2026";
const redisPass = "compose_bench_redis_secret_2026";
const jwtSecret = "compose_bench_jwt_signing_strong_secret_minimum_32b";
const internalSecret = "compose_bench_internal_api_strong_secret_key_32b";
const allowedOrigin = "http://127.0.0.1:3005";

function runDocker(args, opts = {}) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function parseMemMiB(memUsageField) {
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

function captureStats() {
  const out = runDocker(["stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}"]);
  const stats = {};
  for (const line of out.trim().split("\n")) {
    if (!line.startsWith(projectName)) continue;
    const [name, memUsage, cpuPerc] = line.split("|");
    stats[name] = { rawMem: memUsage, usedMiB: parseMemMiB(memUsage), cpuPerc };
  }
  return stats;
}

function composeYaml() {
  return `services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: nexushub_owner
      POSTGRES_PASSWORD: ${pgOwnerPass}
      POSTGRES_DB: nexushub
    networks:
      - net_internal
    mem_limit: 1024m
    cpus: "1.50"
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
      - net_internal
    mem_limit: 512m
    cpus: "0.50"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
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
    depends_on:
      postgres:
        condition: service_healthy
    networks:
      - net_internal

  api:
    image: nexushub/api:prod
    environment:
      NODE_ENV: production
      API_PORT: "3100"
      TRUST_PROXY: "1"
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
      MEILI_URL: http://127.0.0.1:7700
      MEILI_SEARCH_KEY: bench_dummy_search_key_strong_secret_2026
      JWT_SECRET: ${jwtSecret}
      INTERNAL_API_SECRET: ${internalSecret}
      COOKIE_SECURE: "true"
      ALLOWED_WS_ORIGINS: ${allowedOrigin}
      CHAT_RATE_LIMIT_MAX: "10"
      CHAT_RATE_LIMIT_WINDOW_SEC: "5"
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    networks:
      - net_internal
    mem_limit: 768m
    cpus: "1.00"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3100/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20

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
      MEILI_URL: http://127.0.0.1:7700
      MEILI_INDEXER_KEY: compose_bench_meili_indexer_key_strong_2026
      SEARCH_INDEXER_ENABLED: "false"
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    networks:
      - net_internal
    mem_limit: 512m
    cpus: "0.75"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3102/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20

  gateway-legacy:
    image: nexushub/gateway:prod
    environment:
      NODE_ENV: production
      GATEWAY_PORT: "3101"
      INTERNAL_API_URL: http://api:3100
      INTERNAL_HTTP_USE_FETCH: "true"
      REDIS_HOST: redis
      REDIS_PORT: "6379"
      REDIS_PASSWORD: ${redisPass}
      JWT_SECRET: ${jwtSecret}
      INTERNAL_API_SECRET: ${internalSecret}
      ALLOWED_WS_ORIGINS: ${allowedOrigin}
    depends_on:
      api:
        condition: service_healthy
      redis:
        condition: service_healthy
    networks:
      - net_internal
    mem_limit: 1024m
    cpus: "1.00"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3101/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20

  gateway-nodelay:
    image: nexushub/gateway:prod
    environment:
      NODE_ENV: production
      GATEWAY_PORT: "3101"
      INTERNAL_API_URL: http://api:3100
      INTERNAL_HTTP_USE_FETCH: "false"
      REDIS_HOST: redis
      REDIS_PORT: "6379"
      REDIS_PASSWORD: ${redisPass}
      JWT_SECRET: ${jwtSecret}
      INTERNAL_API_SECRET: ${internalSecret}
      ALLOWED_WS_ORIGINS: ${allowedOrigin}
    depends_on:
      api:
        condition: service_healthy
      redis:
        condition: service_healthy
    networks:
      - net_internal
    mem_limit: 1024m
    cpus: "1.00"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3101/readyz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 2s
      timeout: 3s
      retries: 20

  driver:
    image: nexushub/gateway:prod
    profiles: ["bench"]
    command: ["node", "/app/bench-worker.mjs"]
    volumes:
      - ${workerScriptAbs}:/app/bench-worker.mjs:ro
      - ${seedTmpPath}:/bench/seed.json:ro
    environment:
      NODE_ENV: production
      INTERNAL_API_URL: http://api:3100
      LEGACY_WS_URL: ws://gateway-legacy:3101/ws/chat
      NODELAY_WS_URL: ws://gateway-nodelay:3101/ws/chat
      ALLOWED_ORIGIN: ${allowedOrigin}
      INTERNAL_API_SECRET: ${internalSecret}
      JWT_SECRET: ${jwtSecret}
      BENCH_SEED_PATH: /bench/seed.json
      BENCH_OUT_PATH: /bench/out.json
    depends_on:
      gateway-legacy:
        condition: service_healthy
      gateway-nodelay:
        condition: service_healthy
    networks:
      - net_internal
    mem_limit: 1024m
    cpus: "2.00"

networks:
  net_internal:
    internal: true
`;
}

function getDockerEnvInfo() {
  const infoJson = runDocker(["info", "--format", "{{json .}}"]);
  const info = JSON.parse(infoJson);
  return {
    operatingSystem: info.OperatingSystem,
    kernelVersion: info.KernelVersion,
    architecture: info.Architecture,
    ncpu: info.NCPU,
    memTotalGiB: Number((info.MemTotal / 1024 / 1024 / 1024).toFixed(2)),
  };
}

function getHostEnvInfo() {
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCores: os.cpus().length,
    totalMemGiB: Number((os.totalmem() / 1024 / 1024 / 1024).toFixed(2)),
  };
}

async function main() {
  fs.writeFileSync(composeFile, composeYaml());
  fs.writeFileSync(seedTmpPath, "{}");
  fs.writeFileSync(outTmpPath, "{}");

  try {
    runDocker(["compose", "-p", projectName, "-f", composeFile, "down", "-v"], { stdio: "ignore" });
  } catch {
    // ignore
  }

  try {
    console.log("[compose-bench] Starting postgres & redis on internal:true network...");
    runDocker(["compose", "-p", projectName, "-f", composeFile, "up", "-d", "--wait", "postgres", "redis"], {
      stdio: "inherit",
    });

    console.log("[compose-bench] Running DB migrations...");
    runDocker(["compose", "-p", projectName, "-f", composeFile, "run", "--rm", "migrate"], {
      stdio: "inherit",
    });

    console.log("[compose-bench] Starting api, worker, gateway-legacy, gateway-nodelay...");
    runDocker(
      [
        "compose",
        "-p",
        projectName,
        "-f",
        composeFile,
        "up",
        "-d",
        "--wait",
        "api",
        "worker",
        "gateway-legacy",
        "gateway-nodelay",
      ],
      { stdio: "inherit" },
    );

    console.log("[compose-bench] Seeding 5,000 members + channels directly in compose postgres...");
    const seedScript = `
      const crypto = require('node:crypto');
      const { Pool } = require('pg');
      (async () => {
        const pool = new Pool({
          host: 'postgres',
          port: 5432,
          database: 'nexushub',
          user: 'nexushub_owner',
          password: '${pgOwnerPass}',
        });
        const wsId = crypto.randomUUID();
        const legacyChannelId = crypto.randomUUID();
        const nodelayChannelId = crypto.randomUUID();
        const largeChannelId = crypto.randomUUID();
        const userIds = Array.from({ length: 5000 }, () => crypto.randomUUID());
        const sessionIds = Array.from({ length: 500 }, () => crypto.randomUUID());

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            "INSERT INTO users (id, email, display_name, password_hash, status) SELECT u_id, 'bench_' || ord || '@nexushub.local', 'Bench ' || ord, 'dummy_hash', 'ACTIVE' FROM unnest($1::uuid[]) WITH ORDINALITY AS t(u_id, ord)",
            [userIds],
          );
          await client.query(
            "INSERT INTO workspaces (id, slug, name, max_members) VALUES ($1, $2, 'Compose Bench WS', 5000)",
            [wsId, 'compose-bench-' + wsId.slice(0, 8)],
          );
          await client.query(
            "INSERT INTO workspace_memberships (id, workspace_id, user_id, role, status) SELECT gen_random_uuid(), $1, u_id, CASE WHEN ord = 1 THEN 'OWNER' ELSE 'MEMBER' END, 'ACTIVE' FROM unnest($2::uuid[]) WITH ORDINALITY AS t(u_id, ord)",
            [wsId, userIds],
          );
          await client.query(
            "INSERT INTO channels (id, workspace_id, name, type) VALUES ($1, $4, 'bench-legacy', 'PUBLIC'), ($2, $4, 'bench-nodelay', 'PUBLIC'), ($3, $4, 'bench-large-5k', 'PUBLIC')",
            [legacyChannelId, nodelayChannelId, largeChannelId, wsId],
          );
          await client.query(
            "INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $4, 20), ($2, $4, 0), ($3, $4, 0) ON CONFLICT (channel_id) DO UPDATE SET last_seq = EXCLUDED.last_seq",
            [legacyChannelId, nodelayChannelId, largeChannelId, wsId],
          );
          await client.query(
            "INSERT INTO channel_members (workspace_id, channel_id, user_id) SELECT $1, ch_id, u_id FROM unnest(ARRAY[$2::uuid, $3::uuid]) AS ch_id CROSS JOIN unnest($4::uuid[]) AS u_id",
            [wsId, legacyChannelId, nodelayChannelId, userIds.slice(0, 10)],
          );
          await client.query(
            "INSERT INTO channel_members (workspace_id, channel_id, user_id) SELECT $1, $2, u_id FROM unnest($3::uuid[]) AS u_id",
            [wsId, largeChannelId, userIds],
          );
          await client.query(
            "INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content) SELECT gen_random_uuid(), $1, $2, gs, gen_random_uuid(), $3, 'seed msg ' || gs FROM generate_series(1, 20) AS gs",
            [wsId, legacyChannelId, userIds[0]],
          );
          await client.query(
            "INSERT INTO refresh_sessions (id, workspace_id, user_id, token_family_id, token_hash, expires_at) SELECT s_id, $1, u_id, gen_random_uuid(), encode(sha256(('tok_' || ord)::bytea), 'hex'), now() + interval '1 day' FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS t(s_id, u_id, ord)",
            [wsId, sessionIds, userIds.slice(0, 500)],
          );
          await client.query('COMMIT');
          console.log('SEED_JSON:' + JSON.stringify({ workspaceId: wsId, legacyChannelId, nodelayChannelId, largeChannelId, userIds: userIds.slice(0, 500), sessionIds }));
        } finally {
          client.release();
          await pool.end();
        }
      })();
    `;

    const seedOut = runDocker([
      "compose",
      "-p",
      projectName,
      "-f",
      composeFile,
      "exec",
      "-T",
      "api",
      "node",
      "-e",
      seedScript,
    ]);
    const seedLine = seedOut
      .split("\n")
      .find((l) => l.startsWith("SEED_JSON:"));
    if (!seedLine) throw new Error(`Seed failed: ${seedOut}`);
    fs.writeFileSync(seedTmpPath, seedLine.slice("SEED_JSON:".length));

    const statsBefore = captureStats();

    console.log("[compose-bench] Running container-to-container benchmark driver on internal:true network...");
    let driverOut;
    try {
      driverOut = runDocker([
        "compose",
        "-p",
        projectName,
        "-f",
        composeFile,
        "run",
        "--rm",
        "-T",
        "driver",
        "node",
        "/app/bench-worker.mjs",
      ]);
    } catch (err) {
      try {
        console.error(
          "=== COMPOSE LOGS ON FAILURE ===\n" +
            runDocker([
              "compose",
              "-p",
              projectName,
              "-f",
              composeFile,
              "logs",
              "--tail=40",
              "api",
              "gateway-legacy",
              "gateway-nodelay",
            ]),
        );
      } catch {
        // ignore
      }
      throw err;
    }
    const resLine = driverOut.split("\n").find((l) => l.startsWith("RESULT_JSON:"));
    if (!resLine) throw new Error(`Missing RESULT_JSON in driver output:\n${driverOut}`);

    const statsAfter = captureStats();
    const workerOut = JSON.parse(resLine.slice("RESULT_JSON:".length));

    const finalReport = {
      ...workerOut,
      network: "docker-compose internal:true (bridge, 0 host port mappings)",
      hostMachine: getHostEnvInfo(),
      dockerLinuxVm: getDockerEnvInfo(),
      containerStats: {
        before: statsBefore,
        after: statsAfter,
      },
    };

    fs.writeFileSync(resultPath, JSON.stringify(finalReport, null, 2));
    console.log(`[compose-bench] Saved results to ${resultPath}`);
  } finally {
    try {
      runDocker(["compose", "-p", projectName, "-f", composeFile, "down", "-v"], { stdio: "ignore" });
    } catch {
      // ignore
    }
    for (const tmp of [composeFile, seedTmpPath, outTmpPath]) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
