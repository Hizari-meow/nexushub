# ADR-0002: Event Bus & Thiết kế Outbox Relay — Redis Streams vs NATS JetStream vs Apache Kafka

- **Trạng thái:** Accepted (Cập nhật v1.1 sau Review độc lập GĐ1: Bổ sung Outbox Relay, thứ tự `aggregate_id`, `F-01`, `F-11`)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
NexusHub cần truyền sự kiện tin cậy từ bảng `outbox_events` sang:
1. **Redis Pub/Sub** để các Realtime Gateway đẩy tin `chat.message` / `ctrl:revoke` (`F-01`).
2. **Search Indexer Worker** để cập nhật Meilisearch và **Wiki Stale Worker** (`F-11`).
Cần giải quyết triệt để bài toán: Outbox Relay chạy trên bảng có RLS (`F-02`), tránh bắn trùng, giữ đúng thứ tự sự kiện trên cùng `aggregate_id` (ví dụ `MessageUpdated` và `MessageDeleted` của cùng 1 tin nhắn), và chưa cần Kafka.

## 2. Lựa chọn đã xem xét (Options Considered)

| Tiêu chí | Apache Kafka | NATS JetStream | Redis Streams + PG Outbox Relay (Chọn) |
|---|---|---|---|
| **Chi phí hạ tầng (1 dev)** | Nặng (1–2+ GB RAM JVM/KRaft). | Nhẹ (~100 MB), thêm 1 broker mới. | **0 container mới** (dùng Redis 7 có sẵn). |
| **Độ bền gốc** | Commit log trên broker. | Stream disk trên broker. | **PostgreSQL `outbox_events`** là nguồn bền vững gốc; Redis Streams vận chuyển consumer groups (`MAXLEN ~ 100000`). |

## 3. Quyết định (Decision)
Chọn **PostgreSQL `outbox_events` + Outbox Relay Worker + Redis Streams & Pub/Sub** với thiết kế cụ thể (`F-01`, `F-02`, `F-11`):
1. **DB Role & Poll an toàn:** Outbox Relay chạy dưới `worker_system_user` (`NOBYPASSRLS`), chỉ được `GRANT SELECT` và **`GRANT UPDATE (status, retry_count, next_retry_at, sent_at)`** (cấm sửa `payload`, `workspace_id`, `aggregate_id`) dưới RLS policy hẹp theo hành động (`worker_outbox_select_pending` / `worker_outbox_update_pending`: chỉ nhìn và sửa các dòng `status = 'PENDING'`). Truy vấn poll dùng `SELECT ... FROM outbox_events WHERE status = 'PENDING' AND (next_retry_at IS NULL OR next_retry_at <= now()) ORDER BY id ASC LIMIT $1 FOR UPDATE SKIP LOCKED`.
   - **Quy tắc Outbox Payload mỏng (Thin Payload):** `outbox_events.payload` **chỉ chứa ID (`channelId`, `messageId`, `docId`, `seq`...) và metadata loại sự kiện**, tuyệt đối **không** chứa nội dung tin nhắn, văn bản hay dữ liệu nhạy cảm. Nhờ vậy Worker không cần quyền đọc nội dung chat (`messages`) và giảm kích thước row Outbox.
2. **Phân luồng kép theo loại sự kiện:**
   - Với sự kiện chat nóng (`chat.message.*`, `ctrl:revoke`): Outbox Relay đẩy thẳng lên **Redis Pub/Sub** (`at-least-once`, độ trễ thấp < 50 ms) và đánh dấu `SENT` — client chat khử trùng theo `(channelId, seq)`.
   - Với sự kiện bất đồng bộ (`search.upsert`, `search.delete`, `wiki.stale`): Outbox Relay đẩy vào **Redis Streams** (chia thành `N` stream shards theo `hash(aggregate_id) % N` hoặc dùng consumer key theo `aggregate_id` để các event của cùng 1 tài nguyên chạy tuần tự!).
3. **Miễn nhiễm Out-of-order ở Search Indexer (`F-11`):** Khi Search Worker xử lý `search.upsert`/`search.delete`, Worker **truy vấn lại trạng thái & `updated_at`/`deleted_at` mới nhất từ PostgreSQL** (hoặc kiểm tra `source_version` đang lưu trên Meilisearch: chỉ ghi đè nếu `incoming.version >= current.version`). Nhờ vậy dù `Updated` chạy sau `Deleted`, tin đã xoá vĩnh viễn không bao giờ hồi sinh trên Search!
4. **Retry & DLQ:** Lỗi xử lý tăng `retry_count` với backoff; quá 5 lần chuyển `status = 'DLQ'` để vận hành kiểm tra.

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Giải quyết dứt điểm lỗi mất push khi Gateway crash (`F-01`) và lỗi sai thứ tự event Search (`F-11`); loại bỏ gánh nặng Kafka.
- **Đánh đổi:** Outbox polling thêm 1 vòng poll định kỳ (ví dụ interval 20–50ms khi có việc, hoặc kết hợp `PG LISTEN/NOTIFY` đánh thức relay ngay lập tức để giảm độ trễ xuống ~5–15ms).

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Chuyển sang NATS JetStream / Kafka nếu lưu lượng vượt > 5.000 events/s hoặc cần tách consumer analytics dài ngày.
