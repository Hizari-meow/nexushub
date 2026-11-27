import { Pool } from "pg";

/**
 * Tạo pool kết nối bằng role `worker_system_user` có quyền tối thiểu (KHÔNG có BYPASSRLS).
 * Role này chỉ truy cập được `outbox_events` và hàm `ensure_messages_partitions`.
 */
export function createWorkerPoolFromEnv(): Pool {
  const host = process.env.PG_HOST ?? "127.0.0.1";
  const port = Number(process.env.PG_PORT ?? 5436);
  const db = process.env.PG_DB ?? "nexushub";
  const user = process.env.PG_WORKER_USER ?? "worker_system_user";
  const password = process.env.PG_WORKER_PASS ?? "worker_sys_dev_pass";
  const url =
    process.env.DATABASE_WORKER_URL ??
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
  return new Pool({ connectionString: url, max: 10 });
}
