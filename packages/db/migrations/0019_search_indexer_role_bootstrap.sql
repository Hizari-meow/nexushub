-- Migration 0019 (Bootstrap): Tạo role search_indexer_user quyền tối thiểu (NOSUPERUSER, NOBYPASSRLS)
-- phục vụ riêng cho Worker lập chỉ mục tìm kiếm và công cụ CLI reindex/check-consistency.
-- Role này hoàn toàn chỉ-đọc trên các cột cần thiết của bảng nguồn dưới FORCE RLS, không có quyền ghi dữ liệu nghiệp vụ.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'search_indexer_user') THEN
    CREATE ROLE search_indexer_user LOGIN PASSWORD 'search_idx_dev_pass'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;
