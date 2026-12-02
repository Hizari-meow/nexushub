# Báo cáo Đo Tải Thật Đa Mốc WebSocket & Kênh Lớn 5.000 Thành viên — NexusHub (GĐ3c + Vá GĐ3c Bước 0)

**Người thực hiện:** `[VAI: Performance / QA Engineer & Backend Engineer]`  
**Ngày cập nhật:** 2026-11-30  
**Trạng thái:** **ĐÃ CHẠY THẬT CỤC BỘ** trên hệ thống tách tiến trình (`1 API + 1 Worker + 1 Gateway + 4 Client Shards`) + PostgreSQL `16` Docker + Redis `7` Docker.  
**Kịch bản đo:** [scripts/run-load-test-gd3c.ts](../../scripts/run-load-test-gd3c.ts)

> [!NOTE]
> **Giới hạn thống kê bắt buộc:** Mỗi mốc kết nối WebSocket chỉ chạy **`3` vòng × `60` tin nhắn** (`180` tin nguồn/mốc). Vì cỡ mẫu ngắn hạn nhỏ, toàn bộ số đo `p50/p95/p99` dưới đây **chỉ là chỉ báo xu hướng (trend indicator)** để phát hiện sớm nút thắt cổ chai, **không** dùng để kết luận thống kê dài hạn cho `p99` ở môi trường production.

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
