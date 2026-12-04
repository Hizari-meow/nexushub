import { assertProductionSecurityConfig, resolveRequiredDbPassword } from "@nexushub/shared";
import { Pool } from "pg";
import { runMigrations } from "./migrate.js";

assertProductionSecurityConfig("migrate");

const host = process.env.PG_HOST ?? "127.0.0.1";
const port = Number(process.env.PG_PORT ?? 5436);
const db = process.env.PG_DB ?? "nexushub";

const schemaOwnerUser = process.env.PG_SCHEMA_OWNER_USER ?? "nexushub_schema_owner";
const schemaOwnerPass = resolveRequiredDbPassword(
  "PG_SCHEMA_OWNER_PASS",
  "nexushub_schema_dev_pass",
  "DATABASE_MIGRATE_URL",
);
const schemaOwnerUrl =
  process.env.DATABASE_MIGRATE_URL ??
  `postgres://${encodeURIComponent(schemaOwnerUser)}:${encodeURIComponent(schemaOwnerPass)}@${host}:${port}/${db}`;

const BOOTSTRAP_FILES = new Set([
  "0001_roles_and_core.sql",
  "0002_worker_outbox_column_rls.sql",
  "0003_partition_fn_least_privilege.sql",
  "0004_partition_direct_access_lockdown.sql",
  "0005_schema_owner_migrations.sql",
  "0006_auth_role_bootstrap.sql",
  "0019_search_indexer_role_bootstrap.sql",
]);

async function canUseSchemaOwner(pool: Pool): Promise<boolean> {
  try {
    const roleRes = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `);
    const role = roleRes.rows[0];
    if (!role) return false;
    if (role.rolsuper || role.rolbypassrls) {
      throw new Error("Migration role nexushub_schema_owner must not have SUPERUSER or BYPASSRLS");
    }
    const appliedRes = await pool.query<{ filename: string }>(
      `SELECT filename FROM schema_migrations WHERE filename IN ('0006_auth_role_bootstrap.sql', '0019_search_indexer_role_bootstrap.sql')`,
    );
    return appliedRes.rows.length === 2;
  } catch {
    return false;
  }
}

let bootstrapApplied: string[] = [];
const probeSchemaPool = new Pool({ connectionString: schemaOwnerUrl, max: 2 });
const alreadyBootstrapped = await canUseSchemaOwner(probeSchemaPool);
await probeSchemaPool.end();

if (!alreadyBootstrapped) {
  const ownerUser = process.env.PG_OWNER_USER ?? "nexushub_owner";
  const ownerPass = resolveRequiredDbPassword(
    "PG_OWNER_PASS",
    "nexushub_owner_dev_pass",
    "DATABASE_OWNER_URL",
  );
  const ownerUrl =
    process.env.DATABASE_OWNER_URL ??
    `postgres://${encodeURIComponent(ownerUser)}:${encodeURIComponent(ownerPass)}@${host}:${port}/${db}`;

  const ownerPool = new Pool({ connectionString: ownerUrl, max: 2 });
  try {
    bootstrapApplied = await runMigrations(ownerPool, {
      filter: (filename) => BOOTSTRAP_FILES.has(filename),
    });

    // Đồng bộ mật khẩu mạnh cho các role ứng dụng nếu biến môi trường production được truyền lúc khởi tạo DB mới
    const roleCredentials: Array<[string, string | undefined]> = [
      ["app_rls_user", process.env.PG_APP_PASS],
      ["auth_lookup_user", process.env.PG_AUTH_PASS],
      ["worker_system_user", process.env.PG_WORKER_PASS],
      ["search_indexer_user", process.env.PG_SEARCH_INDEXER_PASS],
      ["nexushub_schema_owner", process.env.PG_SCHEMA_OWNER_PASS],
    ];
    for (const [roleName, passVal] of roleCredentials) {
      if (passVal && passVal.length > 0) {
        const safeLiteral = `'${passVal.replaceAll("'", "''")}'`;
        await ownerPool.query(`ALTER ROLE ${roleName} WITH LOGIN PASSWORD ${safeLiteral}`);
      }
    }
  } finally {
    await ownerPool.end();
  }
}

const schemaOwnerPool = new Pool({ connectionString: schemaOwnerUrl, max: 2 });
try {
  const roleCheck = await schemaOwnerPool.query<{
    role_name: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(
    `SELECT current_user AS role_name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
  );
  const info = roleCheck.rows[0];
  if (!info || info.rolsuper || info.rolbypassrls) {
    throw new Error(
      `Expected non-superuser migration role, got ${info?.role_name ?? "unknown"} (rolsuper=${String(info?.rolsuper)})`,
    );
  }

  const schemaApplied = await runMigrations(schemaOwnerPool, {
    filter: (filename) => !BOOTSTRAP_FILES.has(filename),
  });
  const totalApplied = [...bootstrapApplied, ...schemaApplied];
  console.log(
    `Migration role: ${info.role_name} (rolsuper=${String(info.rolsuper)}, rolbypassrls=${String(info.rolbypassrls)})`,
  );
  console.log(
    `Migrations applied: ${totalApplied.length === 0 ? "none (up to date)" : totalApplied.join(", ")}`,
  );
} finally {
  await schemaOwnerPool.end();
}
