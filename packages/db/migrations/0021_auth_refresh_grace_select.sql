-- Migration 0021 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- Cấp quyền SELECT thêm cột `replaced_by_session_id` trên `refresh_sessions` cho `auth_lookup_user`
-- để AuthService kiểm tra an toàn cửa sổ ân hạn đa tab (chỉ cho phép khi phiên kế nhiệm cùng scope còn ACTIVE).

GRANT SELECT (replaced_by_session_id) ON public.refresh_sessions TO auth_lookup_user;
