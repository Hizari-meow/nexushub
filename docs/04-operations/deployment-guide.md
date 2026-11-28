# Hướng dẫn Triển khai & Bảo mật Môi trường — NexusHub

**Người lập:** `[VAI: Security Engineer]`, `[VAI: SRE / DevOps]`  
**Phạm vi:** Quản lý bí mật (Secrets), Phân quyền PostgreSQL khi triển khai ngoài môi trường dev (`staging` / `production`).

---

## 1. Nguyên tắc Mật khẩu & Biến Môi trường (KHÔNG Mặc định Ngoài Dev)

- **Tuyệt đối không dùng mật khẩu mặc định khi `NODE_ENV` không phải `development` hoặc `test`:**
  - Công cụ chạy migration ([packages/db/src/migrate-cli.ts](../../packages/db/src/migrate-cli.ts)) sẽ **từ chối chạy** (`throw Error`) nếu `NODE_ENV=production` hoặc `staging` mà thiếu `PG_SCHEMA_OWNER_PASS` (hoặc `DATABASE_MIGRATE_URL`). Mật khẩu mặc định `nexushub_schema_dev_pass` chỉ tồn tại trong migration khởi tạo cho Docker dev local và **bắt buộc phải xoay vòng (rotate)** ngay khi dựng DB `staging`/`production`.
  - Bắt buộc cấu hình các bí mật sau qua Secret Manager / biến môi trường hệ thống:
    - `DATABASE_MIGRATE_URL` hoặc `PG_SCHEMA_OWNER_PASS` (chạy migration `0006+` bằng `nexushub_schema_owner`, `NOSUPERUSER NOBYPASSRLS`)
    - `DATABASE_APP_URL` hoặc `PG_APP_PASS` (`app_rls_user`, chịu `FORCE RLS`)
    - `DATABASE_WORKER_URL` hoặc `PG_WORKER_PASS` (`worker_system_user`, `NOBYPASSRLS`)
    - `DATABASE_AUTH_URL` hoặc `PG_AUTH_PASS` (`auth_lookup_user`, `NOBYPASSRLS`)
    - `JWT_SECRET` (tối thiểu 32 bytes ngẫu nhiên, ví dụ `openssl rand -base64 48`)
    - `COOKIE_SECURE=true` (bắt buộc bật dưới HTTPS ở staging/production)
    - `ALLOWED_WS_ORIGINS` (danh sách domain web hợp lệ cách nhau bởi dấu phẩy, phục vụ `Origin` check chống CSWSH)

---

## 2. Quy trình Khởi tạo Database Ngoài Dev

```sql
-- Chạy một lần sau khi bootstrap 0001..0006 trên cụm staging/production để xoay vòng mật khẩu dev:
ALTER ROLE nexushub_schema_owner WITH PASSWORD '<SECRET_FROM_VAULT>';
ALTER ROLE app_rls_user          WITH PASSWORD '<SECRET_FROM_VAULT>';
ALTER ROLE worker_system_user    WITH PASSWORD '<SECRET_FROM_VAULT>';
ALTER ROLE auth_lookup_user      WITH PASSWORD '<SECRET_FROM_VAULT>';
```

Sau bước bootstrap ban đầu, tài khoản `nexushub_owner` (superuser) chỉ giữ ở kho bí mật khẩn cấp; mọi lần nâng cấp schema thường kỳ chạy bằng:

```bash
NODE_ENV=production DATABASE_MIGRATE_URL="postgres://nexushub_schema_owner:<SECRET>@<HOST>:5432/nexushub" pnpm db:migrate
```
