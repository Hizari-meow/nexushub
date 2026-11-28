import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { assertNonBypassRlsConnection, schema, withTenantTx, type TenantDb } from "@nexushub/db";

export const DB_APP_POOL = Symbol("DB_APP_POOL");
export const DB_AUTH_POOL = Symbol("DB_AUTH_POOL");

function resolvePoolPassword(envKey: string, devFallback: string, hasFullUrl: boolean): string {
  const val = process.env[envKey];
  if (val && val.length > 0) return val;
  if (hasFullUrl) return "";
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "development" || nodeEnv === "test") {
    return devFallback;
  }
  throw new Error(`Missing ${envKey} outside development/test`);
}

export function createAppPoolFromEnv(): Pool {
  const host = process.env.PG_HOST ?? "127.0.0.1";
  const port = Number(process.env.PG_PORT ?? 5436);
  const db = process.env.PG_DB ?? "nexushub";
  const user = process.env.PG_APP_USER ?? "app_rls_user";
  const password = resolvePoolPassword(
    "PG_APP_PASS",
    "app_rls_dev_pass",
    Boolean(process.env.DATABASE_APP_URL),
  );
  const url =
    process.env.DATABASE_APP_URL ??
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
  return new Pool({ connectionString: url, max: 20 });
}

export function createAuthPoolFromEnv(): Pool {
  const host = process.env.PG_HOST ?? "127.0.0.1";
  const port = Number(process.env.PG_PORT ?? 5436);
  const db = process.env.PG_DB ?? "nexushub";
  const user = process.env.PG_AUTH_USER ?? "auth_lookup_user";
  const password = resolvePoolPassword(
    "PG_AUTH_PASS",
    "auth_lookup_dev_pass",
    Boolean(process.env.DATABASE_AUTH_URL),
  );
  const url =
    process.env.DATABASE_AUTH_URL ??
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
  return new Pool({ connectionString: url, max: 10 });
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(DB_APP_POOL) private readonly pool: Pool,
    @Inject(DB_AUTH_POOL) private readonly authPool: Pool,
  ) {}

  async onModuleInit(): Promise<void> {
    await Promise.all([
      assertNonBypassRlsConnection(this.pool, process.env.PG_APP_USER ?? "app_rls_user"),
      assertNonBypassRlsConnection(this.authPool, process.env.PG_AUTH_USER ?? "auth_lookup_user"),
    ]);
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

  /**
   * Chỉ dùng cho luồng Pre-auth Login/Workspace Picker/Refresh Rotation và Resolve Invite
   * trước khi xác định được `workspace_id` dưới role `auth_lookup_user` (`NOBYPASSRLS`).
   */
  async withAuthTx<T>(fn: (ctx: { db: TenantDb; client: PoolClient }) => Promise<T>): Promise<T> {
    const client = await this.authPool.connect();
    try {
      await client.query("BEGIN");
      const db = drizzle(client, { schema });
      const result = await fn({ db, client });
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Giữ nguyên lỗi gốc
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    const res = await this.pool.query("SELECT 1 AS ok");
    return res.rows.length === 1;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.pool.end(), this.authPool.end()]);
  }
}
