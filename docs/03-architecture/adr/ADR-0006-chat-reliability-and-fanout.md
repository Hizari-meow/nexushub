# ADR-0006: Giao thức Tin cậy Chat Realtime — Outbox Relay, Khử trùng Gateway/Client & Fan-out

- **Trạng thái:** Accepted (Cập nhật v1.2 sau thực nghiệm `SPIKE-01`)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Chat cần đảm bảo không mất/trùng tin khi rớt mạng hoặc tắt Gateway (`NFR-02`), độ trễ mục tiêu `p95 < 300 ms` (`NFR-01`) và mở rộng tới ~5.000 thành viên/kênh (`PRD.md` Phương án `b`). Qua thực nghiệm `SPIKE-01` (so sánh 2 chế độ phát trên 1.000 tin nhắn), chúng ta có số liệu thực tế để chốt dứt khoát cơ chế phát Pub/Sub và hợp đồng khử trùng/bù tin ở Gateway & Client.

## 2. Lựa chọn đã xem xét (Options Considered)

### 2.1 Cơ chế phát `chat.message` lên Redis Pub/Sub
- **Mode 1: Chỉ Outbox Relay (`SKIP LOCKED` + tín hiệu đánh thức Redis `outbox:wakeup` + polling dự phòng):**
  - Thực nghiệm `SPIKE-01` (2.000 mẫu đo): `p50 = 22 ms`, `p95 = 40 ms`, `p99 = 55 ms`, `1.000` publishes cho `1.000` tin.
  - **Ưu điểm:** Chỉ có **một đường phát duy nhất**, kiến trúc đơn giản, không làm gấp đôi lưu lượng Redis Pub/Sub.
- **Mode 2: API phát ngay sau commit + Outbox Relay làm lưới an toàn:**
  - Thực nghiệm `SPIKE-01`: `p50 = 0 ms`, `p95 = 22 ms`, `p99 = 32 ms`, nhưng tạo **`2.000` publishes cho `1.000` tin** (2 đường phát đè nhau).
  - *Kết luận chọn Mode 1:* Chọn Mode 1 làm mặc định vì **ĐƠN GIẢN HƠN (một đường phát)**, tránh nhân đôi tải Pub/Sub — **không phải vì Mode 1 nhanh hơn** (Mode 2 thực tế có p95 thấp hơn 18 ms), mà vì `p95 = 40 ms` của Mode 1 đã dư rất nhiều so với ngưỡng `300 ms`.

## 3. Quyết định (Decision)
1. **Chọn Mode 1 làm mặc định (Store-First + Outbox Relay + `outbox:wakeup` + Polling dự phòng):**
   - API lưu `messages` + `outbox_events` trong cùng transaction, sau commit phát tín hiệu nhẹ `outbox:wakeup` qua Redis Pub/Sub và trả `chat.ack` về Gateway.
   - **Bắt buộc có polling dự phòng** (ví dụ chu kỳ `50–100 ms` khi rảnh) trong Outbox Relay để tự quét lại `outbox_events` ngay cả khi tín hiệu đánh thức `outbox:wakeup` bị rớt.
   - Nếu `chat.send` gửi lại gặp `DUPLICATE`, API trả `chat.ack` với `seq` cũ, không tạo `outbox_events` mới và **không phát lại Pub/Sub**.
2. **Khử trùng ở cả Gateway và Client:**
   - **Gateway khử trùng theo `(channelId, seq)`** (giữ tập/cửa sổ các `seq` vừa phát gần đây trên bộ nhớ cục bộ) trước khi đẩy frame xuống client (giảm spam nếu nhiều relay cùng xử lý lại sự cố).
   - **Client PHẢI có bộ đệm sắp xếp theo `seq`** (reorder buffer), tự khử trùng theo `(channelId, seq)` và tự gọi bù `GET /channels/:id/messages?after_seq=...` khi thấy lỗ hổng `seq` — **không dựa vào giả định sự kiện luôn đến đúng thứ tự** (dù `SPIKE-01` chưa quan sát thấy sai thứ tự trong kịch bản D).
3. **Cơ chế phát hiện thiếu tin theo ngữ cảnh (Heartbeat vs Crash):**
   - **Khi Gateway chết / đứt kết nối:** Client phát hiện ngắt kết nối ngay lập tức, tự reconnect (backoff + jitter) và gọi `after_seq` **bù ngay**.
   - **Khi tin bị mất âm thầm trên kết nối còn mở ở kênh im ắng:** Heartbeat chu kỳ **25 giây** mang theo `last_seq` của các kênh đang mở — nghĩa là tin mất âm thầm trong trường hợp này có thể được phát hiện **chậm tới 25 giây** trước khi kích hoạt `after_seq` bù tin.
4. **Fan-out, Presence & Backpressure:** Giữ nguyên Channel-Level Topic Fan-out, `LARGE_CHANNEL_THRESHOLD = 300`, Joined-channel sidebar badge (max 50 topic + polling 30s), Outbound Queue Cap 256 frames (`4009 SLOW_CONSUMER`) và Graceful Shutdown (`ws.reconnect_hint`).

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Một đường phát duy nhất dễ debug, tiết kiệm 50% lưu lượng Pub/Sub so với Mode 2, đã chứng minh chịu được `SIGKILL` Gateway ngay sau API commit (`20/20` trong `SPIKE-01`).
- **Đánh đổi:** Tín hiệu `outbox:wakeup` có độ trễ thêm ~18–22 ms so với publish trực tiếp từ API; khi tín hiệu mất âm thầm mà không ai nhắn tiếp, client mất tối đa 25s tới kỳ heartbeat mới phát hiện. *(Lưu ý: số đo `p95 = 40 ms` ở `SPIKE-01` chưa bao gồm chi phí `FORCE RLS` + `SET LOCAL` + kiểm tra thành viên người gửi — sẽ đo lại ở GĐ3.)*

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Nếu khi thêm `FORCE RLS` + `SET LOCAL` + tải thực tế GĐ3/GĐ6, Outbox Relay khiến độ trễ p95 tiệm cận hoặc vượt `300 ms` → bật Mode 2 (API optimistic publish + Relay safety net) dựa sẵn trên cơ chế khử trùng theo `(channelId, seq)` ở Gateway & Client.
