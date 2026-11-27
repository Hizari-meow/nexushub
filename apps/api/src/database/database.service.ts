import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Pool } from "pg";
import { assertNonBypassRlsConnection, withTenantTx, type TenantDb } from "@nexushub/db";
import type { PoolClient } from "pg";

export const DB_APP_POOL = Symbol("DB_APP_POOL");

export function createAppPoolFromEnv(): Pool {
  const host = process.env.PG_HOST ?? "127.0.0.1";
  const port = Number(process.env.PG_PORT ?? 5436);
  const db = process.env.PG_DB ?? "nexushub";
  const user = process.env.PG_APP_USER ?? "app_rls_user";
  const password = process.env.PG_APP_PASS ?? "app_rls_dev_pass";
  const url =
    process.env.DATABASE_APP_URL ??
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
  return new Pool({ connectionString: url, max: 20 });
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(DB_APP_POOL) private readonly pool: Pool) {}

  async onModuleInit(): Promise<void> {
    await assertNonBypassRlsConnection(this.pool, process.env.PG_APP_USER ?? "app_rls_user");
  }

  /**
   * Mọi truy cập bảng nghiệp vụ đều bắt buộc đi qua hàm này để gắn `SET LOCAL app.workspace_id`.
   */
  withTenant<T>(
    workspaceId: string,
    fn: (ctx: { db: TenantDb; client: PoolClient }) => Promise<T>,
  ): Promise<T> {
    return withTenantTx(this.pool, workspaceId, fn);
  }

  async ping(): Promise<boolean> {
    const res = await this.pool.query("SELECT 1 AS ok");
    return res.rows.length === 1;
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
