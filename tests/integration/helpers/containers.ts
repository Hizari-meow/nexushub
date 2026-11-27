import { Pool } from "pg";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { runMigrations } from "@nexushub/db";

export interface PostgresTestEnv {
  container: StartedPostgreSqlContainer;
  ownerPool: Pool;
  schemaOwnerPool: Pool;
  appPool: Pool;
  workerPool: Pool;
  stop: () => Promise<void>;
}

/**
 * Khởi tạo PostgreSQL 16 Testcontainer kèm migrations và 4 pool tách biệt:
 * - ownerPool: chỉ dùng cho bootstrap ban đầu / assertion hệ thống
 * - schemaOwnerPool: kết nối bằng `nexushub_schema_owner` (NOSUPERUSER, chạy migration 0006+)
 * - appPool: kết nối bằng `app_rls_user` (chịu FORCE RLS)
 * - workerPool: kết nối bằng `worker_system_user` (quyền tối thiểu)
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
  await runMigrations(ownerPool);

  const schemaOwnerPool = new Pool({
    connectionString: `postgres://nexushub_schema_owner:nexushub_schema_dev_pass@${host}:${port}/${db}`,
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

  return {
    container,
    ownerPool,
    schemaOwnerPool,
    appPool,
    workerPool,
    stop: async () => {
      await appPool.end();
      await workerPool.end();
      await schemaOwnerPool.end();
      await ownerPool.end();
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
