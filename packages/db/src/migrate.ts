import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(CURRENT_DIR, "../migrations");

export interface RunMigrationsOptions {
  migrationsDir?: string;
  filter?: (filename: string) => boolean;
}

/**
 * Chạy các SQL migration theo thứ tự tên file trên pool truyền vào.
 * Theo quy ước vận hành: 0001..0005 là bootstrap tạo role/ownership; từ 0006+ bắt buộc chạy dưới `nexushub_schema_owner`.
 */
export async function runMigrations(
  migrationPool: Pool,
  dirOrOptions: string | RunMigrationsOptions = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const options: RunMigrationsOptions =
    typeof dirOrOptions === "string" ? { migrationsDir: dirOrOptions } : dirOrOptions;
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;

  await migrationPool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && (options.filter ? options.filter(f) : true))
    .sort();

  const applied: string[] = [];
  for (const file of files) {
    const exists = await migrationPool.query<{ filename: string }>(
      `SELECT filename FROM schema_migrations WHERE filename = $1`,
      [file],
    );
    if (exists.rows.length > 0) continue;

    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const client = await migrationPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(`INSERT INTO schema_migrations (filename) VALUES ($1)`, [file]);
      await client.query("COMMIT");
      applied.push(file);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  return applied;
}
