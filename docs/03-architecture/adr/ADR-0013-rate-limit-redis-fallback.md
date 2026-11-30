# ADR-0013: Hành vi Rate Limit Dự phòng Khi Redis Gặp Sự Cố

- **Trạng thái:** Accepted (GĐ3c Bước 0 — vá GĐ3b)
- **Ngày:** 2026-11-30
- **Người đề xuất:** `[VAI: Security & Platform Engineer]`
- **Người duyệt:** `[VAI: Tech Lead]`

## 1. Bối cảnh (Context)
Các điểm nóng bảo vệ hệ thống khỏi brute-force và spam (`POST /api/v1/auth/login` trong `RateLimitService` và `POST /api/v1/workspaces/:wsId/channels/:chId/messages` trong `ChatService`) sử dụng Redis làm kho đếm phân tán. Trước đây, nếu Redis mất kết nối hoặc timeout trong khi PostgreSQL vẫn hoạt động, các lệnh `this.redis.get/incr` không được bọc xử lý lỗi sẽ ném `500 Internal Server Error` làm sập hoàn toàn việc đăng nhập và gửi tin nhắn.

## 2. Phân loại Hành vi Dự phòng theo Mức Rủi Ro Endpoint

| Nhóm Endpoint | Chính sách khi Redis lỗi | Giới hạn dự phòng | Lý do |
|---|---|---|---|
| **Nhóm A — Đăng nhập (`POST /auth/login`)** | **Fail-degraded có siết chặt (Bounded In-Memory Fallback)** | Hạ ngưỡng theo IP từ `20 → 10` lượt/`15 phút` trên từng instance API; vẫn giữ nguyên bảng trễ luỹ tiến theo cặp `(emailHash, ip)` (`30s / 120s / 480s / 900s`) trong bộ nhớ cục bộ. | Tránh vô hiệu hoá toàn bộ đăng nhập khi Redis khởi động lại hoặc chập chờn, đồng thời siết một nửa ngưỡng IP để bù việc đếm cục bộ theo từng pod. Kết hợp Argon2id CPU-bound giúp brute-force không hiệu quả. |
| **Nhóm B — Gửi tin nhắn chat (`POST /channels/:id/messages`)** | **Fail-degraded có siết chặt (Bounded In-Memory Fallback)** | Giảm một nửa ngưỡng kênh từ `CHAT_RATE_LIMIT_MAX` xuống `max(3, floor(max / 2))` (mặc định `10 → 5` tin/`5s`) trên mỗi instance, trả HTTP `429 RATE_LIMITED` kèm `degraded: true`. | Bảo vệ người dùng không bị đứt liên lạc khẩn cấp và vẫn giữ lá chắn chống spam chạm tới khoá dòng `channel_sequences` của PostgreSQL; Outbox Relay polling (`40ms`/mặc định) sẽ bù phát khi Redis hồi phục. |
| **Nhóm C — Thao tác nhạy cảm cao khác (đổi mật khẩu hàng loạt, xoay secret quản trị, mời quy mô lớn — các GĐ sau)** | **Fail-closed (`503 SERVICE_UNAVAILABLE`)** *(dành cho API mở rộng GĐ6)* | Không cho phép chạy không có kho đếm tập trung. | Những thao tác quản trị có bán kính ảnh hưởng rộng không cần tính sẵn sàng tức thời ở mức từng giây khi Redis lỗi. |

## 3. Bảo vệ Bộ nhớ Cục bộ (Chống OOM khi Redis Đứt Lâu)
- `RateLimitService` giữ một `Map<string, { count, expiresAtMs }>` có **trần cứng `10.000` khoá** (`MAX_FALLBACK_KEYS`).
- Khi đạt ngưỡng trần, hệ thống quét dọn các mục hết hạn trước rồi loại bỏ khoá cũ nhất (FIFO eviction), tránh rủi ro attacker phun ngẫu nhiên triệu IP giả làm tràn RAM của API pod trong thời gian Redis gián đoạn.
- Log cảnh báo cấu trúc `{ rateLimitDegraded: true }` được tiết lưu tối đa 1 lần / 10 giây tránh ngập ổ đĩa log.

## 4. Kiểm chứng
- Unit test trong `apps/api/src/auth/auth.test.ts`: giả lập Redis ném `ECONNREFUSED`, chứng minh `RateLimitService` chuyển sang ngưỡng siết chặt (`10` lượt IP), vẫn áp dụng cooldown cặp `(emailHash, ip)`, không ném lỗi 500 và áp dụng `degradedMax` trong `consumeFixedWindow`.
- Integration test trong `tests/integration/chat-collab.test.ts`: làm hỏng Redis ngay trước khi gọi HTTP `POST /messages`, chứng minh vượt ngưỡng dự phòng trả `429 RATE_LIMITED` (`degraded: true`) và tự hồi phục khi Redis hoạt động lại.
