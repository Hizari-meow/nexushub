-- Migration 0006 (Bootstrap): Tạo role auth_lookup_user quyền tối thiểu (NOSUPERUSER, NOBYPASSRLS)
-- phục vụ riêng luồng Pre-auth Login, Workspace Picker và Refresh Session trước khi có workspace context.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_lookup_user') THEN
    CREATE ROLE auth_lookup_user LOGIN PASSWORD 'auth_lookup_dev_pass'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;
