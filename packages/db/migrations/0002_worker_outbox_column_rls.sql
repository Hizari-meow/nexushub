-- Migration 0002: Thu hẹp quyền worker_system_user trên outbox_events:
-- 1) Thêm cột sent_at để ghi nhận thời điểm gửi.
-- 2) Giới hạn UPDATE theo cột (chỉ status, retry_count, next_retry_at, sent_at) — KHÔNG cho phép sửa payload/workspace_id/aggregate_id.
-- 3) Thay policy rộng FOR ALL USING (true) bằng các policy hẹp theo hành động & trạng thái.

ALTER TABLE outbox_events
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;

REVOKE INSERT, UPDATE, DELETE ON outbox_events FROM worker_system_user;
GRANT SELECT ON outbox_events TO worker_system_user;
GRANT UPDATE (status, retry_count, next_retry_at, sent_at) ON outbox_events TO worker_system_user;

DROP POLICY IF EXISTS worker_outbox_access ON outbox_events;

-- PostgreSQL RLS yêu cầu dòng vừa UPDATE ... WHERE vẫn thoả chính sách SELECT trong lúc chuyển trạng thái.
-- Cho phép worker thấy dòng PENDING (để poll/lock), dòng SENT trong cửa sổ 1 phút ngay khi cập nhật xong (dữ liệu SENT lịch sử tự ẩn),
-- và dòng DLQ mới chuyển khi next_retry_at IS NULL.
CREATE POLICY worker_outbox_select_active ON outbox_events
  FOR SELECT TO worker_system_user
  USING (
    status = 'PENDING'
    OR (status = 'SENT' AND sent_at >= now() - interval '1 minute')
    OR (status = 'DLQ' AND next_retry_at IS NULL)
  );

-- Worker chỉ được UPDATE các dòng đang PENDING (cấm sửa lại dòng đã SENT hoặc DLQ)
CREATE POLICY worker_outbox_update_pending ON outbox_events
  FOR UPDATE TO worker_system_user
  USING (status = 'PENDING')
  WITH CHECK (status IN ('PENDING', 'SENT', 'DLQ'));
