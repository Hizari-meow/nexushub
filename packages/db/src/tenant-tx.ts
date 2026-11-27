import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import { UuidSchema } from "@nexushub/shared";
import { schema, type NexusSchema } from "./schema.js";

export type TenantDb = NodePgDatabase<NexusSchema>;

/**
 * Kiểm tra lúc khởi động ứng dụng/worker: từ chối chạy ngay lập tức nếu pool đang kết nối bằng
 * PostgreSQL role có quyền `SUPERUSER` hoặc `BYPASSRLS` (vì 2 quyền này vẫn bỏ qua `FORCE ROW LEVEL SECURITY`).
 */
export async function assertNonBypassRlsConnection(
  pool: Pool,
  expectedRole?: string,
): Promise<{ roleName: string }> {
  const res = await pool.query<{
    role_name: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(`
    SELECT current_user AS role_name, r.rolsuper, r.rolbypassrls
    FROM pg_roles r
    WHERE r.rolname = current_user
  `);

  const row = res.rows[0];
  if (!row) {
    throw new Error("Unable to inspect current PostgreSQL role from pg_roles");
  }
  if (row.rolsuper || row.rolbypassrls) {
    throw new Error(
      `Refusing to start with privileged PostgreSQL role "${row.role_name}" (rolsuper=${String(row.rolsuper)}, rolbypassrls=${String(row.rolbypassrls)}) — SUPERUSER and BYPASSRLS bypass FORCE ROW LEVEL SECURITY`,
    );
  }
  if (expectedRole && row.role_name !== expectedRole) {
    throw new Error(`Unexpected PostgreSQL role "${row.role_name}" (expected "${expectedRole}")`);
  }
  return { roleName: row.role_name };
}

/**
 * Thực thi một callback bên trong transaction PostgreSQL đã gắn chặt ngữ cảnh tenant.
 *
 * Vì sao dùng `set_config('app.workspace_id', $1, true)` (tương đương SET LOCAL)
 * thay vì `SET app.workspace_id` cấp session?
 * Khi dùng connection pool, một kết nối sẽ được tái sử dụng cho nhiều request/tenant khác nhau;
 * `SET` cấp session có thể làm rò rỉ ngữ cảnh tenant cũ sang request kế tiếp nếu không reset,
 * trong khi `set_config(..., true)` tự động xoá sạch ngay khi transaction COMMIT hoặc ROLLBACK.
 */
export async function withTenantTx<T>(
  pool: Pool,
  workspaceId: string,
  fn: (ctx: { db: TenantDb; client: PoolClient }) => Promise<T>,
): Promise<T> {
  const parsedWorkspaceId = UuidSchema.parse(workspaceId);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [parsedWorkspaceId]);
    const db = drizzle(client, { schema });
    const result = await fn({ db, client });
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Bỏ qua lỗi phụ khi rollback để giữ nguyên lỗi gốc
    }
    throw err;
  } finally {
    client.release();
  }
}
