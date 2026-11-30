# Báo cáo Đo Tải Thật Đa Mốc WebSocket & Kênh Lớn 5.000 Thành viên — NexusHub (GĐ3c)

**Người thực hiện:** `[VAI: Performance / QA Engineer & Backend Engineer]`  
**Ngày đo:** 2026-11-30  
**Trạng thái:** **ĐÃ CHẠY THẬT CỤC BỘ** trên hệ thống đầy đủ (2 tiến trình Node.js tách biệt cho Server và Load Driver + PostgreSQL `16` Docker + Redis `7` Docker).  
**Kịch bản đo:** [scripts/run-load-test-gd3c.ts](../../scripts/run-load-test-gd3c.ts)

---

## 1. Cấu hình Máy & Topology Đo Thật

- **Hệ điều hành:** macOS `Darwin 24.6.0` (`x64`)
- **CPU:** `Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz` (`16` logical CPUs)
- **RAM:** `16 GiB`
- **Runtime:** Node.js `v24.16.0`
- **Giới hạn OS File Descriptor (`ulimit -n`):** `1.048.575`
- **Database & Broker:** PostgreSQL `16` (`nexushub_pg` trên `127.0.0.1:5436`, role `app_rls_user` + `FORCE RLS` + `SET LOCAL`), Redis `7` (`nexushub_redis` trên `127.0.0.1:6382`)
- **Công cụ & Topology tải:**
  - Kịch bản Node.js (`WsClient` `ws` + HTTP `fetch`) chạy thành **2 tiến trình tách biệt** trên cùng máy laptop:
    1. **Tiến trình Server:** chạy API (`NestJS/Fastify`) + Outbox Relay Worker (`pollIntervalMs = 40`, `batchSize = 100`) + WebSocket Gateway đơn lẻ (`hydrateBatch = 15 ms`, channel topic subscription động `ws:{wsId}:ch:{chId}:events`, presence pull cho kênh lớn).
    2. **Tiến trình Driver:** mở đồng thời các kết nối WebSocket thật qua `/api/v1/ws-ticket` (`GETDEL` 1 lần) + `channel.subscribe`, gọi `10` lượt HTTP `GET /presence`, rồi phát `6` đợt × `10` tin nhắn song song = `60` tin nhắn broadcast cho toàn bộ kết nối đang mở.
  - **Kênh mục tiêu:** `memberCount = 5.000` trong bảng `channel_members` (`> LARGE_CHANNEL_THRESHOLD = 300`, `isLargeChannel = true`, `presenceMode = "pull"`).
  - **Cấu hình Rate Limit khi đo:** đặt `CHAT_RATE_LIMIT_MAX=100000` (nới trần burst của kênh để đo khả năng fan-out của Gateway chứ không để `429` chặn 60 tin burst từ 50 user chia xoay vòng).

---

## 2. Kết quả Đo Thật Đa Mốc (`100` → `1.000` WS, mỗi mốc lặp `3` lần)

Mỗi bảng trình bày **trung vị (`median`)** và **khoảng dao động (`[min .. max]`)** qua `3` lần chạy lặp lại ở từng mốc kết nối WebSocket đồng thời (`60` tin/lần chạy ⇒ từ `6.000` đến `60.000` lượt giao gói WS mỗi lần chạy, tổng `486.000` lượt giao gói WS trong toàn bài test).

| Mốc WS mục tiêu | WS đạt được (`achieved/target`) | Lỗi bắt tay | Tỷ lệ nhận đủ (%) | Thời gian nối & subscribe (ms) | WS E2E `p50` (ms) | WS E2E `p95` (ms) | WS E2E `p99` (ms) | Pull Presence `p95` (ms) | Server RSS (MiB) | Server CPU (%) | Event Loop `p95` (ms) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **100 WS** | **`100 / 100`** | `0` | **`100%`** | `267,6` `[250,5 .. 500,1]` | `71,72` `[66,24 .. 103,75]` | **`129,60`** `[110,46 .. 210,70]` | `144,96` `[126,17 .. 222,36]` | `11,59` `[9,45 .. 12,75]` | `304,2` `[303,4 .. 304,8]` | `67,0%` `[64,3 .. 96,7]` | `15,60` `[13,30 .. 18,24]` |
| **300 WS** | **`300 / 300`** | `0` | **`100%`** | `719,5` `[693,4 .. 720,2]` | `102,13` `[89,27 .. 106,72]` | **`165,72`** `[140,70 .. 258,50]` | `176,46` `[161,81 .. 271,23]` | `7,98` `[7,48 .. 9,98]` | `304,7` `[303,9 .. 305,3]` | `85,7%` `[80,8 .. 97,5]` | `32,15` `[26,18 .. 32,87]` |
| **500 WS** *(Mốc `NFR-03`)* | **`500 / 500`** | `0` | **`100%`** | `1008,8` `[929,7 .. 1180,0]` | `116,26` `[112,30 .. 124,45]` | **`174,32`** `[167,83 .. 267,32]` | `193,77` `[188,65 .. 304,96]` | `7,81` `[7,79 .. 9,15]` | `312,9` `[306,1 .. 323,8]` | `90,6%` `[88,4 .. 92,5]` | `34,77` `[32,59 .. 37,55]` |
| **800 WS** | **`800 / 800`** | `0` | **`100%`** | `1584,6` `[1557,6 .. 1644,0]` | `169,77` `[162,85 .. 174,99]` | **`243,78`** `[238,56 .. 256,02]` | `258,51` `[255,05 .. 272,87]` | `8,27` `[7,67 .. 9,23]` | `357,0` `[340,7 .. 374,1]` | `94,6%` `[92,9 .. 95,3]` | `33,82` `[31,83 .. 34,47]` |
| **1.000 WS** | **`1000 / 1000`** | `0` | **`100%`** | `2008,9` `[1931,3 .. 2081,3]` | `219,54` `[214,49 .. 223,58]` | **`328,08`** `[319,26 .. 333,63]` | `343,68` `[337,72 .. 361,25]` | `7,97` `[7,06 .. 8,61]` | `387,6` `[387,6 .. 387,8]` | `94,2%` `[92,2 .. 98,0]` | `40,14` `[26,82 .. 40,50]` |

- **Bộ nhớ tiến trình Driver:** RSS đỉnh `352,4 MiB` tại mốc giữ 1.000 socket đồng thời.
- **Độ ổn định Pull Presence (`GET /presence`):** `p95` giữ phẳng trong khoảng **`7,81 – 11,59 ms`** từ `100` lên `1.000` WS đang mở trong kênh `5.000` thành viên (nhờ đọc Redis ZSET `ZCARD` + `ZRANGE 0 49` và `channels.member_count` với `O(1)` SQL, không quét bảng thành viên và không phát bão `presence.update`).

---

## 3. Phân tích Điểm Nghẽn Thật Quan sát được

1. **Mốc `500 WS` (`NFR-03`) & `800 WS` đạt toàn phần:**
   - Mở `500 / 500` và `800 / 800` kết nối thật với `0%` rớt gói (`100%` delivery ratio), độ trễ WS đầu-cuối `p95` lần lượt **`174,32 ms`** và **`243,78 ms`** (vẫn nằm dưới ngưỡng `< 300 ms`).
2. **Điểm gãy (Latency Knee) thực tế nằm giữa `800` và `1.000` WS trên 1 Gateway node đơn lẻ:**
   - Tại **`1.000` WS**, tỷ lệ nhận vẫn đạt `100%` (`60.000/60.000` gói/lần chạy), nhưng **WS E2E `p95` vọt lên `328,08 ms`** (vượt ngưỡng `300 ms`), và `p99` đạt `343,68 ms`.
   - **Nguyên nhân thật từ telemetry (không phải đoán):**
     - **Nút thắt chính là CPU đơn luồng Node.js Event Loop (`gwCpuPercent = 92,2%–98,0%`, `eventLoopP95 = 40,14 ms`, `eventLoopMax = 145–160,7 ms`)**: trong phép đo này, Server chạy chung 1 event loop cho API + Outbox Worker + 1 Gateway, và hàm `sendSocketEnvelope` đang tuần tự gọi `JSON.stringify` + `crypto.randomUUID()` cho từng trong số 1.000 kết nối trên mỗi tin nhắn (`60 × 1.000 = 60.000` lần cấp phát JSON/UUID mỗi vòng).
     - **KHÔNG phải nghẽn RAM:** Server RSS tối đa mới **`387,8 MiB`** (trên tổng `16 GiB` RAM máy).
     - **KHÔNG phải nghẽn File Descriptor:** macOS có `ulimit -n = 1.048.575`, 1.000 socket không tiệm cận trần FD.
     - **KHÔNG phải nghẽn PostgreSQL / Redis `O(1)`:** `GET /presence` vẫn chỉ mất `7,97 ms` (`p95`) ở mốc `1.000` WS.

---

## 4. Phạm vi CHƯA ĐO & Giả thuyết / Cách Kiểm chứng Ở GĐ6

> [!IMPORTANT]
> Tuân thủ quy tắc trung thực tuyệt đối: không ngoại suy số liệu cho các quy mô chưa chạy thật ở GĐ3c.

| Hạng mục chưa đo | Trạng thái | Giả thuyết kỹ thuật | Cách kiểm chứng ở GĐ6 |
|---|---|---|---|
| **Scale ngang ≥ 2 Gateway + Nginx/HAProxy (`ha` profile) & mốc > 1.000 → 2.500+ WS** | **CHƯA CHẠY** | Tách API, Outbox Worker, và 2–4 Gateway container riêng biệt (cùng tối ưu dùng chung chuỗi JSON frame theo tin khi broadcast) sẽ hạ CPU mỗi Gateway và đưa ngưỡng `p95 < 300 ms` vượt quá `1.000` WS đồng thời. | Chạy cụm Docker Compose `ha` với ≥ 2 node Gateway (hoặc máy tải k6 riêng ngoài laptop) tại GĐ6 và ghi lại bảng đo mới. |
| **Tải hỗn hợp dài hạn (soạn thảo Yjs CRDT + Chat + Search cùng lúc trong ≥ 10 phút)** | **CHƯA CHẠY** | Cần đo thêm áp lực GC, compaction Yjs và Meilisearch index lag khi đồng thời nhiều workspace hoạt động. | Thực hiện kịch bản k6 hỗn hợp GĐ6 (`NFR-01/03`) trên môi trường full stack trước bàn giao. |
