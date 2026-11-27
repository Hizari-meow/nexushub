# ADR-0001: Kiến trúc Backend (NestJS Modular Monolith + Realtime Gateway tách tiến trình) & Giao tiếp Gateway ↔ Persistence

- **Trạng thái:** Accepted (Cập nhật v1.1 sau Review độc lập GĐ1)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
NexusHub cần xây dựng MVP Lõi (và mở rộng sang Đợt 2 khi lõi xanh) với **1 lập trình viên + AI**. Hệ thống có 2 đặc tính tải khác hẳn nhau: API nghiệp vụ (HTTP ngắn hạn, ACID, RLS) và Realtime Gateway (WebSocket kết nối dài hạn cho Chat và Yjs CRDT). Ngoài ra cần chốt rõ cách Gateway giao tiếp với lớp lưu trữ/API để bảo toàn ranh giới module và xử lý đúng failure mode khi Gateway lỗi giữa chừng (`F-01`, `F-05`, `F-06`).

## 2. Lựa chọn đã xem xét (Options Considered)

### 2.1 Kiến trúc tổng thể Backend
- **A (Microservices hoàn toàn từ đầu):** Loại — quá nặng cho 1 dev + AI.
- **B (Monolith gộp HTTP + WS):** Loại — deploy API làm rớt toàn bộ WS connections.
- **C (NestJS Modular Monolith + Realtime Gateway tiến trình riêng + Worker tiến trình riêng):** Giữ ranh giới module cứng trong Monolith, tách riêng tiến trình giữ socket dài hạn và tiến trình chạy nền.

### 2.2 Cách Realtime Gateway giao tiếp với Lớp lưu trữ / API (So sánh 3 phương án)

| Tiêu chí | Phương án 1: **Gateway gọi Internal API (HTTP/RPC) sang NestJS API** | Phương án 2: **Gateway import Chat/Doc Module dùng Pool DB riêng** | Phương án 3: **Gateway chỉ đẩy lệnh qua Broker (Redis Streams)** |
|---|---|---|---|
| **Ranh giới Module** | **Sạch nhất:** Mọi validation, RLS (`app_rls_user`), `AuthorizationFacade`, `TransactionalOutbox` tập trung tại NestJS API. | **Rò rỉ:** 2 tiến trình cùng giữ ORM/RLS/Outbox chọc vào cùng bảng. | **Sạch về code**, nhưng tách rời đồng bộ. |
| **Độ trễ đường nóng** | Thêm **1 hop nội bộ** (~0.5–2 ms với HTTP/1.1 keep-alive / Undici). | **Thấp nhất** (đi thẳng DB). | **Cao & biến động** (qua queue + worker poll mới có `seq`). |
| **Quản lý DB Pool** | Tập trung ở API/Worker; scale Gateway không nhân DB connections. | Scale Gateway làm tăng `max_connections` PG. | Tập trung ở Worker. |
| **Xử lý ACK & Failure mode (`F-01`)** | Gateway `await` nhận `{ messageId, seq, status }` trả `chat.ack` ngay cho người gửi; **còn việc phát `chat.message` lên Redis Pub/Sub giao cho Outbox Relay Worker** (hoặc API post-commit) để Gateway có crash ngay sau HTTP response thì tin vẫn tới các client khác! | Vẫn bị rủi ro mất push nếu Gateway crash sau khi commit DB trước khi publish Redis. | Khó trả `chat.ack` đồng bộ ngay. |

## 3. Quyết định (Decision)
1. Chọn **NestJS Modular Monolith** (các module MVP Lõi giao tiếp qua `*.facade.ts` và `outbox_events`) + **Realtime Gateway tách tiến trình** (`/ws/chat` và `/ws/docs/:docId`, xác thực qua One-time WS Ticket `ADR-0007`).
2. Chọn **Phương án 1 (Gateway gọi Internal HTTP keep-alive tới NestJS API)**:
   - Chat (`chat.send`): Gateway gọi `POST /internal/v1/chat/messages` → API lưu PG + `outbox_events` → Gateway trả `chat.ack` về người gửi; **Outbox Relay Worker** phát `chat.message` lên Redis Pub/Sub (`F-01`).
   - Yjs (`/ws/docs/:docId`): Gateway đệm và gom batch updates theo chu kỳ **400 ms debounce** rồi gọi `POST /internal/v1/docs/:id/yjs-updates` (`F-05`).
   - Kiểm tra quyền đọc/tài liệu: Truy vấn trực tiếp qua API hoặc nhận push thu hồi tức thì qua `ctrl:revoke` (`F-03`, `F-06`).

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Bảo toàn ranh giới module và `FORCE RLS`; miễn nhiễm lỗi "API commit xong nhưng Gateway crash mất push Pub/Sub"; giảm bão ghi PG khi gõ Yjs.
- **Đánh đổi:** Thêm ~1–2 ms hop nội bộ + độ trễ Outbox Relay (mục tiêu p95 < 50 ms, cần đo trong `SPIKE-01`); Yjs debounce 400 ms có cửa sổ mất tối đa 400 ms nếu Gateway chết đột ngột trước khi client khác/IndexedDB đồng bộ lại.
- **Bảo mật:** `/internal/v1/*` chỉ mở trên internal network Docker/K8s và bắt buộc xác thực service secret header.

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Nếu `SPIKE-01` chứng minh Internal HTTP + Outbox Relay không đạt `p95 < 300 ms` → chuyển sang gRPC/UDS hoặc API tự phát Pub/Sub ngay sau commit (giữ Outbox làm fallback bù).
