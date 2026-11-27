# ADR-0011: Chuỗi `seq` Theo Kênh, Trần Kênh Nóng & Tính toán Đọc/Chưa đọc

- **Trạng thái:** Accepted (Cập nhật v1.2 sau thực nghiệm `SPIKE-01`)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Mỗi kênh Chat cần `seq` tăng dần (`1, 2, 3...`) và đếm tin chưa đọc cho hàng nghìn thành viên mà không ghi DB hàng loạt (`FR-CHAT-06`). Trong `SPIKE-01` Kịch bản E, ta đã kiểm chứng thực tế hành vi khoá dòng `channel_sequences` khi 20 người gửi bắn liên tục vào **1 kênh duy nhất**.

## 2. Kết quả Đo & Quyết định (Decision)

### 2.1 Cấp `seq` theo kênh & Trần thông lượng Kênh nóng
- Giữ nguyên phương án **`channel_sequences` tách bảng + Atomic `UPDATE ... RETURNING`** trong transaction lưu tin nhắn (không sinh gap khi rollback, các kênh khác nhau không khoá chéo nhau).
- **Trần thông lượng đo được (`SPIKE-01` Kịch bản E — không phải lỗi thiết kế):** Trên máy test (Intel i9-9880H, 16 GB RAM, PostgreSQL 16 Docker), khi **20 senders đồng thời gửi vào 1 kênh duy nhất**, kênh đạt thông lượng **~213,4 msg/s** với độ trễ ACK **`p50 = 14 ms`, `p95 = 383 ms`, `p99 = 608 ms`**. Đây là **trần thông lượng vật lý của một kênh đơn lẻ** trên phần cứng đó do tuần tự hoá trên 1 dòng đếm (cũng lớn hơn rất nhiều tốc độ đọc/gõ của con người trong một kênh chat).
- **Kiểm soát vận hành:** Dựa vào **rate limit theo kênh** (và per-user trong `realtime-protocol.md` §5) để bảo vệ kênh đơn lẻ không bị spam bão hoà làm tăng độ trễ cho người dùng khác.
- **Tối ưu thứ tự Transaction (Việc làm khi cần nếu sau này tải kênh nóng tăng):**
  1. Kiểm tra quyền thành viên và kiểm tra idempotency (`message_idempotency_keys`) **trước** khi chạm tới `channel_sequences`.
  2. Đặt lệnh `UPDATE channel_sequences SET last_seq = last_seq + 1 ... RETURNING last_seq` **muộn nhất có thể** trong transaction (hoặc gộp `UPDATE channel_sequences` + `INSERT messages` + `INSERT outbox_events` bằng CTE `WITH` trong một round-trip SQL duy nhất) để thu hẹp tối đa thời gian giữ row-lock.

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
