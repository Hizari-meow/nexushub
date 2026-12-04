import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { GenericContainer } from "testcontainers";
import { runMigrations } from "@nexushub/db";
import { bootstrapMeiliScopedKeys } from "@nexushub/shared/meili-client";

const BOOTSTRAP_FILES = new Set([
  "0001_roles_and_core.sql",
  "0002_worker_outbox_column_rls.sql",
  "0003_partition_fn_least_privilege.sql",
  "0004_partition_direct_access_lockdown.sql",
  "0005_schema_owner_migrations.sql",
  "0006_auth_role_bootstrap.sql",
  "0019_search_indexer_role_bootstrap.sql",
]);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Đợi server sẵn sàng
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function runCommand(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit", env });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function main() {
  const meiliMasterKey = "nexushub_meili_dev_key_12345";
  const [pgContainer, redisContainer, meiliContainer, apiPort, gatewayPort, workerPort, webPort] =
    await Promise.all([
      new PostgreSqlContainer("postgres:16-alpine")
        .withDatabase("nexushub_e2e")
        .withUsername("nexushub_owner")
        .withPassword("nexushub_owner_dev_pass")
        .start(),
      new GenericContainer("redis:7.2-alpine").withExposedPorts(6379).start(),
      new GenericContainer("getmeili/meilisearch:v1.12")
        .withEnvironment({
          MEILI_MASTER_KEY: meiliMasterKey,
          MEILI_NO_ANALYTICS: "true",
          MEILI_ENV: "development",
        })
        .withExposedPorts(7700)
        .start(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
    ]);

  let apiProc;
  let workerProc;
  let gatewayProc;
  let webProc;

  try {
    const pgHost = pgContainer.getHost();
    const pgPort = String(pgContainer.getPort());
    const pgDb = pgContainer.getDatabase();
    const redisHost = redisContainer.getHost();
    const redisPort = String(redisContainer.getMappedPort(6379));
    const meiliUrl = `http://${meiliContainer.getHost()}:${meiliContainer.getMappedPort(7700)}`;
    await waitForHttp(`${meiliUrl}/health`);
    const meiliKeys = await bootstrapMeiliScopedKeys({
      host: meiliUrl,
      masterKey: meiliMasterKey,
    });

    const ownerPool = new Pool({ connectionString: pgContainer.getConnectionUri(), max: 5 });
    await runMigrations(ownerPool, { filter: (f) => BOOTSTRAP_FILES.has(f) });
    await ownerPool.end();

    const schemaOwnerPool = new Pool({
      connectionString: `postgres://nexushub_schema_owner:nexushub_schema_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 5,
    });
    await runMigrations(schemaOwnerPool, { filter: (f) => !BOOTSTRAP_FILES.has(f) });
    await schemaOwnerPool.end();

    const baseUrl = `http://127.0.0.1:${webPort}`;
    const commonEnv = {
      ...process.env,
      NODE_ENV: "test",
      PG_HOST: pgHost,
      PG_PORT: pgPort,
      PG_DB: pgDb,
      PG_APP_USER: "app_rls_user",
      PG_APP_PASS: "app_rls_dev_pass",
      PG_AUTH_USER: "auth_lookup_user",
      PG_AUTH_PASS: "auth_lookup_dev_pass",
      PG_WORKER_USER: "worker_system_user",
      PG_WORKER_PASS: "worker_sys_dev_pass",
      PG_SEARCH_INDEXER_USER: "search_indexer_user",
      PG_SEARCH_INDEXER_PASS: "search_idx_dev_pass",
      REDIS_HOST: redisHost,
      REDIS_PORT: redisPort,
      MEILI_URL: meiliUrl,
      API_PORT: String(apiPort),
      GATEWAY_PORT: String(gatewayPort),
      WORKER_PORT: String(workerPort),
      COOKIE_SECURE: "false",
      ALLOWED_WS_ORIGINS: baseUrl,
      JWT_SECRET: "nexushub_e2e_jwt_secret_minimum_32_bytes_key",
      INTERNAL_API_SECRET: "nexushub_e2e_internal_api_secret_key",
    };
    delete commonEnv.MEILI_MASTER_KEY;

    apiProc = spawn("node", ["apps/api/dist/main.js"], {
      stdio: "inherit",
      env: {
        ...commonEnv,
        MEILI_SEARCH_KEY: meiliKeys.searchKey,
        MEILI_SEARCH_KEY_UID: meiliKeys.searchKeyUid,
      },
    });
    await waitForHttp(`http://127.0.0.1:${apiPort}/readyz`);

    workerProc = spawn("node", ["apps/worker/dist/main.js"], {
      stdio: "inherit",
      env: {
        ...commonEnv,
        MEILI_INDEXER_KEY: meiliKeys.indexerKey,
      },
    });
    await waitForHttp(`http://127.0.0.1:${workerPort}/readyz`);

    gatewayProc = spawn("node", ["apps/gateway/dist/main.js"], {
      stdio: "inherit",
      env: commonEnv,
    });
    await waitForHttp(`http://127.0.0.1:${gatewayPort}/readyz`);

    const webEnv = {
      ...process.env,
      NODE_ENV: "production",
      API_INTERNAL_ORIGIN: `http://127.0.0.1:${apiPort}`,
      GATEWAY_PUBLIC_URL: `ws://127.0.0.1:${gatewayPort}`,
      PORT: String(webPort),
    };
    webProc = spawn(
      path.resolve("apps/web/node_modules/.bin/next"),
      ["start", "-p", String(webPort), "-H", "127.0.0.1"],
      {
        cwd: "apps/web",
        stdio: "inherit",
        env: webEnv,
      },
    );
    await waitForHttp(`${baseUrl}/api/health`);

    await runCommand("pnpm", ["--config.verifyDepsBeforeRun=false", "exec", "playwright", "test"], {
      ...process.env,
      E2E_BASE_URL: baseUrl,
    });
  } finally {
    webProc?.kill("SIGTERM");
    gatewayProc?.kill("SIGTERM");
    workerProc?.kill("SIGTERM");
    apiProc?.kill("SIGTERM");
    await redisContainer.stop();
    await meiliContainer.stop();
    await pgContainer.stop();
  }
}

await main();
