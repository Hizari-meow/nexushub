-- Migration 0012 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- Thêm edit_version và reaction_version tăng đơn điệu trên messages để chống lệch thứ tự mutation.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS edit_version INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reaction_version INT NOT NULL DEFAULT 0;
