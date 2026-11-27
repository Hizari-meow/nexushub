# Kế hoạch Spike Kỹ thuật (Technical Spikes Plan) — NexusHub

**Phiên bản:** 1.2.0 (Ghi nhận kết quả chạy 3 spike & bổ sung mini-spike `SPIKE-03B` cho `RSK-021`)  
**Người lập:** `[VAI: Tech Lead / Scrum Master]`  
**Trạng thái:** `SPIKE-01`, `SPIKE-02`, `SPIKE-03` **ĐÃ CHẠY** ([spike-report.md](../05-quality/spike-report.md)). **`SPIKE-03B`** **CHƯA CHẠY** (dự kiến đầu GĐ5).  
**Liên kết:** [roadmap.md](../00-vision/roadmap.md), [risk-register.md](./risk-register.md), [spike-report.md](../05-quality/spike-report.md)

---

## Nguyên tắc thực hiện Spike
- Mỗi Spike có thời lượng giới hạn (time-boxed), viết nhánh/harness thử nghiệm riêng với hạ tầng thật (Docker/Testcontainers), **không cần UI trau chuốt**.
- Mọi kết quả đo được phải ghi lại trung thực kèm cấu hình phần cứng; nếu thất bại tiêu chí, phải cập nhật ADR trước khi tiếp tục.

---

## SPIKE-01: Outbox Relay, Giết Gateway ngay sau API Commit & Bù 1.000 Tin (`F-01`)

- **Thời điểm chạy dự kiến:** Đầu GĐ3
- **Thời gian giả định (1 dev + AI):** 1.5 – 2 ngày
- **ADR/Rủi ro liên quan:** `ADR-0001`, `ADR-0002`, `ADR-0006`, `ADR-0011`, `RSK-002`, `RSK-014`
- **Giả thuyết cần kiểm chứng:**
  1. Gateway gọi Internal HTTP keep-alive tới API (lưu `messages` + `outbox_events`), rồi **Outbox Relay Worker (`SKIP LOCKED`)** phát `chat.message` lên Redis Pub/Sub giữ được độ trễ nội bộ `outbox_relay_ms` p95 < 50 ms và đầu-cuối cục bộ p95 < 300 ms.
  2. **Kịch bản GÂY LỖI (`F-01`):** Gửi **1.000 tin** qua `gw-1` và `gw-2`. Chủ động **`SIGKILL` `gw-1` ngay tại thời điểm API vừa commit DB xong** (chặn/cắt trước khi `gw-1` kịp trả `chat.ack` cho sender!). Khi đó:
     - Các receiver nối vào `gw-2` vẫn phải nhận được tin đó qua **Outbox Relay → Redis Pub/Sub**;
     - Sender sau khi reconnect (hoặc nhận heartbeat `last_seq` nếu đang mở kênh khác) phải phát hiện thiếu/chưa ack, gửi lại `client_message_id` cũ (nhận `DUPLICATE` ack, không phát Pub/Sub lại) và/hoặc gọi `after_seq` để đủ **1.000/1.000 tin**, `seq = 1..1000`, `0` mất, `0` trùng.
- **Cách đo:**
  - Dựng Docker Compose (1 PG, 1 Redis, 1 NestJS API, 1 Outbox Relay Worker, 2 Gateways `gw-1`, `gw-2`).
  - Script Node/TS: 10 sender + 10 receiver gửi 1.000 tin (20 msg/s); dùng hook debug/proxy delay hoặc kill `gw-1` đúng lúc request `POST /internal/v1/chat/messages` vừa trả 201; kiểm tra `COUNT(*)`, `seq`, duplicate, số SQL queries trên kênh seed 5.000 `channel_members`, và histogram Prometheus.
- **Tiêu chí Thành công (Pass):**
  - `1.000/1.000` tin tới đủ ở mọi receiver (`0` mất, `0` trùng) dù `gw-1` bị `SIGKILL` ngay sau khi API commit.
  - Heartbeat `last_seq` phát hiện và kích hoạt bù tin trong ≤ 1 chu kỳ heartbeat (25s) khi kênh im ắng không có tin mới.
  - Số SQL queries mỗi tin khi kênh có 5.000 `channel_members` là O(1) (≤ 4 queries, 0 dòng scan `channel_members`).
  - `outbox_relay_ms` p95 < 50 ms và độ trễ đầu-cuối p95 < 300 ms trên máy chạy test (ghi kèm spec CPU/RAM).
- **Tiêu chí Thất bại (Fail → Hành động):**
  - Nếu `outbox_relay_ms` làm p95 > 300 ms → thêm API optimistic `redis.publish` sau commit kết hợp Outbox Relay backup (`ADR-0006` §5).

---

## SPIKE-02: Yjs + TipTap MIT qua 2 Gateways đồng thời & Compaction An toàn (`F-05`)

- **Thời điểm chạy dự kiến:** Đầu GĐ4
- **Thời gian giả định (1 dev + AI):** 2 ngày
- **ADR/Rủi ro liên quan:** `ADR-0004`, `RSK-003`, `RSK-013`
- **Giả thuyết cần kiểm chứng:**
  1. **Kịch bản GÂY LỖI (`F-05`):** Mở cùng một `docId` trên **2 Gateway khác nhau (`gw-1` và `gw-2`)** với 4 client online (2 trên `gw-1`, 2 trên `gw-2`) + 1 client offline sửa cục bộ 50 thao tác rồi online lại. Đồng thời chạy **Compaction Worker liên tục cứ mỗi 200ms** trong lúc 4 client đang bắn batch updates (400ms debounce) vào PostgreSQL!
  2. Kiểm chứng `pg_advisory_xact_lock` + xoá đúng `id = ANY($mergedIds)` đảm bảo **0 update bị mất** dù Compactor và Writer chạy đè nhau.
  3. Custom ProseMirror `Mark` (`commentThread` — 100% MIT, tự viết không phụ thuộc gói Pro) giữ đúng `threadId` khi chỉnh sửa đồng thời, và `VIEWER` gửi binary `Yjs Update` bị chặn `4003`.
- **Cách đo:**
  - Test script chạy với `yjs`, `y-protocols`, 2 Gateway nodes, Redis Pub/Sub và PostgreSQL thật.
  - Tạo 500 edits đồng thời qua `gw-1` & `gw-2` trong khi Compactor nén song song 10 lần; sau khi dừng gõ 2s, load lại `docId` từ DB cho 1 client thứ 6 hoàn toàn mới (`fresh load`) và so sánh JSON / `Y.encodeStateVector` với cả 5 client kia!
- **Tiêu chí Thành công (Pass):**
  - **6/6 client** (5 client chạy + 1 client fresh load từ snapshot+tail DB) có trạng thái ProseMirror JSON khớp nhau **100% từng byte** (`0` update mất do compaction).
  - `VIEWER` gửi update bị chặn `4003`; `DOC_ROLE_CHANGED` hạ quyền `EDITOR → VIEWER` có hiệu lực ngay trên room đang mở.
  - Custom `commentThread` mark đồng bộ qua 2 Gateway không bị hỏng schema.
- **Tiêu chí Thất bại (Fail → Hành động):**
  - Nếu custom Mark dễ mất neo khi xoá/sửa chéo đoạn → chuyển sang lưu `Y.RelativePosition` trong `Y.Map` (`ADR-0004` §5).
  - Nếu đồng bộ SyncStep1/2 giữa `gw-1` và `gw-2` qua Redis Pub/Sub phức tạp hoặc có race → áp dụng sticky routing bắt buộc + 1 active room leader lock trong Redis.

---

## SPIKE-03: Thu hồi Quyền khi Đang Tìm kiếm, Độ trễ Hội tụ Index & Tiếng Việt `đ/Đ` (`F-03`, `F-11`)

- **Thời điểm chạy dự kiến:** Đầu GĐ5
- **Thời gian giả định (1 dev + AI):** 1 – 1.5 ngày
- **ADR/Rủi ro liên quan:** `ADR-0003`, `ADR-0010`, `RSK-004`, `RSK-015`
- **Giả thuyết cần kiểm chứng:**
  1. **Kịch bản GÂY LỖI (`F-03` & `F-11`):** User `U1` đang liên tục gọi `GET /api/v1/search?q=ProjectApollo` mỗi 20ms. Tại thời điểm `T0`:
     - Ca A: Admin xoá `U1` khỏi kênh Private `#apollo`;
     - Ca B: Admin chuyển kênh `#apollo-pub` từ `PUBLIC` sang `PRIVATE` (không có `U1`) — kiểm tra cả lúc Worker Meilisearch đang lag nhân tạo 1.500 ms!
     - Ca C: Tin nhắn vừa sửa rồi xoá ngay (`MessageUpdated` đến sau `MessageDeleted`).
  2. Đo độ trễ thực tế từ `T0` cho tới khi Meilisearch index cập nhật xong (index convergence lag), đồng thời khẳng định **tại `T0 + 0ms..2000ms`, API trả về `hits = []` và `totalHits = 0` (không lộ `total_hits` thô)**.
  3. Kiểm chứng tiếng Việt `"đ/Đ → d"` (`search_text_folded`) và độ trễ filter `acl_tokens IN [...]` với **50, 200, 500 tokens**.
- **Cách đo:**
  - Testcontainers (PG + Redis + Outbox Relay + Search Worker + Meilisearch) với 50.000 bản ghi seed.
  - Chạy loop query liên tục trong 3 giây quanh mốc `T0` (bật artificial delay 1.5s trên Search Worker để ép xảy ra khoảng trễ đồng bộ), log toàn bộ response `hits.length`, `totalHits`, gợi ý typeahead, và thời điểm Meilisearch hoàn tất re-index.
- **Tiêu chí Thành công (Pass):**
  - **0 kết quả, 0 snippet, 0 suggest, 0 `totalHits` > 0** bị lộ cho `U1` ở mọi thời điểm sau `T0` (kể cả trong 1.5s Meilisearch chưa sync xong!).
  - Tin nhắn đã xoá không hồi sinh khi event đến lệch thứ tự.
  - Tìm `"dieu phoi"` khớp `"Điều phối"` 100%; truy vấn với 500 `acl_tokens` có p95 < 100 ms.
- **Tiêu chí Thất bại (Fail → Hành động):**
  - Nếu `acl_tokens IN [...]` > 200 phần tử quá chậm hoặc Meilisearch lag quá 2s → chuyển sang nhóm quyền hoặc PostgreSQL FTS (`ADR-0003` §5).

---

## SPIKE-03B (Mini-Spike đầu GĐ5 — CHƯA CHẠY): Bộ lọc `acl_tokens` Lớn trên Index Hàng chục Nghìn Tài liệu (`RSK-021`)

- **Thời điểm chạy dự kiến:** Đầu GĐ5 (trước khi code Search API chính thức)
- **Thời gian giả định (1 dev + AI):** 0.5 ngày
- **ADR/Rủi ro liên quan:** `ADR-0003`, `ADR-0010`, `RSK-021`
- **Giả thuyết cần kiểm chứng:** Meilisearch v1.12 xử lý bộ lọc `acl_tokens IN [...]` với hàng trăm tokens trên tập **50.000 tài liệu** vẫn giữ được độ trễ truy vấn thấp và không vượt giới hạn parser/query string.
- **Cách đo:**
  - Seed **50.000 bản ghi** vào Meilisearch (tin nhắn + wiki phân bổ trên 1.000 kênh/space), chạy mỗi mốc `100`, `300` và `500` tokens trong bộ lọc `acl_tokens IN [...]`, lặp 100 truy vấn mỗi mốc để đo `p50 / p95 / p99`.
- **Tiêu chí Thành công (Pass — Viết trước khi chạy):**
  - `0` lỗi parser / HTTP 4xx từ Meilisearch ở cả 3 mốc (`100 / 300 / 500` tokens).
  - Với mốc `300` và `500` tokens trên `50.000` tài liệu: độ trễ Meilisearch đạt **`p95 < 100 ms`** và **`p99 < 200 ms`**.
- **Tiêu chí Thất bại (Fail → Hành động):**
  - Nếu `p95 >= 100 ms` hoặc lỗi parser query dài → triển khai gộp nhóm quyền / giới hạn token filter hoặc chuyển Search sang PostgreSQL FTS (`ADR-0003` §5).
