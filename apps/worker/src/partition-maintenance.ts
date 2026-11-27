import type { Pool } from "pg";

/**
 * Gọi hàm SECURITY DEFINER `ensure_messages_partitions` để tạo trước partition tháng
 * cho bảng `messages` (mặc định tháng hiện tại + 3 tháng tiếp theo theo ADR-0007).
 */
export async function ensureFuturePartitions(workerPool: Pool, monthsAhead = 3): Promise<string[]> {
  const res = await workerPool.query<{ partitions: string[] }>(
    `SELECT public.ensure_messages_partitions($1) AS partitions`,
    [monthsAhead],
  );
  return res.rows[0]?.partitions ?? [];
}
