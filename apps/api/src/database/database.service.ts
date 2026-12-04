import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { assertNonBypassRlsConnection, schema, withTenantTx, type TenantDb } from "@nexushub/db";
import { resolveRequiredDbPassword } from "@nexushub/shared";

export const DB_APP_POOL = Symbol("DB_APP_POOL");
export const DB_AUTH_POOL = Symbol("DB_AUTH_POOL");

export function createAppPoolFromEnv(): Pool {
  const host = process.env.PG_HOST ?? "127.0.0.1";
  const port = Number(process.env.PG_PORT ?? 5436);
  const db = process.env.PG_DB ?? "nexushub";
  const user = process.env.PG_APP_USER ?? "app_rls_user";
  const password = resolveRequiredDbPassword("PG_APP_PASS", "app_rls_dev_pass", "DATABASE_APP_URL");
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
  const password = resolveRequiredDbPassword(
    "PG_AUTH_PASS",
    "auth_lookup_dev_pass",
    "DATABASE_AUTH_URL",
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
   * Giữ 1 kết nối `PoolClient` xuyên suốt một yêu cầu nhiều bước (ví dụ Search: Tx1 đọc phạm vi quyền ->
   * gọi HTTP Meilisearch ngoài transaction -> Tx2 hậu kiểm fail-closed trên snapshot READ COMMITTED mới),
   * tránh chi phí mượn/trả pool 2 lần mà không giữ khoá/snapshot DB trong lúc chờ mạng.
   */
  async withDedicatedClient<T>(
    fn: (helpers: {
      runTenantTx: <R>(workspaceId: string, txFn: (client: PoolClient) => Promise<R>) => Promise<R>;
    }) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    const runTenantTx = async <R>(
      workspaceId: string,
      txFn: (c: PoolClient) => Promise<R>,
    ): Promise<R> => {
      if (!workspaceId || workspaceId.trim().length === 0) {
        throw new Error("TENANT_CONTEXT_MISSING: workspaceId must be non-empty");
      }
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId]);
        const res = await txFn(client);
        await client.query("COMMIT");
        return res;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    };

    try {
      return await fn({ runTenantTx });
    } finally {
      client.release();
    }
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
