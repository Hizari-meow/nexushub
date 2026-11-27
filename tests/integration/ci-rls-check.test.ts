import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPostgresTestEnv, type PostgresTestEnv } from "./helpers/containers.js";

describe("CI-RLS-CHECK: Mọi bảng có workspace_id phải bật ENABLE + FORCE RLS", () => {
  let env: PostgresTestEnv;

  beforeAll(async () => {
    env = await startPostgresTestEnv();
  });

  afterAll(async () => {
    await env?.stop();
  });

  it("verifies relrowsecurity and relforcerowsecurity on every table with workspace_id", async () => {
    const res = await env.ownerPool.query<{
      table_name: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(`
      SELECT
        c.relname AS table_name,
        c.relrowsecurity,
        c.relforcerowsecurity
      FROM information_schema.columns col
      JOIN pg_class c ON c.relname = col.table_name
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = col.table_schema
      WHERE col.table_schema = 'public'
        AND col.column_name = 'workspace_id'
        AND c.relkind IN ('r', 'p')
        AND NOT c.relispartition
      ORDER BY c.relname;
    `);

    expect(res.rows.length).toBeGreaterThanOrEqual(5);
    for (const row of res.rows) {
      expect(row.relrowsecurity, `Table ${row.table_name} missing ENABLE ROW LEVEL SECURITY`).toBe(
        true,
      );
      expect(
        row.relforcerowsecurity,
        `Table ${row.table_name} missing FORCE ROW LEVEL SECURITY`,
      ).toBe(true);
    }
  });

  it("verifies neither app_rls_user nor worker_system_user has BYPASSRLS or SUPERUSER", async () => {
    const res = await env.ownerPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(`
      SELECT rolname, rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname IN ('app_rls_user', 'worker_system_user')
      ORDER BY rolname;
    `);

    expect(res.rows).toHaveLength(2);
    for (const role of res.rows) {
      expect(role.rolsuper, `${role.rolname} must not be SUPERUSER`).toBe(false);
      expect(role.rolbypassrls, `${role.rolname} must not have global BYPASSRLS`).toBe(false);
    }
  });
});
