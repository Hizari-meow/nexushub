import { Pool } from "pg";
import { runMigrations } from "./migrate.js";

const host = process.env.PG_HOST ?? "127.0.0.1";
const port = Number(process.env.PG_PORT ?? 5436);
const db = process.env.PG_DB ?? "nexushub";
const user = process.env.PG_OWNER_USER ?? "nexushub_owner";
const password = process.env.PG_OWNER_PASS ?? "nexushub_owner_dev_pass";

const ownerUrl =
  process.env.DATABASE_OWNER_URL ??
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;

const pool = new Pool({ connectionString: ownerUrl });
try {
  const applied = await runMigrations(pool);
  console.log(
    `Migrations applied: ${applied.length === 0 ? "none (up to date)" : applied.join(", ")}`,
  );
} finally {
  await pool.end();
}
