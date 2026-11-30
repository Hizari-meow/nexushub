# ADR-0011: Chuỗi `seq` Theo Kênh, Trần Kênh Nóng & Tính toán Đọc/Chưa đọc

- **Trạng thái:** Accepted (Cập nhật v1.4 sau đo lặp 5 vòng full-stack & phân tách ACK/E2E GĐ3c Bước 0)
- **Ngày:** 2026-11-30
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Mỗi kênh Chat cần `seq` tăng dần (`1, 2, 3...`) và đếm tin chưa đọc cho hàng nghìn thành viên mà không ghi DB hàng loạt (`FR-CHAT-06`). Trong `SPIKE-01` Kịch bản E, ta đã kiểm chứng thực tế hành vi khoá dòng `channel_sequences` khi 20 người gửi bắn liên tục vào **1 kênh duy nhất**.

## 2. Kết quả Đo & Quyết định (Decision)

### 2.1 Cấp `seq` theo kênh & Trần thông lượng Kênh nóng
- Giữ nguyên phương án **`channel_sequences` tách bảng + Atomic `UPDATE ... RETURNING`** trong transaction lưu tin nhắn (không sinh gap khi rollback, các kênh khác nhau không khoá chéo nhau).
- **Trần thông lượng & độ trễ đo được (`i9-9880H, 16 GiB RAM, Node v24.16.0, PG 16, Redis 7`):**
  - `SPIKE-01` (nền thô chưa RLS/JWT HTTP): 20 senders đồng thời vào 1 kênh -> `~213,4 msg/s`, ACK `p50 = 14 ms`, `p95 = 383 ms`, `p99 = 608 ms`.
  - **Full-stack thật trước tối ưu CTE (GĐ3a, 1 lần chạy 2.000 tin):** `157,17 msg/s`, ACK `p50 = 82,57 ms`, `p95 = 328,74 ms`, `p99 = 498,46 ms`, WS E2E `p50 = 114,36 ms`, `p95 = 356,08 ms`, `p99 = 524,9 ms`.
  - **Full-stack thật sau tối ưu single-CTE — chạy đơn 1 vòng (GĐ3b Bước 0):** `205,09 msg/s`, ACK `p50 = 69,78 ms`, `p95 = 253,61 ms`, `p99 = 374,29 ms`, WS E2E `p50 = 158,16 ms`, `p95 = 358,16 ms`, `p99 = 475,58 ms`.
  - **Đo lặp `5` vòng chuẩn hoá (GĐ3c Bước 0, `scripts/run-benchmark-hot-channel.ts` — toàn bộ load generator 20 `fetch` loops + API + Worker Outbox Relay `poll=40ms` + WS Gateway `hydrateBatch=15ms` chạy chung 1 tiến trình Node.js trên cùng máy với PG16 & Redis7 Docker):**
    - **Cấu hình A — Nới lỏng rate limit (`CHAT_RATE_LIMIT_MAX=100000`, cửa sổ `5s`, để 20 senders bắn 100 tin liên tiếp không bị 429 nhằm cô lập trần khoá dòng PostgreSQL, 5 vòng × 2.000 tin):**
      - Thông lượng: trung vị **`283,81 msg/s`** (`[246,70 .. 289,21]`)
      - HTTP ACK: `p50` **`50,16 ms`** (`[48,52 .. 54,18]`), `p95` **`177,69 ms`** (`[172,62 .. 200,58]`), `p99` **`260,30 ms`** (`[256,21 .. 336,17]`)
      - WS E2E (gửi → nhận): `p50` **`152,00 ms`** (`[150,37 .. 167,70]`), `p95` **`285,27 ms`** (`[276,82 .. 327,82]`), `p99` **`373,44 ms`** (`[365,42 .. 442,29]`)
      - Post-ACK delivery (`WS receive − HTTP ACK`): `p50` **`89,05 ms`** (`[83,19 .. 101,64]`), `p95` **`145,90 ms`** (`[145,08 .. 163,54]`)
    - **Cấu hình B — Bật rate limit mặc định (`CHAT_RATE_LIMIT_MAX=10`, `CHAT_RATE_LIMIT_WINDOW_SEC=5`, 5 vòng × 20 senders × 25 yêu cầu = 500 lượt/vòng):**
      - Chặn thành công: **`200`** tin `201 Accepted` + **`300`** lượt **`429 RATE_LIMITED`** đều đặn qua cả 5 vòng (`min=max`); `429` phản hồi ngay tại Redis (`p50 = 16,28 ms [13,39 .. 20,59]`, `p95 = 23,75 ms [18,85 .. 28,33]`) không chạm khoá DB; tin hợp lệ nhận đủ `200/200` qua WS.
- **Phân tích trung thực vì sao độ trễ WS E2E (`114 -> 158 ms` ở GĐ3b; `152 ms` trung vị ở GĐ3c) KHÔNG cải thiện theo HTTP ACK sau tối ưu CTE:**
  1. Tối ưu CTE chỉ rút ngắn đường ghi PostgreSQL (`ackP50`: `82,57 -> 50,16 ms`), không rút ngắn chuỗi **Post-ACK Delivery** (`postAckP50 = 89,05 ms`, chiếm ~59% WS E2E) vốn đi qua Outbox Relay Worker (`poll = 40 ms`, `SKIP LOCKED` lô `100` dòng) + Gateway `15 ms` hydrate batching + Internal API HTTP `batch-range` quay lại API + Redis cache + WS emit.
  2. Khi tốc độ commit tăng lên (`157 -> 205 -> 283 msg/s`), mật độ tin đổ vào mỗi lô Outbox/Hydrate tăng theo và 20 vòng lặp sinh tải + API + Worker + Gateway cùng tranh chấp 1 Node.js event loop và cầu mạng Docker trên cùng laptop, khiến `postAck` tăng bù lại phần giảm của `ack`. Muốn giảm thêm E2E cần tách process API/Worker/Gateway trên các node riêng hoặc giảm cửa sổ gom lô Gateway (`15 ms` → `5 ms`) khi tải thấp.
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
