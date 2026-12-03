import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { runMigrations } from "@nexushub/db";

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
 * Kiểm thử sao lưu -> khôi phục THẬT (pg_dump -> restore sang DB mới hoàn toàn -> xác minh toàn vẹn dữ liệu + CI-RLS-CHECK).
 * Dùng Postgres 16 trong Docker container để kiểm chứng ngay trên máy phát triển/CI mà không chạm DB thật.
 */
async function main() {
  const container = await new PostgreSqlContainer("postgres:16-alpine")
    .withDatabase("nexushub_src")
    .withUsername("nexushub_owner")
    .withPassword("nexushub_owner_dev_pass")
    .start();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexushub-backup-test-"));
  const dumpFile = path.join(tmpDir, "nexushub_src.dump");

  try {
    const host = container.getHost();
    const port = container.getPort();
    const cid = container.getId();

    const srcOwnerPool = new Pool({ connectionString: container.getConnectionUri(), max: 3 });
    await runMigrations(srcOwnerPool, { filter: (f) => BOOTSTRAP_FILES.has(f) });
    const srcSchemaPool = new Pool({
      connectionString: `postgres://nexushub_schema_owner:nexushub_schema_dev_pass@${host}:${port}/nexushub_src`,
      max: 3,
    });
    await runMigrations(srcSchemaPool, { filter: (f) => !BOOTSTRAP_FILES.has(f) });
    await srcSchemaPool.end();

    // Seed dữ liệu mẫu đa tenant (2 workspace, channels, messages, wiki spaces/pages, audit_logs)
    const wsA = crypto.randomUUID();
    const wsB = crypto.randomUUID();
    const userA = crypto.randomUUID();
    const chA = crypto.randomUUID();
    const docA = crypto.randomUUID();
    const spaceA = crypto.randomUUID();

    await srcOwnerPool.query(
      `INSERT INTO users (id, email, password_hash, display_name)
       VALUES ($1, 'backup-verify@example.com', '$argon2id$stub', 'Backup Verifier')`,
      [userA],
    );
    await srcOwnerPool.query(
      `INSERT INTO workspaces (id, slug, name) VALUES ($1, 'backup-ws-a', 'Workspace A'), ($2, 'backup-ws-b', 'Workspace B')`,
      [wsA, wsB],
    );
    await srcOwnerPool.query(
      `INSERT INTO workspace_memberships (id, workspace_id, user_id, role, status)
       VALUES ($1, $2, $3, 'OWNER', 'ACTIVE')`,
      [crypto.randomUUID(), wsA, userA],
    );
    await srcOwnerPool.query(
      `INSERT INTO channels (id, workspace_id, type, name) VALUES ($1, $2, 'PUBLIC', 'general')`,
      [chA, wsA],
    );
    await srcOwnerPool.query(
      `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role)
       VALUES ($1, $2, 'DR Runbook Source', 'WIKI_PAGE', $3, 'INHERIT_SPACE', 'EDITOR')`,
      [docA, wsA, userA],
    );
    await srcOwnerPool.query(
      `INSERT INTO wiki_spaces (id, workspace_id, slug, name, acl_mode, verify_interval_days, created_by)
       VALUES ($1, $2, 'ops', 'Operations', 'WORKSPACE', 30, $3)`,
      [spaceA, wsA, userA],
    );
    await srcOwnerPool.query(
      `INSERT INTO wiki_pages (document_id, workspace_id, space_id, sort_order, status, published_at, verified_at, verified_by, verify_due_at)
       VALUES ($1, $2, $3, 0, 'PUBLISHED', now(), now(), $4, now() + interval '30 days')`,
      [docA, wsA, spaceA, userA],
    );
    await srcOwnerPool.end();

    // 1. Tạo bản sao lưu thật pg_dump -Fc
    const tDump0 = performance.now();
    const dumpBytes = execFileSync(
      "docker",
      [
        "exec",
        cid,
        "pg_dump",
        "-U",
        "nexushub_owner",
        "-d",
        "nexushub_src",
        "-Fc",
        "--no-owner",
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    fs.writeFileSync(dumpFile, dumpBytes);
    const dumpMs = Number((performance.now() - tDump0).toFixed(2));

    // 2. Tạo DATABASE MỚI HOÀN TOÀN (nexushub_restored) & khôi phục dưới nexushub_schema_owner
    const tRestore0 = performance.now();
    execFileSync("docker", [
      "exec",
      cid,
      "psql",
      "-U",
      "nexushub_owner",
      "-d",
      "nexushub_src",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      "CREATE DATABASE nexushub_restored OWNER nexushub_schema_owner;",
    ]);
    execFileSync("docker", [
      "exec",
      cid,
      "psql",
      "-U",
      "nexushub_owner",
      "-d",
      "nexushub_restored",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      "GRANT USAGE, CREATE ON SCHEMA public TO nexushub_schema_owner;",
    ]);
    execFileSync(
      "docker",
      [
        "exec",
        "-i",
        cid,
        "pg_restore",
        "-U",
        "nexushub_schema_owner",
        "-d",
        "nexushub_restored",
        "--no-owner",
        "--role=nexushub_schema_owner",
        "-1",
      ],
      { input: dumpBytes, maxBuffer: 64 * 1024 * 1024 },
    );
    const restoreMs = Number((performance.now() - tRestore0).toFixed(2));

    // 3. Kiểm tra toàn vẹn dữ liệu + CI-RLS-CHECK + test cô lập app_rls_user trên DB vừa khôi phục
    const restoredOwnerPool = new Pool({
      connectionString: `postgres://nexushub_owner:nexushub_owner_dev_pass@${host}:${port}/nexushub_restored`,
      max: 3,
    });
    const restoredAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${host}:${port}/nexushub_restored`,
      max: 3,
    });

    try {
      const counts = await restoredOwnerPool.query(`SELECT
            (SELECT count(*)::text FROM workspaces) AS workspaces,
            (SELECT count(*)::text FROM users) AS users,
            (SELECT count(*)::text FROM channels) AS channels,
            (SELECT count(*)::text FROM documents) AS documents,
            (SELECT count(*)::text FROM wiki_pages) AS wiki_pages`);
      const c = counts.rows[0];
      if (
        Number(c.workspaces) !== 2 ||
        Number(c.users) !== 1 ||
        Number(c.channels) !== 1 ||
        Number(c.documents) !== 1 ||
        Number(c.wiki_pages) !== 1
      ) {
        throw new Error(`Data integrity mismatch after restore: ${JSON.stringify(c)}`);
      }

      // CI-RLS-CHECK: Mọi bảng cha có cột workspace_id đều phải ENABLE + FORCE RLS trên DB khôi phục,
      // và mọi partition con phải có 0 quyền trực tiếp với app_rls_user/worker_system_user/PUBLIC.
      const rlsViolations = await restoredOwnerPool.query(
        `SELECT DISTINCT col.table_name AS tablename
         FROM information_schema.columns col
         JOIN pg_class cls ON cls.relname = col.table_name
         JOIN pg_namespace ns ON ns.oid = cls.relnamespace AND ns.nspname = col.table_schema
         WHERE col.table_schema = 'public'
           AND col.column_name = 'workspace_id'
           AND cls.relkind IN ('r', 'p')
           AND NOT cls.relispartition
           AND NOT (cls.relrowsecurity AND cls.relforcerowsecurity)`,
      );
      if (rlsViolations.rows.length > 0) {
        throw new Error(
          `CI-RLS-CHECK failed on restored DB for: ${rlsViolations.rows.map((r) => r.tablename).join(", ")}`,
        );
      }

      const partPrivViolations = await restoredOwnerPool.query(
        `SELECT cls.relname AS partition_name
         FROM pg_class cls
         JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname = 'public'
           AND cls.relispartition
           AND (
             has_table_privilege('app_rls_user', cls.oid, 'SELECT, INSERT, UPDATE, DELETE')
             OR has_table_privilege('worker_system_user', cls.oid, 'SELECT, INSERT, UPDATE, DELETE')
             OR has_table_privilege('public', cls.oid, 'SELECT, INSERT, UPDATE, DELETE')
           )`,
      );
      if (partPrivViolations.rows.length > 0) {
        throw new Error(
          `Child partition direct-privilege violation on restored DB: ${partPrivViolations.rows.map((r) => r.partition_name).join(", ")}`,
        );
      }

      // Xác minh app_rls_user trên DB khôi phục thực sự chỉ thấy dữ liệu của tenant đang set
      const client = await restoredAppPool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsB]);
        const crossTenantDocs = await client.query(`SELECT id FROM documents`);
        if (crossTenantDocs.rows.length !== 0) {
          throw new Error("Cross-tenant RLS leak detected on restored DB");
        }
        await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsA]);
        const ownDocs = await client.query(`SELECT id FROM documents`);
        if (ownDocs.rows.length !== 1) {
          throw new Error("Restored tenant query returned unexpected count");
        }
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      console.log(
        JSON.stringify(
          {
            status: "ok",
            dumpSizeBytes: dumpBytes.length,
            dumpMs,
            restoreMs,
            restoredCounts: c,
            rlsViolations: 0,
            crossTenantCheck: "passed",
          },
          null,
          2,
        ),
      );
    } finally {
      await restoredAppPool.end();
      await restoredOwnerPool.end();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await container.stop();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
