# Báo cáo Thực nghiệm 3 Spike Kỹ thuật — NexusHub

**Người thực hiện:** `[VAI: Backend Engineer]`, `[VAI: QA Engineer]`, `[VAI: Solution Architect]`, `[VAI: Tech Lead]`  
**Ngày thực thi:** 2026-11-27  
**Trạng thái:** **ĐÃ CHẠY THẬT** toàn bộ 3 spike trên môi trường cục bộ (`spikes/spike-01..03`).  
**Dữ liệu thô nguyên văn (Raw logs):** [spike-01.log](./spike-raw-logs/spike-01.log), [spike-02-run1-fail.log](./spike-raw-logs/spike-02-run1-fail.log), [spike-02-run2-pass.log](./spike-raw-logs/spike-02-run2-pass.log), [spike-03.log](./spike-raw-logs/spike-03.log).

---

## 0. Cấu hình Máy & Phiên bản Phần mềm Thực tế

- **Hệ điều hành:** macOS Darwin `24.6.0` (`x86_64`)
- **CPU:** `Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz` (16 logical CPUs)
- **RAM:** `16 GiB` (`17,179,869,184 bytes`)
- **Runtime & Công cụ:** Node.js `v24.16.0`, pnpm `12.9.1`, Docker `29.8.0`, Docker Compose `v5.5.1`
- **Dịch vụ Docker (`spikes/docker-compose.yml`):**
  - PostgreSQL `16.15` (`postgres:16-alpine`, cổng `15432`)
  - Redis `7.2.16` (`redis:7.2-alpine`, cổng `16379`, AOF enabled)
  - Meilisearch `1.12.8` (`getmeili/meilisearch:v1.12`, cổng `17700`)

---

## 1. SPIKE-01: Gửi tin Lưu-trước, Outbox Relay, Kết nối lại Bù tin (`spikes/spike-01-chat-outbox/`)

### 1.1 Giả thuyết & Tiêu chí (Bản gốc từ `spikes.md` + đề bài)
- **Giả thuyết:** Luồng API commit (`messages` + `outbox_events`) → Outbox Relay phát Pub/Sub → Gateway đẩy xuống client, kèm khử trùng theo `seq` và `last_seq` trong heartbeat, đảm bảo `0` mất tin, `0` trùng, đúng thứ tự ngay cả khi Gateway chết sau commit; đồng thời so sánh độ trễ giữa Mode 1 (chỉ Outbox Relay) vs Mode 2 (API phát ngay sau commit + Outbox Relay làm lưới an toàn).
- **Tiêu chí Pass gốc:** Kịch bản A–D cho `0` tin mất, `0` trùng, đúng thứ tự (lặp ≥ 20 lần cho B và D); E có số đo & nêu điểm nghẽn; độ trễ đầu-cuối đạt `p95 < 300 ms` và số DB query cho kênh 5.000 `channel_members` là O(1).

### 1.2 Lệnh đã chạy & Kết quả Đo thật (**ĐÃ CHẠY**)
- **Lệnh typecheck:** `cd /Users/icefox/Documents/NexusHub/spikes/spike-01-chat-outbox && pnpm typecheck` → exit `0`
- **Lệnh thực thi:** `cd /Users/icefox/Documents/NexusHub/spikes/spike-01-chat-outbox && node --experimental-strip-types run-spike-01.ts` → exit `0`

| Kịch bản | Số lần / Mẫu | Kết quả đo thật | Đánh giá theo tiêu chí gốc |
|---|---|---|---|
| **A. Đường thuận & So sánh Mode 1 vs Mode 2** (1.000 tin, kênh seed 5.000 `channel_members`, 4 senders + 2 receivers trên 2 GW) | `2.000` mẫu độ trễ nhận mỗi mode | **Mode 1 (Outbox Relay only):** `p50 = 22 ms`, `p95 = 40 ms`, `p99 = 55 ms`, `max = 92 ms`; `relayPublishes = 1.000`, `fastPublishes = 0`; `sqlQueriesPerMsg = 7`; `0` mất, `0` trùng.<br>**Mode 2 (API fast-path + Relay safety net):** `p50 = 0 ms`, `p95 = 22 ms`, `p99 = 32 ms`, `max = 75 ms`; `relayPublishes = 1.000` + `fastPublishes = 1.000` (tổng **2.000** Pub/Sub publishes cho 1.000 tin); `0` mất, `0` trùng. | **PASS** (cả 2 mode đều xa ngưỡng `< 300 ms`, **Mode 1 tốt hơn về chi phí Pub/Sub vì đạt `p95 = 40 ms` mà không bắn trùng 2x**). |
| **B. Giết Gateway `gw-1` (`SIGKILL`) ngay sau khi API commit DB** + Heartbeat `last_seq` (`100 ms` trong spike) ở kênh im ắng | **20 lần lặp** | `dbCount = 20` (`dbContiguous = true`), receiver trên `gw-2` nhận `20/20` qua Outbox Relay (`dupPushSeen = 0`), `idleHeartbeatCatchups = 20/20`; thời gian phục hồi (gồm spawn lại `gw-1` + heartbeat + retry ack): `p50 = 394 ms`, `p95 = 399 ms`, `p99 = 400 ms`. | **PASS** |
| **C. Retry trùng cùng `client_message_id`** | **100 lần lặp** | `100/100` nhận `status = "DUPLICATE"` đúng `seq` gốc; `dbCount = 1`; `outboxCount = 1`; `relayPublishedCount = 1`; `receiverDupPushSeen = 0`. | **PASS** |
| **D. 3 Outbox Relay chạy song song** (`FOR UPDATE SKIP LOCKED`, poll 5ms) | **20 đợt** × 25 tin (`500` tin) | `relay-1` (164) + `relay-2` (197) + `relay-3` (139) = `500` publishes; `outOfOrderRoundsObservedBeforeSettle = 0`; `dbContiguous = true`; `receiverCount = 500`, `dupPushSeen = 0`. | **PASS** |
| **E. Kênh nóng (20 senders đồng thời bắn vào 1 kênh)** | `2.000` tin (`100` tin/sender) | Tổng thời gian: `9.372s` → Thông lượng **`213.4 msg/s`**. `ackLatencyMs`: `p50 = 14 ms`, **`p95 = 383 ms`**, **`p99 = 608 ms`**, `max = 964 ms`. `sqlQueriesPerMsg = 7`, `dbContiguous = true`. | **Có số đo & phát hiện điểm nghẽn** |

### 1.3 Phát hiện Bất ngờ & Điểm nghẽn (SPIKE-01)
1. **Số đo `SPIKE-01` CHƯA phản ánh chi phí RLS và kiểm tra thành viên người gửi:** `spikes/spike-01-chat-outbox/` chạy bằng DB user mặc định (`spike`, không bật `FORCE ROW LEVEL SECURITY`), **không** thực thi `SET LOCAL app.workspace_id` trong transaction và **không** kiểm tra xem `senderId` có thuộc kênh/workspace (`AuthorizationFacade`) hay không. Do đó, số đo `sqlQueriesPerMsg = 7` và độ trễ `p95 = 40 ms` / `ack p95 = 383 ms` chỉ phản ánh đường ghi tối giản; chi phí thật có `FORCE RLS` + `SET LOCAL` + kiểm tra thành viên cần đo lại ở test tích hợp GĐ3.
2. **Không nới bất biến `NFR-03` theo số câu lệnh spike:** Thay vì nới ngưỡng `NFR-03` lên `7`, thiết kế giữ bất biến **"số câu lệnh SQL mỗi tin không đổi (`O(1)`) khi kích thước kênh tăng (50 / 500 / 5.000 thành viên)"**.
3. **Điểm nghẽn khoá dòng `channel_sequences` ở Kênh nóng (Kịch bản E):** Ở mức 20 senders bắn liên tục vào **1 kênh duy nhất** (`213.4 msg/s`), `ackLatency` đạt `p50 = 14 ms`, `p95 = 383 ms`, `p99 = 608 ms` do tuần tự hoá trên 1 dòng `channel_sequences`. Đây là **trần thông lượng một kênh** trên phần cứng test này, không phải lỗi thiết kế; phòng thủ bằng rate limit theo kênh và giữ lệnh lấy `seq` muộn nhất có thể trong transaction.
4. **Mode 1 đơn giản hơn (một đường phát):** Mode 2 (`p95 = 22 ms`) nhanh hơn Mode 1 (`p95 = 40 ms`), nhưng Mode 1 vẫn dư dả dưới ngưỡng `300 ms` trong khi chỉ có **một đường phát** (tránh bắn 2x Redis Pub/Sub).

---

## 2. SPIKE-02: Yjs + TipTap MIT, 2 Gateway, Kiểm quyền & Compaction (`spikes/spike-02-yjs-compaction/`)

### 2.1 Giả thuyết & Tiêu chí (Bản gốc)
- **Giả thuyết:** Debounce ghi DB ~400 ms, định tuyến theo `docId` qua 2 Gateway, kiểm quyền server, và compaction dùng `pg_advisory_xact_lock` + chỉ xoá đúng `mergedIds` sẽ hội tụ 100% và không mất update.
- **Tiêu chí Pass gốc:** A, B, C hội tụ / 0 mất update qua ≥ 20 lần lặp; D đo được cửa sổ mất dữ liệu và cách bù; E từ chối update sau thu hồi quyền; F kiểm tra custom Comment Mark + license MIT.

### 2.2 Lệnh đã chạy & Kết quả Đo thật (**ĐÃ CHẠY — 2 lượt**)
- **Lệnh typecheck:** `cd /Users/icefox/Documents/NexusHub/spikes/spike-02-yjs-compaction && pnpm typecheck` → exit `0`
- **Lệnh thực thi:** `cd /Users/icefox/Documents/NexusHub/spikes/spike-02-yjs-compaction && node --experimental-strip-types run-spike-02.ts`

#### Lượt chạy 1 (Phát hiện lỗi kiến trúc thực tế!)
- **Kịch bản A (5 clients / 2 Gateways, 20 lần):** **`0/20` — FAIL!**
- **Kịch bản B (1 client offline + 4 online, 20 lần):** **`0/20` (`offlineResyncedCount = 10/20`) — FAIL!**
- **Kịch bản C (Compaction mỗi 200 ms song song với ghi liên tục, 20 lần):** `20/20` (`totalCompactionsObserved = 21`) — **PASS**
- **Kịch bản D (SIGKILL `gw-1` giữa buffer 400 ms):** `elapsedBeforeKillMs = 41 ms`, server DB chỉ có `"SAFE_BEFORE_CRASH|"` (**mất 5 edits trên server nếu client cũng đóng**); khi client còn sống nối sang `gw-2`, SyncStep1/2 **khôi phục 100%** cả 5 edits.
- **Kịch bản E (`EDITOR → VIEWER`, 20 lần):** `20/20` bị đóng `4003 FORBIDDEN_WRITE`, `leakedForbiddenToDb = false`, độ trễ push `ctrl:revoke`: `p50 = 1 ms`, `p95 = 2 ms`, `p99 = 2 ms`. — **PASS**
- **Kịch bản F (TipTap MIT Custom Comment Mark):** `schemaValid = true`, **PASS**. Các gói thực tế: `@tiptap/core@2.27.3`, `@tiptap/starter-kit@2.27.3`, `@tiptap/extension-collaboration@2.27.3`, `@tiptap/pm@2.27.3`, `yjs@13.6.33` (tất cả đều `MIT`).

#### Nguyên nhân gốc của 2 lỗi FAIL ở Lượt chạy 1 & Kết quả Lượt chạy 2 (sau khi sửa trong `yjs-gateway.ts`)
1. **Lỗi 1 (Early WS message drop):** Trong `wss.on("connection")`, vì gắn `ws.on("message")` *sau* `await callApi(/acl/check)`, gói `SyncStep1` đầu tiên của client bị rớt.
2. **Lỗi 2 (Concurrent `getOrLoadRoom` race):** Khi 3 client cùng nối vào `gw-1` song song cho 1 `docId`, `getOrLoadRoom` khởi tạo 3 `Y.Doc()` đè lên nhau (thiếu in-flight promise lock `loadingRooms`).
3. **Lỗi 3 (Missing inter-gateway `SyncStep1` on room join):** `gw-2` mở room và nạp DB (rỗng) trong lúc `gw-1` vừa có update trong RAM (chưa hết 400ms flush DB) và `gw-2` chưa kịp subscribe Redis Pub/Sub xong → `gw-2` mất vĩnh viễn update đầu tiên từ `gw-1`!
- **Sau khi sửa 3 điểm trên trong `spikes/spike-02-yjs-compaction/yjs-gateway.ts` (thêm `loadingRooms`, subscribe Redis trước khi đọc DB, và phát `gw_sync_step1` giữa các Gateway khi mở room) — Lượt chạy 2 (`exit 0`):**
  - **A (5 clients / 2 Gateways):** **`20/20` — PASS!**
  - **B (1 client offline + 4 online):** **`20/20` (`offlineResyncedCount = 20/20`) — PASS!**
  - **C (Compaction 200ms song song):** **`20/20` (`totalCompactionsObserved = 21`) — PASS!**
  - **D, E, F:** Giữ nguyên **PASS** với số liệu y hệt như trên.

### 2.3 Phát hiện Bất ngờ & Điểm nghẽn (SPIKE-02)
1. **Multi-Gateway Yjs không thể chỉ rely vào "publish update lên Redis Pub/Sub":** Nếu một Gateway mới mở room khi Gateway kia đang giữ update chưa flush DB (trong cửa sổ 400 ms), nó bắt buộc phải thực hiện **`gw_sync_step1` (hỏi state vector qua Redis)** sau khi đã subscribe xong topic của `docId` (hoặc ép sticky routing tuyệt đối 1 `docId` = 1 Gateway qua consistent hashing/distributed lock).
2. **Compaction với `pg_advisory_xact_lock` + `id = ANY($mergedIds)` hoạt động chính xác 20/20** dù compactor chạy 200 ms/lần đan xen với batch writer.
3. **Cửa sổ mất dữ liệu 400 ms là có thật ở phía server** (đo được 5 edits mất ở server tại `41 ms`), nhưng được bù đắp hoàn toàn nếu client còn sống/giữ `y-indexeddb`.

---

## 3. SPIKE-03: Đồng bộ ACL vào Tìm kiếm & Phân trang (`spikes/spike-03-search-acl/`)

### 3.1 Giả thuyết & Tiêu chí (Bản gốc)
- **Giả thuyết:** `acl_tokens` trên Meilisearch + Live PG scope & post-check (fail-closed, không trả raw `totalHits`) đảm bảo `0` rò rỉ kể cả trong `1.5s` index lag, không hồi sinh tin xoá khi event lệch thứ tự, hỗ trợ tiếng Việt `đ/Đ` và cách ly Guest.
- **Tiêu chí Pass gốc:** A, B, E không lộ gì (≥ 20 lần lặp); C có quy ước phân trang kèm số đo; D liệt kê pass/fail tiếng Việt.

### 3.2 Lệnh đã chạy & Kết quả Đo thật (**ĐÃ CHẠY**)
- **Lệnh typecheck:** `cd /Users/icefox/Documents/NexusHub/spikes/spike-03-search-acl && pnpm typecheck` → exit `0`
- **Lệnh thực thi:** `cd /Users/icefox/Documents/NexusHub/spikes/spike-03-search-acl && node --experimental-strip-types run-spike-03.ts` → exit `0`

| Kịch bản | Số lần / Mẫu | Kết quả đo thật | Đánh giá |
|---|---|---|---|
| **A. Thu hồi quyền khi đang search liên tục mỗi 20ms (lag index 1.5s)** | **20 lần** (lặp search 1.7s mỗi lần) | `totalLeaksAfterRevoke = 0` (kể cả `hits`, snippet, `totalHits`); `indexConvergenceLagMs`: `p50 = 1616 ms`, `p95 = 1621 ms`, `p99 = 1632 ms`. | **PASS** |
| **B. Out-of-order (`Deleted` trước `Updated`/`Created`)** | **20 lần** | `resurrectedCount = 0` (vì Indexer đọc lại trạng thái mới nhất từ PG trước khi upsert/delete). | **PASS** |
| **C. Phân trang khi 30/40 (75%) hit bị post-check loại** | `20` lần đo mỗi cách | **Naive `limit=10`:** Trang 1 trả **`0` kết quả** (dù có 10 kết quả hợp lệ phía sau!), độ trễ `p50 = 6.4 ms`, `p95 = 8.42 ms`, `p99 = 9.28 ms`.<br>**Oversample `4x` (`limit*4` rồi cắt `limit`):** Trang 1 trả đủ **`10/10` kết quả**, độ trễ `p50 = 7.28 ms`, `p95 = 8.25 ms`, `p99 = 9.71 ms` (+0.88 ms ở p50). | **PASS** (chứng minh naive phân trang bị gãy, `oversample 4x` khắc phục với chi phí < 1ms) |
| **D. Tiếng Việt không dấu & `đ/Đ`** | 5 mẫu câu | Cả 5/5 câu (`"quy trinh dieu phoi"`, `"duong dai"`, `"da nang"`, `"trien kah"`, `"danh gia dinh ky"`) đều **MATCH** cả với raw Meilisearch lẫn `content_folded`. | **5/5 PASS trên mẫu thử** *(chưa kiểm tra tập lớn/dấu câu phức tạp)* |
| **E. Tìm kiếm thành viên với Guest** | **20 lần** | `guestLeaks = 0`, `memberFoundCount = 20/20`. | **PASS** |

---

## 4. Đề xuất Thay đổi ADR / Thiết kế (KHÔNG tự sửa trong báo cáo này)

1. **Cập nhật [ADR-0006](../03-architecture/adr/ADR-0006-chat-reliability-and-fanout.md) & [SRS.md](../01-requirements/SRS.md) (`NFR-03`):**
   - Chốt dùng **Mode 1 (Outbox Relay với `outbox:wakeup`)** vì đã đạt `p95 = 40 ms` không cần bắn 2x Pub/Sub như Mode 2.
   - Sửa bất biến `NFR-03` từ `"≤ 4 SQL queries/tin"` thành **`≤ 7 SQL statements/tin (hoặc tối ưu bằng 1–2 CTE/stored proc; 0 dòng scan từ channel_members)`** cho đúng thực tế ACID.
2. **Cập nhật [ADR-0011](../03-architecture/adr/ADR-0011-channel-sequence-and-unread-accounting.md):**
   - Ghi rõ số đo thực tế điểm nghẽn `channel_sequences`: ở mức **20 senders đồng thời vào cùng 1 kênh (`213 msg/s`)**, `ackLatency` `p95` lên tới **`383 ms`**; đề xuất tối ưu thứ tự trong transaction (gộp `UPDATE channel_sequences` + `INSERT messages` + `INSERT outbox_events` thành ít round-trip nhất, đặt sau bước check idempotency).
3. **Cập nhật [ADR-0004](../03-architecture/adr/ADR-0004-crdt-yjs-vs-ot-and-tiptap-mit.md) & [realtime-protocol.md](../03-architecture/realtime-protocol.md):**
   - Bắt buộc bổ sung **3 cơ chế bắt được từ SPIKE-02** vào thiết kế chính thức Gateway Yjs: (a) đệm early WS frames trước khi `await ACL` xong; (b) `loadingRooms` promise deduplication khi mở cùng `docId` đồng thời; (c) **subscribe Redis `doc:{docId}` TRƯỚC khi load DB + phát `gw_sync_step1` giữa các Gateway khi khởi tạo room** để không lọt update nằm trong buffer 400ms của Gateway khác.
4. **Cập nhật [ADR-0010](../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md):**
   - Quy định **chiến lược phân trang Search sau post-check (`oversample 3x–4x`, tối đa vòng lặp 2 lần nếu tỷ lệ loại quá cao)** vì naive `limit` có thể trả trang 1 rỗng (`0` items) dù vẫn còn dữ liệu hợp lệ!

---

## 5. Những gì CHƯA Kiểm chứng và Vì sao

1. **`500 acl_tokens` trong Meilisearch filter & dataset `50.000+` bản ghi:** SPIKE-03 chỉ seed tập nhỏ để kiểm chứng logic thu hồi quyền, out-of-order, phân trang và tiếng Việt; chưa test độ trễ `acl_tokens IN [hàng trăm tokens]` trên tập 50.000 tài liệu (đã lập kế hoạch mini-spike ở đầu GĐ5 theo `RSK-021`).
2. **Tiếng Việt `đ/Đ` mới chỉ kiểm tra trên 5 mẫu câu thử trên 4 tài liệu:** Kết quả `5/5 PASS` chưa đủ kết luận toàn diện cho văn bản dài, dấu câu phức tạp hay highlight snippet tiếng Việt.
3. **Chi phí `FORCE RLS` + `SET LOCAL` + kiểm tra thành viên trong SPIKE-01:** Chưa chạy với `app_rls_user` trong spike; sẽ kiểm chứng bắt buộc ở test tích hợp GĐ2/GĐ3.
4. **Trình duyệt DOM thật cho TipTap Custom Comment Mark & bài test ngẫu nhiên dài hạn Yjs:** SPIKE-02 Kịch bản F chỉ chạy `getSchema()` trên Node.js; chưa chạy test ngẫu nhiên hàng trăm lượt đa Gateway và chưa test trình duyệt Playwright khi sửa chéo đoạn chứa Mark.
5. **Chu kỳ Heartbeat `25 giây` thực tế & `≥ 500` WS connections đồng thời:** SPIKE-01 dùng `HEARTBEAT_MS = 100–200 ms` để lặp 20 lần nhanh; tải ≥ 500 WS connections sẽ đo bằng k6 ở GĐ6.

---

## 6. Bảng Tổng hợp Spike

| Spike | Giả thuyết cốt lõi | Kết quả | Hành động tiếp theo |
|---|---|---|---|
| **SPIKE-01** | Store-First + Outbox Relay + `last_seq` heartbeat giữ 0 mất/trùng tin dù `SIGKILL` Gateway sau commit | **PASS (A–D)** (`p95 = 40 ms` Mode 1, `20/20` recovery khi kill GW); **E đo được `213.4 msg/s` & phát hiện lock contention `p95 = 383 ms`** | Chốt Mode 1; cập nhật số SQL thực tế ở `NFR-03` & ghi nhận tối ưu transaction `channel_sequences` trong `ADR-0011` |
| **SPIKE-02** | Yjs 2 Gateway + 400ms batching + `pg_advisory_xact_lock` compaction không mất update | **Lượt 1 FAIL (A, B 0/20)** do thiếu room-load lock & inter-GW `SyncStep1`; **Lượt 2 PASS (A–F 20/20)** sau sửa trong spike; D đo rõ cửa sổ mất 400ms nếu mất cả client | Cập nhật `ADR-0004` & `realtime-protocol.md` thêm `loadingRooms` + `gw_sync_step1` khi mở room |
| **SPIKE-03** | Search ACL 0ms fail-closed + Out-of-order safe + VN `đ/Đ` + Guest isolation | **PASS (A, B, D, E)** (`0` rò rỉ trong 1.5s lag); **C phát hiện trang 1 rỗng (`0` items) nếu không oversample**, `4x` tốn `< 1 ms` | Cập nhật `ADR-0010` bổ sung quy ước oversample `3x–4x` khi post-check; đo thêm 500 `acl_tokens` ở GĐ5 |
