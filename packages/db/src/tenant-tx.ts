import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import { UuidSchema } from "@nexushub/shared";
import { schema, type NexusSchema } from "./schema.js";

export type TenantDb = NodePgDatabase<NexusSchema>;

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
