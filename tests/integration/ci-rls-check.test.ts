import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@nexushub/db";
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

    expect(res.rows.length).toBeGreaterThanOrEqual(22);
    const tableNames = res.rows.map((r) => r.table_name);
    expect(tableNames).toContain("message_idempotency_keys");
    expect(tableNames).toContain("message_reactions");
    expect(tableNames).toContain("message_mentions");
    expect(tableNames).toContain("read_cursors");
    expect(tableNames).toContain("documents");
    expect(tableNames).toContain("wiki_spaces");
    expect(tableNames).toContain("wiki_space_members");
    expect(tableNames).toContain("wiki_pages");
    expect(tableNames).toContain("wiki_page_links");
    expect(tableNames).toContain("search_outbox_events");
    expect(tableNames).toContain("search_index_state");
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

  it("handles child partitions: verifies parent FORCE RLS and zero direct privileges for app/worker/PUBLIC", async () => {
    const partRes = await env.ownerPool.query<{
      partition_name: string;
      parent_name: string;
      parent_rls: boolean;
      parent_force_rls: boolean;
      app_direct_priv: boolean;
      worker_direct_priv: boolean;
      indexer_direct_priv: boolean;
      public_direct_priv: boolean;
    }>(`
      SELECT
        c.relname AS partition_name,
        p.relname AS parent_name,
        p.relrowsecurity AS parent_rls,
        p.relforcerowsecurity AS parent_force_rls,
        has_table_privilege('app_rls_user', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS app_direct_priv,
        has_table_privilege('worker_system_user', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS worker_direct_priv,
        has_table_privilege('search_indexer_user', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS indexer_direct_priv,
        has_table_privilege('public', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS public_direct_priv
      FROM information_schema.columns col
      JOIN pg_class c ON c.relname = col.table_name
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = col.table_schema
      JOIN pg_inherits i ON i.inhrelid = c.oid
      JOIN pg_class p ON p.oid = i.inhparent
      WHERE col.table_schema = 'public'
        AND col.column_name = 'workspace_id'
        AND c.relispartition = true
      ORDER BY c.relname;
    `);

    expect(partRes.rows.length).toBeGreaterThanOrEqual(4);
    for (const part of partRes.rows) {
      expect(
        part.parent_rls && part.parent_force_rls,
        `Parent ${part.parent_name} of partition ${part.partition_name} must enforce FORCE RLS`,
      ).toBe(true);
      expect(
        part.app_direct_priv,
        `app_rls_user must NOT have direct table privilege on partition ${part.partition_name}`,
      ).toBe(false);
      expect(
        part.worker_direct_priv,
        `worker_system_user must NOT have direct table privilege on partition ${part.partition_name}`,
      ).toBe(false);
      expect(
        part.indexer_direct_priv,
        `search_indexer_user must NOT have direct table privilege on partition ${part.partition_name}`,
      ).toBe(false);
      expect(
        part.public_direct_priv,
        `PUBLIC must NOT have direct table privilege on partition ${part.partition_name}`,
      ).toBe(false);
    }
  });

  it("verifies app_rls_user, worker_system_user, auth_lookup_user, and search_indexer_user do NOT have BYPASSRLS or SUPERUSER", async () => {
    const res = await env.ownerPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(`
      SELECT rolname, rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname IN ('app_rls_user', 'worker_system_user', 'auth_lookup_user', 'search_indexer_user')
      ORDER BY rolname;
    `);

    expect(res.rows).toHaveLength(4);
    for (const role of res.rows) {
      expect(role.rolsuper, `${role.rolname} must not be SUPERUSER`).toBe(false);
      expect(role.rolbypassrls, `${role.rolname} must not have global BYPASSRLS`).toBe(false);
    }
  });

  it("verifies ensure_messages_partitions is owned by a non-superuser role and revoked from PUBLIC", async () => {
    const fnRes = await env.ownerPool.query<{
      owner_name: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      public_can_exec: boolean;
      worker_can_exec: boolean;
      app_can_exec: boolean;
    }>(`
      SELECT
        r.rolname AS owner_name,
        r.rolsuper,
        r.rolbypassrls,
        has_function_privilege('public', p.oid, 'EXECUTE') AS public_can_exec,
        has_function_privilege('worker_system_user', p.oid, 'EXECUTE') AS worker_can_exec,
        has_function_privilege('app_rls_user', p.oid, 'EXECUTE') AS app_can_exec
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'public' AND p.proname = 'ensure_messages_partitions';
    `);

    expect(fnRes.rows).toHaveLength(1);
    const fn = fnRes.rows[0]!;
    expect(fn.owner_name).toBe("nexushub_schema_owner");
    expect(fn.rolsuper).toBe(false);
    expect(fn.rolbypassrls).toBe(false);
    expect(fn.public_can_exec).toBe(false);
    expect(fn.app_can_exec).toBe(false);
    expect(fn.worker_can_exec).toBe(true);
  });

  it("verifies migrations 0006+ run cleanly under non-superuser nexushub_schema_owner", async () => {
    const roleRes = await env.schemaOwnerPool.query<{
      role_name: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user AS role_name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleRes.rows[0]).toEqual({
      role_name: "nexushub_schema_owner",
      rolsuper: false,
      rolbypassrls: false,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexushub-mig-owner-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "0099_test_schema_owner_table.sql"),
        `
        CREATE TABLE IF NOT EXISTS schema_owner_probe (
          id UUID PRIMARY KEY,
          workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE
        );
        ALTER TABLE schema_owner_probe ENABLE ROW LEVEL SECURITY;
        ALTER TABLE schema_owner_probe FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation_app ON schema_owner_probe
          FOR ALL TO app_rls_user
          USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
          WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);
        GRANT SELECT, INSERT ON schema_owner_probe TO app_rls_user;
        `,
        "utf8",
      );

      const applied = await runMigrations(env.schemaOwnerPool, tmpDir);
      expect(applied).toEqual(["0099_test_schema_owner_table.sql"]);

      const ownerCheck = await env.ownerPool.query<{ tableowner: string }>(
        `SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'schema_owner_probe'`,
      );
      expect(ownerCheck.rows[0]?.tableowner).toBe("nexushub_schema_owner");
    } finally {
      await env.schemaOwnerPool.query(`DROP TABLE IF EXISTS schema_owner_probe`);
      await env.schemaOwnerPool.query(
        `DELETE FROM schema_migrations WHERE filename = '0099_test_schema_owner_table.sql'`,
      );
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
