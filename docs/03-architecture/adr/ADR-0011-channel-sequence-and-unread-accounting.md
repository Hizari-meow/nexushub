# ADR-0011: Chuỗi `seq` Theo Kênh, Trần Kênh Nóng & Tính toán Đọc/Chưa đọc

- **Trạng thái:** Accepted (Cập nhật v1.3 sau đo full-stack GĐ3a & tối ưu single-CTE GĐ3b Bước 0)
- **Ngày:** 2026-11-28
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Mỗi kênh Chat cần `seq` tăng dần (`1, 2, 3...`) và đếm tin chưa đọc cho hàng nghìn thành viên mà không ghi DB hàng loạt (`FR-CHAT-06`). Trong `SPIKE-01` Kịch bản E, ta đã kiểm chứng thực tế hành vi khoá dòng `channel_sequences` khi 20 người gửi bắn liên tục vào **1 kênh duy nhất**.

## 2. Kết quả Đo & Quyết định (Decision)

### 2.1 Cấp `seq` theo kênh & Trần thông lượng Kênh nóng
- Giữ nguyên phương án **`channel_sequences` tách bảng + Atomic `UPDATE ... RETURNING`** trong transaction lưu tin nhắn (không sinh gap khi rollback, các kênh khác nhau không khoá chéo nhau).
- **Trần thông lượng đo được:**
  - `SPIKE-01` (nền thô chưa RLS/JWT HTTP): 20 senders đồng thời vào 1 kênh -> **~213,4 msg/s**, ACK `p50 = 14 ms`, `p95 = 383 ms`, `p99 = 608 ms`.
  - **Full-stack thật trước tối ưu CTE** (`app_rls_user` + `FORCE RLS` + `SET LOCAL` + HTTP JWT + Outbox Relay + Gateway, 2.000 tin từ 20 senders): **`157,17 msg/s`**, ACK **`p50 = 82,57 ms`, `p95 = 328,74 ms`, `p99 = 498,46 ms`**, WS E2E **`p50 = 114,36 ms`, `p95 = 356,08 ms`, `p99 = 524,9 ms`**.
  - **Full-stack thật sau tối ưu single-CTE (`WITH seq_update, idem_insert, msg_insert, outbox_insert` — GĐ3b Bước 0):** gộp 4 câu lệnh ghi thành 1 round-trip SQL đặt ở cuối transaction -> **`205,09 msg/s` (+30,5%)**, ACK **`p50 = 69,78 ms`, `p95 = 253,61 ms` (`< 300 ms`), `p99 = 374,29 ms`**, WS E2E **`p50 = 158,16 ms`, `p95 = 358,16 ms`, `p99 = 475,58 ms`**.
- **Kiểm soát vận hành:** Rate limit trên Redis theo cặp `(workspaceId, channelId, userId)` (mặc định `10 tin / 5s`, cấu hình qua `CHAT_RATE_LIMIT_MAX` và `CHAT_RATE_LIMIT_WINDOW_SEC`) bảo vệ kênh đơn lẻ khỏi spam mà không khóa chéo kênh/người dùng khác.
- **Tối ưu thứ tự Transaction đã áp dụng:**
  1. Kiểm tra thành viên và idempotency (`message_idempotency_keys`) **trước** khi chạm tới `channel_sequences`.
  2. Gộp `UPDATE channel_sequences` + `INSERT message_idempotency_keys` + `INSERT messages` + `INSERT outbox_events` thành **một CTE `WITH` duy nhất** ở cuối transaction để thu hẹp thời gian giữ row-lock.

### 2.2 Mô hình Joined Channels vs Browse Public Channels & Unread
1. **Tách rõ 2 khái niệm:**
   - **Joined Channels (`channel_members` + `read_cursors`):** Private, DM, `#general` mặc định (auto-join) và Public channel đã bấm *"Tham gia"*. Chỉ những kênh này hiện trên Sidebar và tính unread.
   - **Browse Public Channels:** `MEMBER+` xem/tìm trước khi bấm Tham gia.
2. **Cập nhật Badge Sidebar:** `GET /api/v1/channels/unread-summary` khi mở app; tối đa 50 Joined Channels active gần nhất subscribe realtime trên Gateway; kênh còn lại đồng bộ qua polling `unread-summary` 30s.
3. **Trường hợp biên:** Tin xoá mềm giữ tombstone `seq`; Thread (`parent_message_id IS NOT NULL`) giữ `seq` nhưng không cộng vào unread kênh chính (trừ *"Also send to channel"*); Muted channel chỉ hiện chấm xám; thu hồi quyền xoá `channel_members` + đẩy `CHANNEL_ACCESS_REVOKED`.

## 3. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Ranh giới hiệu năng một kênh (~213 msg/s trên phần cứng dev) đã được đo thật và có phương án rate-limit + tối ưu CTE khi cần.
- **Đánh đổi:** Không hỗ trợ một kênh chat đơn lẻ nhận hàng nghìn tin/giây vượt trần row-lock PostgreSQL nếu chưa chuyển sang sequence ngoài DB.

## 4. Điều kiện xem xét lại (Revisit Triggers)
- Nếu nhu cầu nghiệp vụ (ví dụ bot/telemetry stream) đòi hỏi > 500 msg/s vào cùng 1 kênh → tách stream bot hoặc chuyển cấp `seq` sang Redis/batch watermark.
