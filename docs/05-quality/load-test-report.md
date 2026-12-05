# Báo cáo Đo Tải Thật Đa Mốc WebSocket & Kênh Lớn 5.000 Thành viên — NexusHub (GĐ3c + Vá GĐ3c Bước 0)

**Người thực hiện:** `[VAI: Performance / QA Engineer & Backend Engineer]`  
**Ngày cập nhật:** 2026-11-30  
**Trạng thái:** **ĐÃ CHẠY THẬT CỤC BỘ** trên hệ thống tách tiến trình (`1 API + 1 Worker + 1 Gateway + 4 Client Shards`) + PostgreSQL `16` Docker + Redis `7` Docker.  
**Kịch bản đo:** [scripts/run-load-test-gd3c.ts](../../scripts/run-load-test-gd3c.ts)

> [!NOTE]
> **Giới hạn thống kê bắt buộc:** Mỗi mốc kết nối WebSocket chỉ chạy **`3` vòng × `60` tin nhắn** (`180` tin nguồn/mốc). Vì cỡ mẫu ngắn hạn nhỏ, toàn bộ số đo `p50/p95/p99` dưới đây **chỉ là chỉ báo xu hướng (trend indicator)** để phát hiện sớm nút thắt cổ chai, **không** dùng để kết luận thống kê dài hạn cho `p99` ở môi trường production.

---

## 0. Kết quả Hiện hành (Current Active Baseline)

Bảng dưới đây tổng hợp **chỉ một dòng cho mỗi chỉ số đang có hiệu lực**; mọi bảng thử nghiệm cũ hơn (`§2`, `§8.2`, `§8.5`) đều đã được đánh dấu **"đã được thay thế"** ở bên dưới.

| Chỉ số Hiện hành | Giá trị Đo Chính thức | Điều kiện Đo | Môi trường Đo | Tham chiếu |
| --- | --- | --- | --- | --- |
| **Chat WS `500` kết nối / `5.000` TV (`NFR-03`)** | **`100%` giao gói**, **`p95 = 149,53 ms`** (`p50 = 93,56`, `p99 = 174,08`), RSS `284,1 MiB`, Pull presence `7,79 ms` | `poll=75ms`, `batch=50`, `10/5s`, `3` vòng × `60` tin, `50` senders, `4` Driver Shards | **macOS Host** (`7` tiến trình native `127.0.0.1`, 16 cores uncapped) | [§3](#3-đo-lại-với-đúng-cấu-hình-mặc-định-triển-khai-poll75ms-batch50-ratelimit105s-backpressure256-kib200) |
| **Chat WS `500` kết nối / `5.000` TV (Container)** | **`100%` giao gói** (`90.000/90.000`), trung vị **`p50 = 226,54 ms`**, **`p95 = 535,25 ms`**, `p99 = 755,80 ms`, Gateway RSS **`56,64 MiB`**, Pull presence `p50=9,26 / p95=75,46 ms` | `3` vòng × `60` tin (`15ms/tin`, `20` senders), `1` Gateway `cpus: "1.00"`, `1` Driver `cpus: "2.00"` | **Linux Docker Compose** (`internal: true`, Docker Desktop `7.0.12-linuxkit`) | [§8.10](#810-đo-lại-chat-ws-500-kết-nối-kênh-5000-thành-viên-trong-mạng-docker-compose-linux-internal-true-vs-macos-host) |
| **Hydrate nội bộ `Gateway -> API` (`batch-range`)** | **`p50 = 6,42 ms`**, **`p95 = 13,06 ms`** (trước đó dùng `fetch`: `7,00 / 12,38 ms`) | `100` lần gọi tuần tự/vòng × `3` vòng xen kẽ (`InternalHttpClient node:http Keep-Alive + noDelay`) | **Linux Docker Compose** (`internal: true`, `driver -> api:3100`) | [§8.9](#89-rà-soát-mọi-lời-gọi-http-nội-bộ-giữa-container--chuẩn-hoá-internalhttpclient-nodehttp-keep-alive--nodelay-3-vòng-compose-internal-true) |
| **WS E2E + `Gateway -> API` Hydrate (miss cache)** | **`p50 = 35,53 ms`**, **`p95 = 54,56 ms`** (giảm `17,5%` so với `fetch` `37,05 / 66,10 ms`) | `60` tin/vòng × `3` vòng xen kẽ, `gateway-nodelay` vs `gateway-legacy`, xoay vòng `8` senders | **Linux Docker Compose** (`internal: true`, `gateway <-> api`) | [§8.9](#89-rà-soát-mọi-lời-gọi-http-nội-bộ-giữa-container--chuẩn-hoá-internalhttpclient-nodehttp-keep-alive--nodelay-3-vòng-compose-internal-true) |
| **Tìm kiếm Toàn cục ACL E2E HTTP (`50.000` docs)** | **`p50 = 19,44..21,24 ms`**, **`p95 = 24,58..25,35 ms`**, `p99 = 28,07..31,31 ms` | `100/300/500` scopes, `3` vòng xen kẽ, `node:http noDelay` + tắt crop Meili + `slim` `5` trường + `adaptive` | **Linux Docker Compose** (`internal: true`, `0` cổng host-mapped) | [§8.8](#88-giải-thích-vì-sao-meilisearch-p95--47-ms-ở-gđ5-so-với-1012-ms-ở-spike-03b--tối-ưu-3-vòng-trên-50000-tài-liệu) |
| **Meilisearch nội bộ `API -> Meilisearch` (`50k`)** | **`p95 = 6,74..7,83 ms`** (giảm `83,1%–85,0%` từ `44,83..46,29 ms` ở `fetch/undici`) | `100/300/500` scopes × `3` vòng, `InternalHttpClient` + Tenant Token HS256 | **Linux Docker Compose** (`internal: true`, `api -> meilisearch:7700`) | [§8.8](#88-giải-thích-vì-sao-meilisearch-p95--47-ms-ở-gđ5-so-với-1012-ms-ở-spike-03b--tối-ưu-3-vòng-trên-50000-tài-liệu) |
| **Search Indexer (`1` Worker vs `2` Sharded Workers)** | `1` Worker: TB **`168,9`** / max **`183,2 ev/s`** (đỉnh **`482`**), `20×100` đạt **`170,2 ev/s`** (đỉnh `507`); `2` Workers: TB **`149,1 ev/s`**, giảm đỉnh **`110` (`4,4×`)** | `10` kênh PUBLIC × `20×100` × `3` vòng, `batchSize = 100`, `0` DLQ | **Linux Docker Compose** (`internal: true`, `worker -> meilisearch`) | [§8.6](#86-tác-động-ghi-tin-nhắn-sendmessage-dưới-tải-thường--kênh-nóng-20--100-hàng-đợi-outbox-thông-lượng-indexer--giám-sát) · [§8.7](#87-rủi-ro-bão-hoà-hàng-đợi-indexer--thử-nghiệm-mở-rộng-1-vs-2-sharded-workers-giữ-thứ-tự-theo-đối-tượng) |
| **Mở Tài liệu Yjs CRDT `50.000` updates (Compacted)** | **`47,68 ms`** (`1k`: `12,69 ms`, `10k`: `24,52 ms`), DB batch write **`1.283,1 batches/s`** | `5` vòng/cỡ, `mergeUpdatesInChunks(..., 250)` + `FORCE RLS` | **macOS Host** + PG `16` / Redis `7` Docker | [§6](#6-kết-quả-đo-hiệu-năng-soạn-thảo-cộng-tác-gđ4a-tiptap-mit--yjs--compaction) |
| **Cây Wiki `10.000` trang (`Lazy Root` vs Full)** | **`77,57 ms`** (**`14.214` B** payload, `518×` nhỏ hơn full `187,27 ms` / `7.362.383` B); Worker stale `10k`: **`93,02 ms`** | `parentId=root&limit=50`, `5` vòng (tree) / `3` vòng (worker), `withTenantTx` (`FORCE RLS`) | **macOS Host** + PG `16` / Redis `7` Docker | [§7-kết-quả-đo-hiệu-năng-gđ4b-wiki-1k--10k-cây-trang-backlinks-acl--stale-worker](#7-kết-quả-đo-hiệu-năng-gđ4b-wiki-1k--10k-cây-trang-backlinks-acl--stale-worker) |

---

## 1. Cấu hình Máy & Kiến trúc Tách Tiến trình Đo Thật

- **Hệ điều hành:** macOS `Darwin 24.6.0` (`x64`)
- **CPU:** `Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz` (`16` logical CPUs)
- **RAM:** `16 GiB`
- **Runtime:** Node.js `v24.16.0`
- **Giới hạn OS File Descriptor (`ulimit -n`):** `1.048.575`
- **Database & Broker:** PostgreSQL `16` (`nexushub_pg` trên `127.0.0.1:5436`, `app_rls_user` + `FORCE RLS` + `SET LOCAL`), Redis `7` (`nexushub_redis` trên `127.0.0.1:6382`)
- **Tách bạch Tiến trình để Quy kết Đúng Cổ chai CPU:**
  1. `API` (`LOAD_ROLE=api`), `Outbox Relay Worker` (`LOAD_ROLE=worker`), và `WS Gateway` (`LOAD_ROLE=gateway`) chạy ở **3 tiến trình OS riêng biệt**, tự đo `cpuPercent`, `eventLoopP95Ms`/`MaxMs` (`monitorEventLoopDelay`), và `rssMiB`.
  2. **Công cụ sinh tải được chia làm `4` tiến trình con (`driver shards`)**: mỗi shard giữ tối đa `250` socket tại mốc `1.000` WS để chắc chắn công cụ sinh tải không tự nghẽn Event Loop.
  3. Độ trễ WS đầu-cuối (`send -> receive`) dùng đồng hồ đơn điệu dùng chung toàn kernel OS (`process.hrtime.bigint()`) giữa tiến trình gửi và `4` shard nhận.
- **Kênh mục tiêu:** `memberCount = 5.000` trong DB (`> LARGE_CHANNEL_THRESHOLD = 300`, `presenceMode = "pull"`).

---

## 2. Kết quả Đo Đa Mốc Tách Tiến trình & Chia `4` Shards Sinh Tải (`poll=40ms`, `MAX=100000`)

> **Trạng thái mục này:** *(Số liệu cấu hình cũ `poll=40ms` đã được thay thế bởi [§3](#3-đo-lại-với-đúng-cấu-hình-mặc-định-triển-khai-poll75ms-batch50-ratelimit105s-backpressure256-kib200) cấu hình mặc định triển khai và [§8.10](#810-đo-lại-chat-ws-500-kết-nối-kênh-5000-thành-viên-trong-mạng-docker-compose-linux-internal-true-vs-macos-host) trong Docker Compose Linux.)*

| Mốc WS | WS đạt được (`achieved`) | Giao đủ (%) | WS E2E `p50` (ms) | WS E2E `p95` (ms) | WS E2E `p99` *(chỉ báo)* (ms) | Pull Presence `p95` (ms) | **Gateway CPU / EL `p95` / RSS** | API CPU (%) | Worker CPU (%) | **Driver Max Shard CPU / EL `p95`** |
|---|---|---|---|---|---|---|---|---|---|---|
| **100 WS** | `100` `[100..100]` | **`100%`** | `69,21` `[62,03..71,15]` | **`115,90`** `[94,02..139,29]` | `121,93` | `8,57` | `36,4%` / `17,32ms` / `253,1 MiB` | `36,9%` | `6,9%` | `12,7%` / `11,08ms` |
| **300 WS** | `300` `[300..300]` | **`100%`** | `76,51` `[70,29..79,43]` | **`112,47`** `[101,57..116,51]` | `121,69` | `10,92` | `57,7%` / `36,44ms` / `275,6 MiB` | `55,4%` | `4,6%` | `28,0%` / `11,08ms` |
| **500 WS** *(Mốc `NFR-03`)* | **`500`** `[500..500]` | **`100%`** | `122,26` `[94,93..129,07]` | **`191,48`** `[148,14..197,17]` | `205,31` | `10,15` | `71,6%` / `48,96ms` / `274,7 MiB` | `55,4%` | `4,2%` | `31,8%` / `11,06ms` |
| **800 WS** | `800` `[800..800]` | **`100%`** | `218,32` `[206,14..220,42]` | **`321,57`** `[309,64..337,87]` | `347,85` | `8,96` | `77,3%` / `12,28ms` / `297,3 MiB` | `58,3%` | `3,5%` | `31,3%` / `11,02ms` |
| **1.000 WS** | `1000` `[998..1000]` | `100%` `[80,16..100%]` | `363,58` `[320,84..394,43]` | **`553,15`** `[435,75..587,49]` | `591,54` | `6,87` | **`85,6%`** `[6,8..87,4]` *(EL max `237–354ms`)* / `250,9 MiB` | `53,7%` | `2,8%` | `24,9%` / `11,13ms` |

---

## 3. Đo lại Với Đúng Cấu hình Mặc định Triển khai (`poll=75ms`, `batch=50`, `rateLimit=10/5s`, `backpressure=256 KiB/200`)

Cấu hình chi tiết chuẩn triển khai được ghi tại [deployment-guide.md §5](../04-operations/deployment-guide.md#5-giá-trị-cấu-hình-mặc-định-khi-triển-khai-production-defaults). Kết quả chạy lại toàn bộ 5 mốc (`3` vòng × `60` tin, `50` user gửi xen kẽ dưới trần `10 tin/5s` không chạm `429`):

| Mốc WS | WS đạt được | Giao đủ (%) | WS E2E `p50` (ms) | WS E2E `p95` (ms) | WS E2E `p99` *(chỉ báo)* (ms) | Pull Presence `p95` (ms) | **Gateway CPU / EL `p95` / RSS** | Driver Max Shard CPU / EL `p95` |
|---|---|---|---|---|---|---|---|---|
| **100 WS** | `100` `[100..100]` | **`100%`** | `75,62` `[75,15..89,15]` | **`109,11`** `[103,79..152,19]` | `124,54` | `9,46` | `41,1%` / `16,61ms` / `190,6 MiB` | `13,8%` / `11,28ms` |
| **300 WS** | `300` `[300..300]` | **`100%`** | `79,80` `[70,92..93,85]` | **`134,73`** `[109,63..153,83]` | `147,38` | `9,76` | `59,8%` / `26,90ms` / `240,7 MiB` | `26,6%` / `11,36ms` |
| **500 WS** *(Mốc `NFR-03`)* | **`500`** `[500..500]` | **`100%`** | `93,56` `[91,76..105,17]` | **`149,53`** `[143,63..163,72]` | `174,08` | `7,79` | `70,1%` / `39,45ms` / `284,1 MiB` | `32,9%` / `11,15ms` |
| **800 WS** | `800` `[800..800]` | **`100%`** | `215,28` `[210,55..241,74]` | **`313,17`** `[300,41..319,44]` | `360,42` | `7,43` | `75,8%` / `31,51ms` / `331,4 MiB` | `27,5%` / `11,17ms` |
| **1.000 WS** | **`1000`** `[1000..1000]` | **`100%`** | `329,97` `[289,56..346,57]` | **`468,25`** `[422,28..496,88]` | `493,45` | `7,38` | `78,8%` / `11,62ms` / `344,9 MiB` | `29,5%` / `11,05ms` |

*(Nhận xét: vì Worker có đánh thức tức thì `outbox:wakeup`, tăng `pollIntervalMs` từ `40 ms` lên mặc định `75 ms` giảm bớt tranh chấp DB idle và đạt `1.000/1.000` WS thành công cả 3/3 vòng, trong khi điểm gãy `p95 > 300 ms` vẫn nhất quán nằm giữa `500` WS (`149,53 ms`) và `800` WS (`313,17 ms`).)*

---

## 4. Kết luận Đã Sửa Sau Khi Tách CPU Gateway vs Driver Shards

1. **Công cụ sinh tải KHÔNG phải cổ chai:** Khi chia ra `4` tiến trình Driver Shard (tối đa `250` WS/shard), CPU tối đa của từng shard chỉ ở mức **`24,9%–31,8%`** và Event Loop `p95` cực kỳ ổn định **`11,02–11,13 ms`**.
2. **Tiến trình bão hoà CPU & tăng độ trễ chính là `Gateway` đơn lẻ:**
   - CPU của **Gateway** tăng tuyến tính theo số kết nối đang mở và tần suất tuần tự `JSON.stringify` + `ws.send()`: `36,4%` (`100`) → `57,7%` (`300`) → `71,6%` (`500`) → `77,3%` (`800`) → **`85,6%–87,4%`** ở `1.000` WS (với Event Loop Max giật lên **`236,85 – 354,42 ms`** khi 1.000 socket bắt tay & nhận burst đồng thời; vòng 1 ở `1.000` WS thậm chí bị timeout bắt tay 2/1.000 socket `connectSubscribeMs = 15,8s` dẫn tới chỉ nhận `80,16%`).
   - **Worker** chỉ tiêu tốn **`2,8%–6,9%`** CPU; **API** tiêu tốn **`36,9%–58,3%`** CPU; **RAM** của Gateway tối đa **`297,3 MiB`** (`ulimit -n = 1.048.575`).
3. **Sửa kết luận về "điểm gãy" so với lần đo GĐ3c gộp tiến trình trước đó:**
   - Phép đo gộp 1 Server process cũ trước đây từng thấy `p95 = 243,78 ms` ở `800` WS và vượt `300 ms` tại `1.000` WS (`328,08 ms`).
   - Sau khi tách đúng 7 tiến trình OS thực tế trên cùng máy (`API` + `Worker` + `Gateway` + `4` Driver Shards + PG + Redis), **mốc `500/500` WS (`NFR-03`) vẫn đạt tốt (`p95 = 191,48 ms < 300 ms`, giao đủ `100%`)**, nhưng **ngưỡng vượt `300 ms` của 1 Gateway đơn lẻ xảy ra sớm hơn — nằm giữa `500` và `800` WS (`321,57 ms` tại `800` WS)** do áp lực CPU fan-out trên 1 Gateway và cạnh tranh lịch trình OS khi chạy đủ dịch vụ tách biệt trên 1 laptop.

---

## 5. Phạm vi CHƯA ĐO & Giả thuyết / Cách Kiểm chứng Ở GĐ6

| Hạng mục chưa đo | Trạng thái | Giả thuyết kỹ thuật | Cách kiểm chứng ở GĐ6 |
|---|---|---|---|
| **Scale ngang ≥ 2 Gateway + Nginx/HAProxy (`ha` profile) & > 1.000 WS** | **CHƯA CHẠY** | Chạy 2–4 pod Gateway riêng biệt + dùng chung chuỗi frame JSON khi broadcast cùng kênh sẽ giữ mỗi pod dưới ~400 WS, đẩy ngưỡng `p95 < 300 ms` lên vượt 1.000 WS. | Chạy cụm `docker-compose` `ha` + k6 từ máy tải ngoài laptop tại GĐ6. |
| **Độ tin cậy `p99` dài hạn (≥ 10–15 phút tải ổn định)** | **CHƯA CHẠY** | Bài đo 3 vòng × 60 tin hiện tại chỉ đủ phản ánh xu hướng. | Chạy soak test k6 dài hạn ở GĐ6 trước khi công bố SLA `p99`. |

---

## 6. Kết quả Đo Hiệu năng Soạn thảo Cộng tác GĐ4a (`TipTap MIT + Yjs + Compaction`)

**Kịch bản đo:** [scripts/run-benchmark-gd4a.ts](../../scripts/run-benchmark-gd4a.ts) — chạy trên cùng cấu hình phần cứng (`Intel Core i9-9880H`, `16 GiB RAM`, Node `v24.16.0`, PostgreSQL `16` + Redis `7` Docker, `5` vòng lặp đo mở tài liệu mỗi mốc, `3` vòng × `100` cập nhật cho sync latency & DB batch write).

### 6.1. Độ trễ Mở Tài liệu Theo Số Lượng `doc_yjs_updates` (Chưa Nén vs Đã Nén)

| Số updates chưa nén | Kích thước State | Chưa nén — Phẳng (`Y.mergeUpdates` cũ) | Chưa nén — Chia lô (`mergeUpdatesInChunks`, 250) | Thời gian Worker Compaction | **Sau Compaction (`1` snapshot)** | Mức cải thiện |
|---|---|---|---|---|---|---|
| **1.000** | `8.883–9.884 B` | `39,60 ms` `[32,29..53,42]` | `23,69 ms` `[21,05..37,52]` | `40,68 ms` | **`12,69 ms`** `[11,08..13,55]` | **3,1×** *(so với phẳng)* / **1,9×** *(so với chia lô)* |
| **10.000** | `99.884 B` | **`2.365,45 ms`** `[1.708,79..2.509,21]` | `99,18 ms` `[94,84..108,49]` | `124,03 ms` | **`24,52 ms`** `[18,02..76,19]` | **96–141×** *(so với phẳng)* / **4,0×** *(so với chia lô)* |
| **50.000** | `533.502 B` | Quá ngưỡng `> 5` phút *(nghẽn $O(K^2)$)* | `386,25 ms` `[374,30..408,49]` | `556,13 ms` | **`47,68 ms`** `[43,97..53,02]` | **8,1×** *(so với chia lô)* |

> [!NOTE]
> - **Phát hiện hiệu năng thật khi chạy mốc `10.000`–`50.000` TRƯỚC khi nén:** gọi `Y.mergeUpdates(parts)` phẳng trên hàng vạn `Uint8Array` nhỏ trong `yjs@13.6.24` có chi phí $O(K^2)$ (`2.365,45 ms` tại `10.000`, vượt ngưỡng `> 5 phút` tại `50.000`). Bổ sung `mergeUpdatesInChunks(..., 250)` ([doc-sanitize.ts](../../packages/shared/src/doc-sanitize.ts)) dùng chung cho cả API read lẫn Worker compaction đã giảm thời gian đọc TRƯỚC khi nén tại `10.000` xuống `99,18 ms` và tại `50.000` xuống `386,25 ms`; sau khi Worker compaction gộp vào `doc_snapshots`, thời gian mở giảm ổn định xuống `12,69 / 24,52 / 47,68 ms`.
> - **Điều kiện kích hoạt & Giám sát tụt hậu (Lag):** Worker quét mỗi `30 s` và nén mọi tài liệu chạm ngưỡng **`>= 20` updates HOẶC `>= 256 KiB`** (`list_compaction_candidate_docs_v2`). Khi ghi dồn dập làm backlog vượt ngưỡng (`>= 1.000` updates/tài liệu, `>= 4 MiB`, hoặc tuổi update chưa nén `>= 300 s`), `inspectDocCompactionLag` ghi log mức `warn` và cập nhật các Prometheus metrics `nexushub_doc_compaction_pending_updates`, `nexushub_doc_compaction_max_doc_updates`, `nexushub_doc_compaction_oldest_age_seconds`, `nexushub_doc_compaction_lag_warnings_total` trên endpoint `/metrics` của Worker.

### 6.2. Độ trễ Đồng bộ, Bộ nhớ Phòng & Thông lượng Ghi DB *(Tách Bạch Ý nghĩa Đo)*

> [!IMPORTANT]
> **Nguyên tắc đọc số liệu GĐ4a (không đánh đồng micro-benchmark loopback với độ trễ mạng thật):**
> - Số **`p50 = 0,80 ms / p95 = 1,39 ms`** chỉ đo tầng relay Yjs nhị phân giữa **2 Node client trên cùng máy qua `127.0.0.1` loopback**, không đi qua DNS, TLS, WAN/Internet RTT, không chạy TipTap/ProseMirror DOM hay IndexedDB trình duyệt, và nâng `yjsRateLimitMax = 10.000`. Số này **chỉ phản ánh chi phí xử lý nội-Gateway trên RAM** và **tuyệt đối không dùng làm cam kết độ trễ thực tế tới người dùng cuối**.
> - Độ trễ **mạng thật đa vùng (WAN/Browser E2E multi-host)**: **CHƯA ĐO** cục bộ (cần cộng thêm WAN RTT 2 chiều + chi phí TipTap DOM render trên trình duyệt thật).

| Phân loại Đo | Chỉ số Đo | Điều kiện Đo | Kết quả Đo Thực tế (`Median [Range]`) | Ý nghĩa & Giới hạn |
|---|---|---|---|---|
| **Loopback Micro-benchmark (`127.0.0.1`, Node raw client)** | **Sync relay 2 client trong RAM Gateway** | `3` vòng × `100` update nối tiếp qua `1` Gateway loopback (`yjsRateLimitMax = 10.000`, không DOM, không WAN) | `p50 = 0,80 ms` `[0,76..0,92]`, `p95 = 1,39 ms` `[1,37..1,78]`, `p99 = 1,85 ms` `[1,77..2,07]` | Chỉ đo overhead xử lý frame Yjs trong Node Gateway; **không** đại diện độ trễ mạng thật. |
| **Nội tiến trình (`Y.Doc` / Gateway V8 Heap)** | **Bộ nhớ Gateway mỗi phòng mở (`RAM/room`)** | Mở đồng thời `50` phòng `Y.Doc` rỗng/nhỏ trên 1 Gateway | `heapDelta = 48,75 MiB` (**`998,44 KiB` heap/phòng**), `rssDelta = 0,77 MiB` | **Ước tính RAM cho `N` phòng mở:** `N × (~1 MiB + trung bình Y.Doc/room)`. Với ngưỡng trần `MAX_DOC_ROOMS_PER_GATEWAY = 1.000` phòng nhỏ: ~`0,95 GiB` V8 heap (hoặc tối đa ~`5–6 GiB` nếu cả 1.000 phòng đều chạm trần `5 MiB` `YJS_MAX_DOC_BYTES`). Thực tế `YJS_ROOM_IDLE_TTL_MS = 300.000 ms` (`5 phút`) tự flush & thu hồi phòng vắng người. |
| **Qua Gateway + HTTP Nội bộ + PostgreSQL thật** | **Thông lượng ghi lô DB (`POST /internal/.../yjs-updates`)** | `3` vòng × `200` HTTP batch calls với `app_rls_user` + `FORCE RLS` | **`1.283,1` batches/s** (`[1.181, 1.478, 1.283,1]`) | Đo xuyên HTTP/API/PostgreSQL thật (mỗi batch gom vài trăm ms gõ: `1–50` updates/batch). |
| **Mạng thật / Multi-host Browser Sync** | **Độ trễ đồng bộ end-to-end qua Internet/WAN** | Trình duyệt TipTap + TLS + Redis đa node | **CHƯA CHẠY** | Độ trễ thực tế sẽ bằng chi phí Gateway (`~0,8–1,8 ms`) + WAN RTT C2S/S2C + TipTap DOM paint. |

---

## 7. Kết quả Đo Hiệu năng GĐ4b Wiki (`1k / 10k` Cây Trang, Backlinks ACL & Stale Worker)

**Kịch bản đo:** [scripts/run-benchmark-gd4b.ts](../../scripts/run-benchmark-gd4b.ts) — chạy trên **Intel Core i9-9880H (16 logical CPUs), 16 GiB RAM, macOS Darwin 24.6.0, Node `v24.16.0`**, PostgreSQL `16` (`app_rls_user` + `FORCE RLS` & `worker_system_user`) + Redis `7` Docker, lặp **`5` vòng** cho tree/backlinks và **`3` vòng** cho Worker stale scan.

| Tác vụ Đo | Quy mô Dữ liệu | Trước Tối ưu Join (`Nested Loop RLS`) | **Sau Tối ưu Batch (`Median [Range]`)** | Mức cải thiện / Ghi chú |
|---|---|---|---|---|
| **Tải cây Wiki phân cấp (`getSpaceTree`)** | **`1.000` trang** (3 tầng) | `93,06 ms` `[81,98..108,78]` | **`39,64 ms`** `[36,96..74,21]` *(full)* / **`51,33 ms`** `[47,98..56,94]` *(lazy `parentId=root&limit=50`)* | Full payload **`734.378` B** (`~717 KiB`) → Lazy root **`14.232` B** (`~13,9 KiB`, **51,6× nhỏ hơn**). |
| **Tải cây Wiki phân cấp (`getSpaceTree`)** | **`10.000` trang** (3 tầng) | **`7.208,68 ms`** `[7.087,06..7.228,42]` *(bão hoà RLS join 5 bảng)* | **`187,27 ms`** `[160,82..198,06]` *(full)* / **`77,57 ms`** `[71,89..82,41]` *(lazy `parentId=root&limit=50`)* | Full payload **`7.362.383` B** (`~7,02 MiB`) → Lazy root **`14.214` B** (`~13,9 KiB`, **518× nhỏ hơn**); mở nhánh con `5` trang chỉ tốn **`3.931` B**. Toàn bộ truy vấn tách vẫn nằm chung 1 `withTenantTx` (`FORCE RLS`). |
| **Dựng cây DOM trong Chromium (Playwright)** | `1.000` / `10.000` trang (20 gốc + 3 tầng) | — | Eager DOM: **`19,1 ms`** (`1k`) / **`202,2 ms`** (`10k`); Lazy root (`20` gốc): **`0,6 ms`** *(10k)* / **`19,2 ms`** *(1k do GC xen kẽ sau batch 10k)* | Giao diện [wiki/page.tsx](../../apps/web/src/app/workspaces/[workspaceId]/wiki/page.tsx) tải mặc định `parentId=root&limit=50` và mở nhánh con / `Tải thêm trang...` theo yêu cầu. |
| **Truy vấn Backlinks (`OWNER`)** | `1.000` inbound links (`500` Public + `500` Restricted) | — | **`54,02 ms`** `[47,73..55,15]` | Trả đủ `1.000` link hợp lệ theo quyền Owner. |
| **Truy vấn Backlinks (`GUEST` bị lọc)** | `1.000` inbound links (`500` Public + `500` Restricted) | — | **`48,13 ms`** `[44,16..63,72]` | Trả `backlinksCount = 0` (`visibleCount = 0`), `0` rò rỉ title/count trang mật. |
| **Worker Stale Scan (`markStaleWikiPages`)** | **`10.000` trang** (`5.000` quá hạn `verify_due_at <= now`) | — | **`93,02 ms`** `[87,18..96,22]` | Chạy dưới `worker_system_user` quyền tối thiểu theo cột + partial index `idx_wiki_pages_stale_scan`. |

---

## 8. Kết quả Đo Hiệu năng GĐ5 Search — Mạng Nội bộ Docker Compose Thật (`1k / 10k / 50k`, 3 Vòng)

**Nguồn đo & cấu hình thử nghiệm:** [scripts/run-benchmark-gd5.mjs](../../scripts/run-benchmark-gd5.mjs), [scripts/bench-gd5-container-worker.mjs](../../scripts/bench-gd5-container-worker.mjs), dữ liệu JSON đầy đủ tại [benchmark-gd5-results.json](./benchmark-gd5-results.json) (chạy lúc `2026-12-04T00:14:33Z`, thoát mã `0`).

> **Khác biệt cốt lõi so với `SPIKE-03B`:** Toàn bộ lưu lượng benchmark đi qua mạng Docker Compose nội bộ (`internal: true`, **`0` cổng host-mapped**): `bench-driver -> http://api:3100 -> postgres:5432 & http://meilisearch:7700`. API production container dùng **`MEILI_SEARCH_KEY` (chỉ-tìm)** kèm **Workspace Tenant Token HS256**, Worker container dùng **`MEILI_INDEXER_KEY` (ghi)**, và không container runtime nào chứa `MEILI_MASTER_KEY`.

### 8.1 Cấu hình Máy Đo & Tài nguyên Container

| Thành phần | Thông số Thực tế |
|---|---|
| **Máy chủ Docker Host** | macOS (`Darwin 24.6.0 x64`), CPU `Intel(R) Core(TM) i9-9880H @ 2.30GHz` (`16` logical cores), RAM `16 GiB`, Docker Engine `29.8.0` |
| **Container Images** | `api`/`worker` multi-stage `node:22-alpine` (`NODE_ENV=production`), `postgres:16-alpine`, `getmeili/meilisearch:v1.12`, `redis:7.2-alpine` |
| **RAM Idle (`docker stats`)** | `api`: `55,45 MiB / 512 MiB`; `worker`: `38,36 MiB / 512 MiB`; `postgres`: `34,65 MiB / 1 GiB`; `redis`: `8,89 MiB / 512 MiB`; `meilisearch`: `105,2 MiB / 768 MiB` |
| **RAM dưới Tải `50.000` docs (Vòng 1 / 2 / 3)** | `meilisearch`: **`324,7 MiB` / `317,5 MiB` / `606,8 MiB`** (dung lượng index LMDB trên đĩa ổn định `150,36..151,61 MiB`); `postgres`: `95,68 -> 126,7 -> 135,7 MiB`; `api`: `68,54..71,13 MiB`; `worker`: `45,37..47,38 MiB` |

> **Lưu ý vận hành RAM Meilisearch:** Khi chạy liên tiếp 3 vòng tạo và xoá workspace quy mô `50.000` docs trong cùng instance, RSS của Meilisearch đạt đỉnh **`606,8 MiB / 768 MiB`** (`~79%` giới hạn `mem_limit` trong `docker-compose.prod.yml`). Ở môi trường production vượt `50.000` tài liệu hoặc thường xuyên chạy `reindex`, cần nâng `mem_limit` Meilisearch lên `>= 1 GiB` (đã cập nhật vào [pre-deploy-checklist.md](../07-operations/pre-deploy-checklist.md) và [risk-register.md](../08-project/risk-register.md)).

### 8.2 Độ trễ Tìm kiếm E2E qua HTTP API Theo Quy mô Dữ liệu (`1k / 10k / 50k`, Gộp 3 Vòng, `180` truy vấn/ô)

> **Trạng thái mục này:** *(Số liệu `50k` bản GĐ5 gốc dùng `legacy_3x` + `fetch/undici` ở bảng dưới đây **đã được thay thế** bởi [§8.8](#88-giải-thích-vì-sao-meilisearch-p95--47-ms-ở-gđ5-so-với-1012-ms-ở-spike-03b--tối-ưu-3-vòng-trên-50000-tài-liệu) sau tối ưu `node:http TCP_NODELAY + slim` xuống `24,58..25,35 ms`.)*

Mỗi truy vấn đi đủ toàn bộ chuỗi: `AuthGuard` (JWT + Redis session/user revoke + PostgreSQL membership) -> Đọc ACL 1 câu SQL -> Meilisearch `POST /indexes/.../search` (với Tenant Token HS256) -> Hậu kiểm fail-closed live trên PostgreSQL (`FORCE RLS`).

| Quy mô Corpus | Số phạm vi quyền | E2E `p50` (gộp 3 vòng) | E2E `p95` (gộp 3 vòng) | E2E `p99` (gộp 3 vòng) | Theo từng Vòng `p95` (`R1 / R2 / R3`) | Thời gian `reindex` (`R1 / R2 / R3`) |
|---|---|---|---|---|---|---|
| **`1.000` docs** | `100` / `300` / `500` | `56,71 / 55,12 / 58,05 ms` | `84,13 / 87,23 / 102,28 ms` | `108,63 / 100,24 / 143,55 ms` | `500` scopes: `102,28 / 92,77 / 94,21 ms` | `0,60 / 1,07 / 0,65 s` |
| **`10.000` docs** | `100` / `300` / `500` | `44,76 / 52,15 / 52,02 ms` | **`71,91 / 86,26 / 79,35 ms`** | `94,06 / 100,47 / 90,62 ms` | `500` scopes: `87,60 / 67,84 / 70,40 ms` | `1,80 / 1,64 / 1,99 s` |
| **`50.000` docs** | `100` scopes | `56,04 ms` | `100,65 ms` | `139,12 ms` | `71,42 / 69,84 / 127,42 ms` | `15,35 / 19,22 / 32,06 s` |
| **`50.000` docs** | `300` scopes | `57,47 ms` | **`90,87 ms`** | `127,68 ms` | `79,44 / 67,75 / 115,90 ms` | `15,35 / 19,22 / 32,06 s` |
| **`50.000` docs** | `500` scopes | `52,73 ms` | `100,68 ms` | `114,54 ms` | `68,65 / 71,86 / 110,25 ms` | `15,35 / 19,22 / 32,06 s` |

- **Đánh giá trung thực so với SLA (`p95 < 100 ms`, `p99 < 200 ms`):**
  - Toàn bộ **`p99` ở cả 3 mốc (`90,62..143,55 ms`) đều đạt ngưỡng `< 200 ms`**, kể cả khi cộng thêm chi phí HTTP API, `AuthGuard`, đọc scope ACL và hậu kiểm PostgreSQL fail-closed.
  - Ở `50.000` tài liệu, Vòng 1 và Vòng 2 giữ **`p95 = 67,75..79,44 ms`** (dưới trần `100 ms`), nhưng Vòng 3 có hiện tượng môi trường trôi / tranh chấp CPU Docker Desktop (cùng lúc tốc độ `sendMessage` thuần Postgres không chạm Meili cũng chậm từ `12,79 ms` Vòng 2 lên `25,78 ms` Vòng 3 và RAM Meili tăng lên `606,8 MiB`), đẩy `p95` gộp 3 vòng tại `100`/`500` scopes chạm `100,65 ms` / `100,68 ms` (`+0,65..+0,68 ms` sát trần `100 ms`).

### 8.3 Tối ưu Truy vấn SQL Đọc Phạm vi Quyền & Dùng chung Kết nối (`50.000` docs, Đo Xen kẽ)

Thay vì thực thi 4 câu SQL rời rạc để tổng hợp `acl_tokens` và mượn 2 kết nối Pool riêng cho `readEffectiveScopes` (`Tx1`) và `postCheckHits` (`Tx2`), `SearchService` gộp đọc quyền thành **1 câu SQL `UNION ALL`** (`readEffectiveScopesSingleSqlTx`) và chạy tuần tự `Tx1` rồi `Tx2` trên **cùng 1 `PoolClient`** (`withDedicatedClient` — vẫn là 2 transaction độc lập để bảo toàn ranh giới `FORCE RLS` fail-closed). Kết quả đo xen kẽ trên mạng Compose thật (`180` truy vấn/nhóm gộp 3 vòng):

| Phạm vi Quyền (`50k` docs) | Chế độ `legacy_multi_query` (`p50 / p95 / p99`) | Chế độ `optimized` — 1 SQL + Shared `PoolClient` (`p50 / p95 / p99`) | Chênh lệch Thực tế |
|---|---|---|---|
| **`100` scopes** | `54,11 / 93,47 / 125,05 ms` | **`50,36 / 91,42 / 112,63 ms`** | **`p50 -3,75 ms (-6,9%)`**, `p95 -2,05 ms`, `p99 -12,42 ms` |
| **`300` scopes** | `55,72 / 92,60 / 110,17 ms` | **`51,02 / 96,42 / 118,69 ms`** | **`p50 -4,70 ms (-8,4%)`**, tail chịu nhiễu mạng/Meili (`+3,82..+8,52 ms`) |
| **`500` scopes** | `55,54 / 90,97 / 115,61 ms` | **`54,05 / 108,92 / 129,58 ms`** | **`p50 -1,49 ms (-2,7%)`**, tail Vòng 3 có spike CPU (`110,28..129,96 ms`) |

- **Diễn giải kỹ thuật:** Vì RTT nội bộ Compose tới PostgreSQL `< 1 ms`, việc cắt từ `4 -> 1` round-trip đọc scope + bỏ `1` lần checkout connection pool giúp giảm ổn định **`1,5–4,7 ms` ở `p50`** và giảm áp lực connection pool khi tải cao; phần đuôi `p95/p99` (`~90–130 ms`) vẫn do tác vụ Meilisearch HTTP/BM25 (`~20–40 ms`) và lập lịch CPU container chi phối.

### 8.4 Độ trễ Đồng bộ Outbox -> Searchable & Tác động lên Đường Ghi Chat (`sendMessage`)

| Chỉ số Đo trong Mạng Compose Thật | Khối lượng / Phạm vi | Kết quả Thực tế (Gộp 3 Vòng) | Ghi chú Kỹ thuật |
|---|---|---|---|
| **Outbox -> Searchable Sync Lag** | `75` tin nhắn mới (`25` × 3 vòng) | **`p50 56,47 ms` \| `p95 143,71 ms` \| `p99 170,15 ms`** (`min 35,05`, `max 324,82 ms`) | Trigger ghi `search_outbox_events` trong cùng Tx + Worker polling `120 ms` + batch upsert Meilisearch (`< 500 ms`). |
| **`sendMessage` trước khi bật Search Trigger** | `360` tin nhắn (`120` × 3 vòng) | `p50 15,82 ms` \| `p95 36,52 ms` \| `p99 44,22 ms` | Đường ghi chuẩn GĐ3. |
| **`sendMessage` có Search Trigger + Worker chạy nền** | `360` tin nhắn (`120` × 3 vòng), `6` SQL client | **`p50 17,05 ms` \| `p95 31,28 ms` \| `p99 39,31 ms`** (`+1,23 ms` ở `p50`) | Vẫn giữ nguyên **`O(1)` (`6` câu SQL phía API)**, hoàn toàn không gọi Meilisearch đồng bộ trong request chat. |

### 8.5 Đối chiếu PASS/FAIL với Tiêu chí Khoá trước `SPIKE-03B`, Phân rã Độ trễ Theo Chặng & Tối ưu Lô Ứng viên (`50.000` tài liệu, 3 Vòng)

> **Trạng thái mục này:** *(Các con số `p95` `63,98..67,92 ms` tiền-`TCP_NODELAY` ở bảng này **đã được thay thế** bởi kết quả tối ưu hiện hành `24,58..25,35 ms` tại [§8.8](#88-giải-thích-vì-sao-meilisearch-p95--47-ms-ở-gđ5-so-với-1012-ms-ở-spike-03b--tối-ưu-3-vòng-trên-50000-tài-liệu).)*

**Nguồn đo mới:** `node scripts/run-benchmark-gd5.mjs --breakdown-only` ([benchmark-gd5-breakdown.json](./benchmark-gd5-breakdown.json), `0` cổng host-mapped, `180` truy vấn/ô gộp 3 vòng, `50.000` docs).

#### a) Đánh giá PASS/FAIL Trung thực So với Tiêu chí `SPIKE-03B` (`p95 < 100 ms`, `p99 < 200 ms`, Cảnh báo sát trần `>= 85 ms`)

| Lần đo (`50.000` docs, E2E HTTP) | Phạm vi quyền | `p95` gộp 3 vòng (`R1 / R2 / R3`) | `p99` gộp 3 vòng | Kết luận `p95 < 100 ms` | Cảnh báo sát trần (`>= 85 ms`) | Kết luận `p99 < 200 ms` |
|---|---|---|---|---|---|---|
| **Bản GĐ5 gốc (`benchmark-gd5-results.json`, `legacy_3x` lô `60`)** | `100` scopes | `100,65 ms` (`71,42 / 69,84 / 127,42`) | `139,12 ms` | **FAIL** (`>= 100 ms`; Vòng 3 `127,42 ms`) | **VƯỢT NGƯỠNG** | **PASS** |
| **Bản GĐ5 gốc (`legacy_3x` lô `60`)** | `300` scopes | `90,87 ms` (`79,44 / 67,75 / 115,90`) | `127,68 ms` | **PASS gộp** (nhưng **Vòng 3 FAIL** `115,90 ms`) | **VƯỢT NGƯỠNG** | **PASS** |
| **Bản GĐ5 gốc (`legacy_3x` lô `60`)** | `500` scopes | `100,68 ms` (`68,65 / 71,86 / 110,25`) | `114,54 ms` | **FAIL** (`>= 100 ms`; Vòng 3 `110,25 ms`) | **VƯỢT NGƯỠNG** | **PASS** |
| **Đo lại 3 vòng sau tối ưu lô thích ứng (`adaptive`, vòng 0 = `25` + dừng sớm format)** | `100` scopes | **`67,92 ms`** (`67,92 / 70,26 / 64,61`) | **`75,59 ms`** | **PASS** (cả 3 vòng đều `< 100 ms`) | **AN TOÀN** (`< 85 ms`) | **PASS** |
| **Đo lại 3 vòng (`adaptive`, vòng 0 = `25`)** | `300` scopes | **`63,98 ms`** (`67,21 / 65,02 / 63,51`) | **`68,97 ms`** | **PASS** (cả 3 vòng đều `< 100 ms`) | **AN TOÀN** (`< 85 ms`) | **PASS** |
| **Đo lại 3 vòng (`adaptive`, vòng 0 = `25`)** | `500` scopes | **`67,61 ms`** (`67,14 / 70,59 / 64,20`) | **`75,05 ms`** | **PASS** (cả 3 vòng đều `< 100 ms`) | **AN TOÀN** (`< 85 ms`) | **PASS** |

#### b) Phân rã Độ trễ Theo Từng Chặng & So sánh Trước (`legacy_3x`, lô `60`) vs Sau (`adaptive`, vòng 0 = `25` + dừng sớm ở `limit + 1`)

Mỗi truy vấn được đo xen kẽ trên cùng 60 câu hỏi × 3 vòng (`180` mẫu/ô) trong mạng nội bộ Compose (`internal: true`):

| Phạm vi (`50k` docs) | Chế độ | Tổng HTTP E2E (`p50 / p95 / p99`) | `AuthGuard + HTTP` (`p50 / p95`) | `RateLimit` (`p50 / p95`) | `Đọc ACL 1 SQL` (`p50 / p95`) | **`Meilisearch`** (`p50 / p95`) | `Hậu kiểm PG` (`p50 / p95`) | `Dựng kết quả` (`p50 / p95`) | TB số hits thô/query |
|---|---|---|---|---|---|---|---|---|---|
| **`100` scopes** | Trước (`legacy_3x`) | `39,40 / 65,93 / 82,77 ms` | `6,57 / 11,65 ms` | `0,37 / 0,72 ms` | `3,71 / 6,67 ms` | `15,53 / 46,13 ms` | `7,11 / 11,81 ms` | `1,99 / 6,89 ms` | `44,4` |
| **`100` scopes** | **Sau (`adaptive`)** | **`29,94`** `/ 67,92 / 75,59 ms` (**`-24,0% p50`**) | `6,90 / 11,60 ms` | `0,39 / 0,74 ms` | `4,02 / 6,17 ms` | **`10,25`** `/ 46,40 ms` | **`5,52 / 10,29 ms`** | **`0,37 / 2,35 ms`** | **`18,8`** (`-57,7%`) |
| **`300` scopes** | Trước (`legacy_3x`) | `41,48 / 65,99 / 69,38 ms` | `6,76 / 9,79 ms` | `0,37 / 0,72 ms` | `4,14 / 6,76 ms` | `16,77 / 46,92 ms` | `7,12 / 11,79 ms` | `2,01 / 5,40 ms` | `44,4` |
| **`300` scopes** | **Sau (`adaptive`)** | **`30,54 / 63,98 / 68,97 ms`** (**`-26,4% p50`**) | `6,41 / 9,93 ms` | `0,39 / 0,67 ms` | `4,17 / 6,00 ms` | **`11,23`** `/ 46,62 ms` | **`5,46 / 8,43 ms`** | **`0,37 / 2,24 ms`** | **`18,8`** (`-57,7%`) |
| **`500` scopes** | Trước (`legacy_3x`) | `40,38 / 67,93 / 75,43 ms` | `6,30 / 9,25 ms` | `0,37 / 0,72 ms` | `4,49 / 6,41 ms` | `16,72 / 47,51 ms` | `6,99 / 11,10 ms` | `2,22 / 5,82 ms` | `44,4` |
| **`500` scopes** | **Sau (`adaptive`)** | **`31,98 / 67,61 / 75,05 ms`** (**`-20,8% p50`**) | `6,73 / 11,48 ms` | `0,39 / 0,74 ms` | `4,38 / 7,31 ms` | **`11,54`** `/ 48,82 ms` | **`5,56 / 9,85 ms`** | **`0,36 / 2,15 ms`** | **`18,8`** (`-57,7%`) |

- **Quyết định kỹ thuật & Lý do:**
  1. **Giữ tối ưu lô ứng viên thích ứng (`adaptive`: vòng 0 = `limit + min(8, max(4, ceil(0.25*limit)))`, ví dụ `25` cho `limit = 20`; các vòng tiếp theo nếu bị lọc mạnh mới mở rộng lên `2 × limit`, giữ trần `MAX_SEARCH_FETCH_ROUNDS = 3`) + dừng sớm vòng format tại `limit + 1`:** giúp giảm mạnh trung vị **`p50` từ `-20,8%` đến `-26,4%`** (`-8,4..-10,9 ms`), giảm **`57,7%`** số bản ghi Meilisearch phải highlight/crop và PostgreSQL phải hậu kiểm (`44,4 -> 18,8` hits/query), và cắt thời gian dựng kết quả `format` từ `2,22 -> 0,36 ms` (`-84%`).
  2. **Vì sao `p95` không giảm mạnh như `p50` (`~64–68 ms` ở cả Trước và Sau)?** Phân rã theo chặng chứng minh **`Meilisearch p95` (`46,1..48,8 ms`) chiếm ~`72%` tổng `p95` E2E** trên nhóm ~5% truy vấn dài nhiều âm tiết/typo nhất, trong khi `AuthGuard + HTTP` (`~10–11 ms`), `Đọc ACL` (`~6–7 ms`), `Hậu kiểm PG` (`~8–10 ms`) và `Dựng kết quả` (`~2 ms`) đã rất gọn. Không đánh đổi thêm an toàn (không bỏ `postCheckHitsTx`, không tắt typo tiếng Việt); cả 3 vòng đều đạt **`p95 = 63,5..70,6 ms` (< `85 ms`)** và **`p99 = 69,0..75,6 ms` (< `200 ms`)** khi tách khỏi đợt churn tạo/xoá nhiều mốc liên tiếp trong `benchmark-gd5-results.json`.

### 8.6 Tác động Ghi Tin nhắn (`sendMessage`) Dưới Tải Thường & Kênh Nóng (`20 × 100`), Hàng đợi Outbox, Thông lượng Indexer & Giám sát

**Nguồn đo mới:** `node scripts/run-benchmark-gd5.mjs --write-impact-only` ([benchmark-gd5-write-impact.json](./benchmark-gd5-write-impact.json), `3` vòng trong mạng Compose thật `internal:true`, `0` cổng host-mapped).  
**Số câu SQL phía PostgreSQL mỗi lần gọi `sendMessage`:** **`7` câu SQL/DML & giao dịch** (khi không có thread parent/`@mentions`), gồm **`6` câu từ API** (`BEGIN`, `SET LOCAL app.workspace_id`, `SELECT` kiểm thành viên kênh, `SELECT` idempotency, CTE `WITH seq_update + 3×INSERT` vào `idempotency/messages/outbox_events`, `COMMIT`) + **`1` DML từ trigger `trg_search_messages`** (`INSERT INTO search_outbox_events` kèm `nextval('public.search_entity_version_seq')` & `set_config`; **`0`** câu gọi Meilisearch đồng bộ).

> [!IMPORTANT]
> **Lỗi thật phát hiện & đã sửa nhờ phép đo Kênh nóng `20 × 100`:** Ở lần chạy thử đầu tiên, `processSearchOutboxBatch` ([search-indexer.ts](../../apps/worker/src/search-indexer.ts)) gọi `meiliClient.addDocuments([doc])` + `waitForTask()` tuần tự từng sự kiện (`< 16 events/s`), làm hàng đợi outbox kênh nóng `2.000` tin không xả kịp trong `120 s`. Sau khi tối ưu gom lô `MeiliBatchCollector` (`batchSize = 100`, mỗi lô chỉ gọi tối đa `1` lần `deleteDocuments` + `1` lần `addDocuments` rồi `waitForTask`), thông lượng Indexer tăng ~`10×` lên tối đa **`170,2 events/s`**.

| Kịch bản Đo (Gộp 3 Vòng, Compose `internal:true`) | Khối lượng | Trước Trigger Search (`trg_search_messages` tắt) | **Sau Trigger + Indexer đang chạy** | Chênh lệch Ghi / Tải | Độ trễ Lập chỉ mục (`Sync Lag`) & Đỉnh Hàng đợi |
|---|---|---|---|---|---|
| **Tải thường (tuần tự)** | `360` tin (`120 × 3`) | `p50 9,93 ms` \| `p95 15,06 ms` \| `p99 21,93 ms` | **`p50 12,86 ms` \| `p95 19,60 ms` \| `p99 24,18 ms`** | `+2,93 ms` (`p50`) / `+4,54 ms` (`p95`) | `60` mẫu: **`p50 34,96 ms` \| `p95 69,06 ms` \| `p99 195,30 ms`** \| Peak queue: **`21`** |
| **Kênh nóng (`20` senders × `100` tin)** | `6.000` tin (`2.000 × 3`) | `p50 79,70 ms` \| `p95 222,38 ms` \| `p99 342,07 ms` (`179,2–221,0 msg/s`) | **`p50 79,12 ms` \| `p95 254,49 ms` \| `p99 399,35 ms`** (`175,6–195,4 msg/s`) | `-0,58 ms` (`p50`), **`+32,11 ms` (`p95`, `+14,4%`)**, `-1,3%..-12,3%` thông lượng đỉnh | `60` mẫu giữa bão `20` luồng: **`p50 5.261 ms` \| `p95 6.502 ms`** \| Peak queue: **`507`** (`408 / 507 / 488`) |

- **Thông lượng tối đa của Search Indexer đo được trên máy thử nghiệm:** **`170,2 events/s`** (Vòng 1: `170,2`, Vòng 2: `159,5`, Vòng 3: `147,2 events/s`, xả sạch `2.000` sự kiện sau `11,7–13,6 s`). Vì burst `20` luồng ghi song song đạt tới `195–221 msg/s` cao hơn tốc độ nuốt ~`160–170 events/s` của 1 Worker + 1 Meilisearch trên cùng CPU `16` luồng, hàng đợi outbox tích luỹ đỉnh tới **`507` bản ghi** rồi rút về `0` ngay sau khi dứt đợt bắn (những tin ở giữa bão phải chờ xả lô ~`4–6,6 s`, còn tải thường đạt `p95 = 69,06 ms`).
- **Giám sát Prometheus & Cảnh báo Tồn đọng Outbox:** Đã bổ sung 5 metrics trên endpoint `/metrics` của Worker ([packages/observability/src/index.ts](../../packages/observability/src/index.ts)): `nexushub_search_outbox_pending_count`, `nexushub_search_outbox_oldest_age_seconds`, `nexushub_search_outbox_dlq_count`, `nexushub_search_outbox_indexed_total`, `nexushub_search_outbox_lag_warnings_total`, kèm 2 rule cảnh báo trong [deploy/prometheus/alerts.yml](../../deploy/prometheus/alerts.yml) (`NexusHubSearchOutboxBacklogHigh`: `pending >= 500` hoặc `oldest_age >= 30s` kéo dài `2m`; `NexusHubSearchOutboxDlqDetected`: `dlq_count > 0`). Cả 5 metrics đã được xác minh xuất hiện thật trên HTTP `worker:3102/metrics` trong cả 3 vòng đo.

### 8.7 Rủi ro Bão hoà Hàng đợi Indexer & Thử nghiệm Mở rộng `1` vs `2` Sharded Workers (Giữ Thứ tự Theo Đối tượng)

**Nguồn đo mới:** `node scripts/run-benchmark-gd5.mjs --indexer-scaling` ([benchmark-gd5-indexer-scaling.json](./benchmark-gd5-indexer-scaling.json), `3` vòng mỗi chế độ trong mạng Compose thật `internal:true`, tải đa kênh **`10` kênh PUBLIC × `20` senders × `100` tin = `2.000` tin/vòng** để không bị khoá dòng `channel_sequences` của 1 kênh đơn lẻ bóp nghẽn tốc độ ghi).

- **Cơ chế phân mảnh (sharding) bảo toàn thứ tự theo đối tượng:** Trong [search-indexer.ts](../../apps/worker/src/search-indexer.ts), mỗi Worker nhận cấu hình `SEARCH_INDEX_WORKER_COUNT` và `SEARCH_INDEX_WORKER_INDEX` và lọc nhận việc bằng hàm băm tất định trên khoá đối tượng ngay trong câu `SELECT ... FOR UPDATE SKIP LOCKED`:
  `((hashtext(entity_type || ':' || entity_id::text) & 2147483647) % $workerCount) = $workerIndex`
  Nhờ đó mọi sự kiện cùng `(entity_type, entity_id)` luôn đi tuần tự vào đúng `1` Worker theo `ORDER BY id ASC`, tránh tranh chấp/deadlock `search_index_state` giữa các Worker song song và giữ nguyên bất biến xoá thắng / chống lùi phiên bản (đã thêm test tích hợp tại [search.test.ts](../../tests/integration/search.test.ts)).

| Chế độ (`3` vòng × `2.000` tin trên `10` kênh) | Tốc độ ghi burst (`msg/s`, TB / Max) | Thông lượng xả Indexer (`ev/s`, từng vòng) | TB / Max xả (`ev/s`) | Đỉnh hàng đợi `PENDING` (`R1 / R2 / R3`) | `Sync Lag` gộp (`p50 / p95`) | `DLQ` & Sai sót |
|---|---|---|---|---|---|---|
| **`1` Worker (`workerCount=1`)** | `196,0` / `208,4` (`199,6 / 208,4 / 180,1`) | `176,7 / 183,2 / 146,9` | **`168,9` / `183,2`** | `374 / 382 / 482` (max **`482`**) | `4.855,4 / 6.420,4 ms` | `0` DLQ, `2.000/2.000` |
| **`2` Sharded Workers (`workerCount=2`)** | `154,7` / `168,6` (`143,0 / 152,6 / 168,6`) | `138,2 / 146,8 / 162,2` | **`149,1` / `162,2`** | `94 / 110 / 107` (max **`110`**, **-4,4×**) | `6.169,5 / 6.934,9 ms` | `0` DLQ, `2.000/2.000` |

- **Phát hiện thực nghiệm trung thực (tại sao `2` workers giảm đỉnh hàng đợi `4,4×` nhưng KHÔNG tăng thông lượng tổng vượt `~170–183 ev/s`):**
  1. Trên cùng máy chủ 16-core chạy `Meilisearch` đơn lẻ, **nút thắt cổ chai vật lý không nằm ở CPU Worker** (CPU thực tế mỗi Worker chỉ `4,72%–5,18%`, RAM `47–48 MiB`), mà nằm ở **hàng đợi task ghi đơn luồng (single index write queue + LMDB commit/fsync) của 1 chỉ mục `nexushub_search` trong Meilisearch** kết hợp cạnh tranh pool/CPU PostgreSQL giữa `2` Worker poll `50 ms` với các luồng API ghi.
  2. Khi chia làm 2 Worker cùng lấy lô `100` trên hai tập shard rời nhau, kích thước lô gửi tới Meilisearch mỗi lần bị **xé nhỏ**, làm tăng số lượng task LMDB phải commit tuần tự trên Meilisearch (đối chiếu với lúc `reindex` gửi lô `5.000` docs đạt tới `~3.250 docs/s`). Tuy nhiên phần `peakQueueDepth` giảm rõ rệt (`482 -> 110`, thấp hơn `4,4×`) và hoàn toàn không xảy ra deadlock/DLQ (`0`).
  3. **Hướng mở rộng thực tế khi tải ghi tổng vượt `> 170 ev/s` kéo dài (`RSK-039`):** (a) Tăng `batchSize` (`250–500`) + gộp debounce cửa sổ ngắn (`250–500 ms`) để Meilisearch commit ít task lớn thay vì nhiều task nhỏ; (b) Dùng `2+` Sharded Workers **chỉ khi** nút cổ chai là parse Yjs `DOC`/`WIKI_PAGE` nặng ở Node Worker; (c) Nếu vẫn chạm trần IOPS/LMDB của 1 Meilisearch index ở quy mô lớn hơn nữa, tách index theo shard/tenant nhóm lớn.

### 8.8 Giải thích Vì sao `Meilisearch p95 ~ 47 ms` ở GĐ5 so với `10–12 ms` ở `SPIKE-03B` & Tối ưu (3 Vòng Trên `50.000` Tài liệu)

**Nguồn đo mới:**
- Phân tách yếu tố (`3` vòng × `50.000` docs): `node scripts/run-benchmark-gd5.mjs --meili-ablation` ([benchmark-gd5-meili-ablation.json](./benchmark-gd5-meili-ablation.json))
- Đối chứng TCP `fetch` vs `node:http Keep-Alive + TCP_NODELAY`: `node scripts/run-benchmark-gd5.mjs --meili-tcp-probe`
- Đo lại `3` vòng xen kẽ Trước/Sau xuyên API HTTP: `node scripts/run-benchmark-gd5.mjs --meili-opt-compare` ([benchmark-gd5-meili-opt.json](./benchmark-gd5-meili-opt.json))

#### a) Kết quả Thí nghiệm Tách Yếu tố (`50.000` docs, gộp `3` vòng = `180` truy vấn/ô)

| Biến thể thử nghiệm trên Meilisearch `v1.12` | HTTP Client `p50` | **HTTP Client `p95`** | Meili `processingTimeMs` (`p50 / p95`) | Kích thước JSON TB | Ý nghĩa |
|---|---|---|---|---:|---|
| **`A0` Baseline GĐ5 (`500` scopes, `highlight + crop 36 + Tenant Token`)** | `9,92 ms` | **`47,21 ms`** | `4 / 5 ms` | `40.767 B` | Thời gian xử lý trong Meili chỉ **`5 ms`** (`p95`) |
| **`A1` Tắt `attributesToCrop` (`500` scopes)** | `10,06 ms` | `47,16 ms` | `4 / 6 ms` | `40.767 B` | Riêng tắt `crop` chưa đổi `p95` HTTP |
| **`A2` Tắt `crop` + rút gọn `attributesToRetrieve` (`5` trường)** | `9,26 ms` | `47,63 ms` | `4 / 5 ms` | `18.101 B` (`-55,6%`) | Giảm `55,6%` byte trả về |
| **`A3` Chỉ highlight `title` + `slim` attrs** | `9,56 ms` | `49,69 ms` | `3 / 4 ms` | `15.526 B` | Highlight tốn `~1 ms` trong Meili (`5 -> 4 ms`) |
| **`A4` Tắt cả `highlight` & `crop` (`slim`, `5.192 B`)** | **`47,19 ms`** | `49,52 ms` | `3 / 4 ms` | `5.192 B` | Response nhỏ hơn càng hay dính khựng `+40 ms` trên `fetch`! |
| **`A5` Chỉ lấy `id, entity_id, kind` (`2.383 B`)** | **`47,03 ms`** | `50,22 ms` | `3 / 4 ms` | `2.383 B` | Xác nhận khựng `40 ms` nằm ở lớp TCP/HTTP của `fetch`, không ở engine |
| **`A6` Dùng `MEILI_SEARCH_KEY` tĩnh (tắt Tenant Token HS256)** | `9,32 ms` | `46,61 ms` | `4 / 5 ms` | `40.767 B` | Tenant Token HS256 không gây chậm đáng kể (`~0 ms`) |
| **`A7` vs `A8` (20 câu hit ít vs 40 câu lặp corpus `VN_SUBJECTS/ACTIONS`)** | `10,67` / `9,42 ms` | `47,57` / `46,09 ms` | `3/5` vs `4/5 ms` | `27.209` / `47.547 B` | Độ chọn lọc câu truy vấn chỉ chênh `~0–1 ms` |
| **`A9` Baseline GĐ5 với `100` scopes** | `8,35 ms` | `45,12 ms` | `3 / 4 ms` | `42.075 B` | Khác biệt `100` vs `500` scopes chỉ `~1–2 ms` |
| **`A10` & `A11` Tải đồng thời `4` / `8` luồng (`500` scopes)** | `16,63` / `29,79 ms` | `49,45` / `56,60 ms` | `4/6` & `5/9 ms` | `40.767 B` | Ở `8` luồng đồng thời, `processingTimeMs p95` tăng từ `5 -> 9 ms` |

#### b) Nguyên nhân Gốc Đã Chứng minh & So sánh Tối ưu `3` Vòng (`Before` vs `After`)

1. **Nguyên nhân gốc (`+40 ms` nhảy bậc ở `fetch` / `undici` trên Linux Docker Bridge):** Trong mọi biến thể trên, thời gian thực thi bên trong Meilisearch (`processingTimeMs`) chỉ là **`3–6 ms` (`p95`)** (`highlight + crop` tốn ~`1–2 ms`, Tenant Token `~0 ms`, `500` scopes `+1 ms`). Khoảng nhảy đột ngột lên **`~47 ms`** không xuất hiện ở `SPIKE-03B` (`10–12 ms` chạy từ macOS host qua port-forward) mà xuất hiện khi `MeiliHttpClient` gọi `globalThis.fetch` (`undici`) giữa 2 Linux container qua Docker bridge (`internal: true`), làm `5–55%` số request (nhất là gói response nhỏ `A4/A5`) bị dính đúng một chu kỳ **TCP Delayed ACK của Linux (`TCP_DELACK_MIN = 40 ms`)**.
2. **Kiểm chứng trực tiếp (`--meili-tcp-probe`):** Chuyển sang `node:http` (`keepAlive: true`, `noDelay: true`, gửi single-buffer `Content-Length`) kéo riêng `Meilisearch HTTP p95` (`500` scopes, vẫn giữ nguyên highlight + crop + Tenant Token) từ **`47,14 ms` -> `8,77 ms`** (`p99: 48,46 -> 8,90 ms`), và khi kết hợp tắt `attributesToCrop` + rút gọn `attributesToRetrieve: ["id", "entity_id", "kind", "title", "content"]` giảm tiếp xuống **`6,90 ms`** (`-85,4%`).
3. **Thay đổi sản phẩm đã áp dụng:** (i) Chuyển `MeiliHttpClient` ([meili-client.ts](../../packages/shared/src/meili-client.ts)) sang `node:http/https` (`keepAlive: true`, `TCP_NODELAY`, `Content-Length` tường minh); (ii) `SearchService` ([search.service.ts](../../apps/api/src/search/search.service.ts)) rút gọn `attributesToRetrieve` còn `5` trường thiết yếu (bỏ `title_folded`, `content_folded`, `acl_tokens`, `updated_at*`, giảm `55,6%` payload), tắt `attributesToCrop` phía Meilisearch và cắt cửa sổ snippet `160/220` ký tự ngay trong `parseSentinelHighlight` ([search-utils.ts](../../packages/shared/src/search-utils.ts)) với nguyên tắc thoát XSS `<mark>` giữ nguyên 100%.

| Phạm vi (`50k` docs, `3` vòng xen kẽ = `180` mẫu) | Chế độ | `Meilisearch p50 / p95 / p99` (ms) | **Tổng HTTP E2E `p50 / p95 / p99` (ms)** | Tổng HTTP `p95` từng vòng (`R1 / R2 / R3`) | Mức giảm `p95` E2E |
|---|---|---|---|---|---|
| **`100` scopes** | Trước (`legacy_fetch_crop`) | `8,17 / 44,83 / 46,18` | `23,32 / 59,11 / 61,98` | `59,69 / 58,81 / 58,55` | — |
| **`100` scopes** | **Sau (`node:http noDelay + slim`)** | **`5,32 / 6,74 / 7,78`** (`-85,0%`) | **`19,44 / 24,98 / 31,31`** | **`26,51 / 23,10 / 24,06`** | **`-57,7%`** (`< 30%` ngưỡng `85 ms`) |
| **`300` scopes** | Trước (`legacy_fetch_crop`) | `8,71 / 45,52 / 46,37` | `23,89 / 59,57 / 61,80` | `59,91 / 59,21 / 59,24` | — |
| **`300` scopes** | **Sau (`node:http noDelay + slim`)** | **`5,91 / 7,45 / 8,58`** (`-83,6%`) | **`20,35 / 24,58 / 28,79`** | **`24,58 / 24,20 / 24,10`** | **`-58,7%`** |
| **`500` scopes** | Trước (`legacy_fetch_crop`) | `9,27 / 46,29 / 46,84` | `24,89 / 60,31 / 62,92` | `60,00 / 60,52 / 59,12` | — |
| **`500` scopes** | **Sau (`node:http noDelay + slim`)** | **`6,56 / 7,83 / 8,99`** (`-83,1%`) | **`21,24 / 25,35 / 28,07`** | **`24,73 / 27,21 / 25,03`** | **`-58,0%`** (`~4×` dưới trần `100 ms`) |

### 8.9 Rà soát Mọi Lời gọi HTTP Nội bộ Giữa Container & Chuẩn hoá `InternalHttpClient` (`node:http Keep-Alive + noDelay`, 3 vòng Compose `internal: true`)

- **Kết quả rà soát toàn bộ lời gọi `fetch(...)` giữa container trong repo:**
  - `apps/gateway/src/gateway-server.ts` (`6` lời gọi tuần tự/lặp sang `api`: `/internal/v1/chat/messages/batch-range` hydrate, `/internal/v1/chat/seq-snapshot`, `/internal/v1/chat/messages/:id`, `/internal/v1/chat/channels/:id/access`, `/internal/v1/chat/messages`, `/internal/v1/chat/subscriptions/revalidate`).
  - `apps/gateway/src/yjs-docs.ts` (`4` lời gọi sang `api`: `/internal/v1/docs/:id/yjs-updates`, `/state`, `/acl`, `/subscriptions/revalidate`).
  - `packages/shared/src/meili-client.ts` (`API`/`Worker` -> `Meilisearch`): đã dùng `node:http Keep-Alive + noDelay: true` (nay hợp nhất dùng chung [internal-http.ts](../../packages/shared/src/internal-http.ts) tránh trùng lặp logic socket).
  - `apps/web/src/app/api/v1/[...path]/route.ts`: proxy BFF chỉ phục vụ local/dev (trên production [Caddyfile.prod](../../deploy/caddy/Caddyfile.prod) chuyển thẳng `/api/v1/*` tới `api:3100`). `apps/api` và `apps/worker` không gọi `fetch()` nội bộ nào ngoài `MeiliHttpClient`.
  - **Lỗi thật phát hiện khi kiểm chứng Compose:** `gateway-server.ts` trước đây bỏ sót `process.env.INTERNAL_API_URL`, nên trong Docker Compose bị fallback về `http://127.0.0.1:3100`; đã sửa đọc `deps.internalApiUrl ?? process.env.INTERNAL_API_URL ?? http://127.0.0.1:${API_PORT}`.
- **Môi trường & cấu hình máy đo ([benchmark-compose-net-results.json](./benchmark-compose-net-results.json)):**
  - Mạng Docker Compose `internal: true` (`0` cổng publish ra host; image production `nexushub/api:prod`, `nexushub/gateway:prod`, `nexushub/worker:prod`, driver chạy trong container `nexushub/gateway:prod` trên cùng mạng `internal: true`).
  - Host: macOS `24.6.0` (`Intel Core i9-9880H @ 2.30GHz`, `16` cores, `16 GiB` RAM); Docker Linux VM: Docker Desktop `7.0.12-linuxkit` (`x86_64`, `16` vCPU, `7,75 GiB` RAM); giới hạn container: `api` (`1.00` CPU / `768m`), `gateway-legacy` & `gateway-nodelay` (`1.00` CPU / `1024m`), `postgres` (`1.50` CPU / `1024m`), `redis` (`0.50` CPU / `512m`).

| Hạng mục đo (`internal: true`, `3` vòng xen kẽ) | Trước (`fetch` / `undici`) — Trung vị `p50 / p95` (ms) | Sau (`InternalHttpClient node:http Keep-Alive + noDelay`) — Trung vị `p50 / p95` (ms) | Các vòng `p95` (`R1 / R2 / R3`, ms) | Nhận xét |
| --- | --- | --- | --- | --- |
| **Hydrate HTTP (`POST /internal/.../batch-range`, `100` lần/vòng)** | `7,00 / 12,38` | **`6,42 / 13,06`** | Trước: `14,13 / 12,38 / 10,80`<br/>Sau: `13,92 / 10,34 / 13,06` | Fastify trả `res.end()` 1 gói TCP nên không bị khựng `+40 ms` như Meilisearch; `node:http Keep-Alive` vẫn hạ `p50` `8,3%` (`7,00 -> 6,42 ms`). |
| **Revalidate HTTP (`POST /internal/.../revalidate`, `50` lần/vòng)** | `14,06 / 19,65` | **`13,61 / 18,49`** | Trước: `19,65 / 20,01 / 8,99`<br/>Sau: `20,96 / 18,49 / 7,72` | Giảm nhẹ cả `p50` (`-3,2%`) lẫn `p95` (`-5,9%`). |
| **WS E2E + Gateway->API Hydrate thật (`60` tin/vòng, miss cache)** | `37,05 / 66,10` | **`35,53 / 54,56`** | Trước: `66,10 / 54,78 / 70,32`<br/>Sau: `53,54 / 54,56 / 60,74` | **Giảm `p95` E2E `-17,5%` (`-11,54 ms`)**; `p99` ở cả hai biến thể đạt `64,65..75,22 ms` (giới hạn bởi nhịp poll Outbox). |

### 8.10 Đo lại Chat WS (`500` kết nối, kênh `5.000` thành viên) trong Mạng Docker Compose Linux (`internal: true`) vs macOS Host

- **Điều kiện đo (`internal: true`):** Kênh `PUBLIC` `5.000` thành viên (`channel_members` + `channel_sequences`), `500` kết nối WS xác thực đồng thời qua `ws://gateway-nodelay:3101/ws/chat`, xác minh `isLargeChannel = true` & `presenceMode = "pull"`, chạy `3` vòng × `60` tin (`15 ms/tin` across `20` senders, `30.000` khung nhận/vòng = `90.000` khung) bằng `node /app/bench-worker.mjs` trong container `driver` (`cpus: "2.00"`, cùng mạng `internal: true`, [benchmark-compose-net-results.json](./benchmark-compose-net-results.json)).

| Thông số so sánh | macOS Host (`7` tiến trình native `127.0.0.1`, uncapped 16 cores, 4 Driver Shards) | Linux Docker Compose (`internal: true`, `gateway cpus="1.00"`, `1` Driver `cpus="2.00"`) |
| --- | --- | --- |
| **Tỉ lệ giao gói thành công (`500 × 60 × 3`)** | **`100%`** | **`100%`** (`30.000/30.000` cả 3 vòng) |
| **Độ trễ E2E `p50` (ms)** | `~100–110` (mặc định) | **`226,54` trung vị** (`R1: 564,92`, `R2: 226,54`, `R3: 189,09`) |
| **Độ trễ E2E `p95` (ms)** | **`149,53`** (mặc định) / `191,48` (`poll=40ms`) | **`535,25` trung vị** (`R1: 888,36`, `R2: 535,25`, `R3: 530,00`) |
| **Độ trễ E2E `p99` (ms)** | — | **`755,80` trung vị** (`R1: 920,15`, `R2: 755,80`, `R3: 631,04`) |
| **Pull Presence (`GET /presence`)** | `7,79 ms` (`p95`) | `p50 = 9,26 ms` / **`p95 = 75,46 ms`** (`30` lượt) |
| **Gateway RSS sau tải** | `284,1 MiB` (`tsx` + workspace dev) | **`56,64 MiB / 1 GiB`** (`node:22-alpine` bản `--prod`) |

- **Giải thích vì sao `p95` trên Linux Docker Compose (`535,25 ms`, vòng ấm `530–535 ms`) cao hơn macOS host (`149,53 ms`):**
  1. **Giới hạn CPU cgroup container (`cpus: "1.00"` trên Gateway, `1.00` trên API, `0.75` trên Worker):** Khi phát tán `60 tin × 500 socket = 30.000` khung WS trong ~`0,9 s`, 1 vCPU của Gateway bị bão hoà ngắn hạn trong từng burst (Vòng `1` có thêm JIT warm-up nên lên `888,36 ms`, từ Vòng `2–3` ổn định ở `530–535 ms`). Trên macOS host trước đó, các tiến trình chạy trực tiếp không bị cgroup trần `1.00` CPU.
  2. **Toàn bộ `500` WS client nhận nằm chung trong `1` container `driver` (`cpus: "2.00"`, `1` event loop):** Khác với macOS chia `4` tiến trình Driver Shard, dồn `500` client `ws.on("message")` + `JSON.parse` vào cùng `1` event loop vừa gửi vừa đo làm cộng thêm độ trễ xếp hàng ở chính bên nhận (`driver`).
  3. **Chặng bridge `veth` + `netfilter`/conntrack Linux VM (`7.0.12-linuxkit`):** Mọi hop `driver ↔ gateway ↔ api ↔ postgres/redis` đi qua bridge ảo trong Docker Desktop VM thay vì loopback trực tiếp `127.0.0.1` trên macOS kernel.
  4. **Ngược lại, RSS Gateway production rất thấp (`56,64 MiB` vs `284,1 MiB`):** Do image chạy JS đã biên dịch + `--prod` prune thay vì nạp `tsx` compiler trong bộ nhớ.
  - *Kết luận:* Một container Gateway `cpus: "1.00"` vẫn giao đủ `100%` `90.000` khung, nhưng nếu yêu cầu `p95 < 300 ms` (`NFR-03`) khi kênh `500` người nhận dồn `60` tin/`0,9 s` trên Linux container thật, cần nâng quota CPU Gateway lên `>= 2.00` vCPU hoặc chạy `>= 2` replica Gateway sau Caddy.
