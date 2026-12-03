import { Pool } from "pg";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { runMigrations } from "@nexushub/db";

export interface PostgresTestEnv {
  container: StartedPostgreSqlContainer;
  ownerPool: Pool;
  schemaOwnerPool: Pool;
  authPool: Pool;
  appPool: Pool;
  workerPool: Pool;
  searchIndexerPool: Pool;
  stop: () => Promise<void>;
}

const BOOTSTRAP_FILES = new Set([
  "0001_roles_and_core.sql",
  "0002_worker_outbox_column_rls.sql",
  "0003_partition_fn_least_privilege.sql",
  "0004_partition_direct_access_lockdown.sql",
  "0005_schema_owner_migrations.sql",
  "0006_auth_role_bootstrap.sql",
  "0019_search_indexer_role_bootstrap.sql",
]);

/**
 * Khởi tạo PostgreSQL 16 Testcontainer kèm migrations (bootstrap 0001..0006 bằng ownerPool,
 * các migration 0007+ chạy trực tiếp bằng nexushub_schema_owner) và 5 pool tách biệt.
 */
export async function startPostgresTestEnv(): Promise<PostgresTestEnv> {
  const container = await new PostgreSqlContainer("postgres:16-alpine")
    .withDatabase("nexushub_test")
    .withUsername("nexushub_owner")
    .withPassword("nexushub_owner_dev_pass")
    .start();

  const host = container.getHost();
  const port = container.getPort();
  const db = container.getDatabase();

  const ownerPool = new Pool({
    connectionString: container.getConnectionUri(),
    max: 5,
  });
  await runMigrations(ownerPool, { filter: (f) => BOOTSTRAP_FILES.has(f) });

  const schemaOwnerPool = new Pool({
    connectionString: `postgres://nexushub_schema_owner:nexushub_schema_dev_pass@${host}:${port}/${db}`,
    max: 5,
  });
  await runMigrations(schemaOwnerPool, { filter: (f) => !BOOTSTRAP_FILES.has(f) });

  const authPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${host}:${port}/${db}`,
    max: 5,
  });

  const appPool = new Pool({
    connectionString: `postgres://app_rls_user:app_rls_dev_pass@${host}:${port}/${db}`,
    max: 10,
  });

  const workerPool = new Pool({
    connectionString: `postgres://worker_system_user:worker_sys_dev_pass@${host}:${port}/${db}`,
    max: 5,
  });

  const searchIndexerPool = new Pool({
    connectionString: `postgres://search_indexer_user:search_idx_dev_pass@${host}:${port}/${db}`,
    max: 5,
  });

  return {
    container,
    ownerPool,
    schemaOwnerPool,
    authPool,
    appPool,
    workerPool,
    searchIndexerPool,
    stop: async () => {
      await searchIndexerPool.end();
      await appPool.end();
      await workerPool.end();
      await authPool.end();
      await schemaOwnerPool.end();
      await ownerPool.end();
      await container.stop();
    },
  };
}

export async function startMeiliTestContainer(): Promise<{
  container: StartedTestContainer;
  url: string;
  masterKey: string;
  stop: () => Promise<void>;
}> {
  const masterKey = "nexushub_test_meili_master_key_strong_32chars";
  const container = await new GenericContainer("getmeili/meilisearch:v1.12")
    .withEnvironment({
      MEILI_MASTER_KEY: masterKey,
      MEILI_NO_ANALYTICS: "true",
      MEILI_ENV: "development",
    })
    .withExposedPorts(7700)
    .start();

  const url = `http://${container.getHost()}:${container.getMappedPort(7700)}`;
  // Đợi /health sẵn sàng
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) break;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  return {
    container,
    url,
    masterKey,
    stop: async () => {
      await container.stop();
    },
  };
}

export async function startRedisTestContainer(): Promise<{
  container: StartedTestContainer;
  host: string;
  port: number;
  stop: () => Promise<void>;
}> {
  const container = await new GenericContainer("redis:7.2-alpine").withExposedPorts(6379).start();
  return {
    container,
    host: container.getHost(),
    port: container.getMappedPort(6379),
    stop: async () => {
      await container.stop();
    },
  };
}
