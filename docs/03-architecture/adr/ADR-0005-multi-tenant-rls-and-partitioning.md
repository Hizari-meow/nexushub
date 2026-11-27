# ADR-0005: Cô lập Multi-tenant (2 DB Roles + FORCE RLS) & Chiến lược Phân vùng

- **Trạng thái:** Accepted (Cập nhật v1.2 tại GĐ2a: chuẩn hoá `worker_system_user` quyền tối thiểu, KHÔNG `BYPASSRLS` toàn cục)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Mọi dữ liệu nghiệp vụ của các Workspace nằm chung một cụm PostgreSQL. Cần bảo vệ chống rò rỉ chéo tenant (`RSK-005`), xử lý xung đột giữa `FORCE ROW LEVEL SECURITY` với các Worker đa tenant (`F-02`), xử lý giới hạn Foreign Key trên bảng `messages` đã phân vùng theo tháng (`F-02`), và ngăn lỗi quên bật RLS khi viết migration mới (`F-15`). Đồng thời ở GĐ2a, nguyên tắc Least Privilege yêu cầu `worker_system_user` không được cấp đặc quyền `BYPASSRLS` toàn cục để tránh mở rộng bề mặt rủi ro nếu worker pool bị khai thác.

## 2. Lựa chọn đã xem xét (Options Considered)
- **1 DB role duy nhất chạy cả API và Worker:** Bất khả thi khi bật `FORCE ROW LEVEL SECURITY` vì Outbox Relay Worker cần đọc `outbox_events` từ nhiều `workspace_id` cùng lúc trước khi set tenant context. → *Loại.*
- **`worker_system_user` có `BYPASSRLS` toàn cục:** Giải quyết được Outbox Relay nhưng trao quyền đọc/ghi toàn bộ mọi bảng tenant nếu không cẩn thận SQL grant. → *Loại trong triển khai GĐ2a.*
- **2 DB roles tách biệt quyền TỐI THIỂU (`app_rls_user` + `worker_system_user` đều `NOBYPASSRLS`):**
  - `app_rls_user`: chạy dưới `FORCE ROW LEVEL SECURITY` mọi bảng có `workspace_id`, bắt buộc đi qua `withTenantTx` (`SET LOCAL app.workspace_id`, `ADR-0007`).
  - `worker_system_user`: cũng đặt `NOBYPASSRLS`; chỉ được `GRANT` tường minh trên các bảng/hàm hệ thống thực sự cần (`SELECT, UPDATE` trên `outbox_events` kèm RLS policy riêng `worker_outbox_access`, và `EXECUTE` hàm `SECURITY DEFINER` `public.ensure_messages_partitions(INT)`), bị từ chối hoàn toàn (`permission denied`) với các bảng dữ liệu tenant (`messages`, `channels`, v.v.).
- **FK tới bảng partitioned `messages`:**
  - `messages` có PK `(id, created_at)` theo partition `RANGE (created_at)`.
  - `message_reactions` mang thêm `message_created_at` để đặt composite `FOREIGN KEY (message_id, message_created_at) REFERENCES messages(id, created_at) ON DELETE CASCADE`.
  - `messages.parent_message_id` (thread reply) **bỏ FK vật lý** tới `messages(id)` (trade-off: kiểm tra tồn tại `parent_message_id` cùng `(workspace_id, channel_id)` trong transaction ứng dụng trước khi `INSERT`), vì không thể ép mọi reply mang thêm `parent_created_at` qua API đơn giản mà không phức tạp hoá payload.

## 3. Quyết định (Decision)
1. Tách **2 PostgreSQL roles đều `NOBYPASSRLS`**: `app_rls_user` (chạy dưới `FORCE ROW LEVEL SECURITY` mọi bảng có `workspace_id`) và `worker_system_user` (quyền TỐI THIỂU: policy hẹp trên `outbox_events` + hàm `SECURITY DEFINER` tạo partition; không đọc được bảng nghiệp vụ nếu chưa cấp rõ quyền từng luồng).
2. Bắt buộc thêm **CI Schema Assertion Test (`NFR-05`)**: sau khi chạy toàn bộ migrations trên Testcontainers PostgreSQL, test tự động truy vấn `information_schema.columns` và `pg_class` để khẳng định **100% bảng có cột `workspace_id` đều bật `relrowsecurity = true AND relforcerowsecurity = true`** — nếu thiếu sẽ fail CI ngay lập tức!
3. Bảng `messages` phân vùng theo tháng (`RANGE (created_at)`); Worker tạo trước partition cho 3 tháng kế tiếp (`ADR-0007`); lộ trình sharding tương lai giữ theo `(workspace_id, channel_id)` / Tenant Cell Sharding.

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Bịt lỗ hổng migration quên bật RLS; cho phép Outbox Relay hoạt động sạch với `FORCE RLS`; migration `messages` chạy DDL hợp lệ trên PostgreSQL 16.
- **Đánh đổi:** Phải duy trì 2 connection pool nhỏ (1 cho API dùng `app_rls_user`, 1 cho Worker dùng `worker_system_user`); `parent_message_id` dựa vào kiểm tra transaction ở tầng service thay cho FK vật lý.

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Khi dữ liệu vượt > 1–2 TB hoặc Write IOPS bão hoà 1 primary node → tách cụm theo `workspace_id` (Tenant Cell Sharding).
