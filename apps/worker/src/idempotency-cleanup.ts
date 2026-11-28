import type { Pool } from "pg";

/**
 * Xoá theo lô các khoá idempotency đã quá hạn TTL (mặc định 30 ngày)
 * thông qua hàm SECURITY DEFINER tối thiểu quyền cho worker_system_user.
 */
export async function cleanupExpiredIdempotencyKeys(
  workerPool: Pool,
  retentionDays = 30,
  batchSize = 5000,
): Promise<number> {
  let totalDeleted = 0;
  // Lặp tối đa 200 lô mỗi lần chạy để tránh giữ vòng lặp vô hạn
  for (let i = 0; i < 200; i++) {
    const res = await workerPool.query<{ deleted_count: number }>(
      `SELECT public.cleanup_expired_idempotency_keys($1, $2) AS deleted_count`,
      [retentionDays, batchSize],
    );
    const deleted = Number(res.rows[0]?.deleted_count ?? 0);
    totalDeleted += deleted;
    if (deleted < batchSize) break;
  }
  return totalDeleted;
}
