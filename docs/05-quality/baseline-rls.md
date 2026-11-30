# Baseline Đo Chi phí RLS & Ghi DB Đa Cỡ Kênh — NexusHub (GĐ2a)

**Người thực hiện:** `[VAI: Backend Engineer]`, `[VAI: QA Engineer]`  
**Ngày đo:** 2026-11-27  
**Trạng thái:** **ĐÃ CHẠY CỤC BỘ** trên PostgreSQL Docker (`nexushub_pg`, `postgres:16-alpine`) sau khi áp dụng đầy đủ migrations `0001`–`0003`.  
**Mã nguồn kịch bản đo:** [scripts/run-baseline-rls.ts](../../scripts/run-baseline-rls.ts)

---

## 1. Mục tiêu & So sánh với `SPIKE-01`

Trong GĐ1 ([spike-report.md](./spike-report.md) §1.3), `SPIKE-01` chạy bằng role mặc định chưa bật `FORCE ROW LEVEL SECURITY`, chưa gọi `SET LOCAL app.workspace_id`, và chưa kiểm tra tư cách thành viên người gửi (`channel_members`).  
Ở GĐ2a, phép đo **Baseline RLS Đa Cỡ Kênh** kiểm tra chi phí transaction ghi tin nhắn chuẩn sản phẩm qua `withTenantTx` bằng role **`app_rls_user`** (`NOBYPASSRLS` + `FORCE ROW LEVEL SECURITY`) qua đúng **3 mốc kích thước kênh của `NFR-03`: `50`, `500` và `5.000` thành viên** (`300` vòng đo mỗi cỡ sau `20` vòng warmup).

Mỗi lần ghi (`baseline-rls-multiscale`) thực hiện tuần tự **7 câu lệnh SQL** trong 1 transaction:
1. `BEGIN`
2. `SELECT set_config('app.workspace_id', $1, true)`
3. `SELECT user_id FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3`
4. `UPDATE channel_sequences SET last_seq = last_seq + 1 WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq`
5. `INSERT INTO messages (id, workspace_id, channel_id, seq, client_message_id, sender_id, content) VALUES (...)`
6. `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload, trace_id) VALUES (...)` *(payload mỏng chỉ gồm `channelId`, `messageId`, `seq`)*
7. `COMMIT`

---

## 2. Cấu hình Máy & Phiên bản Môi trường Thực tế

- **Hệ điều hành:** macOS Darwin `24.6.0` (`x86_64`)
- **CPU:** `Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz` (16 logical CPUs)
- **RAM:** `16 GiB`
- **Runtime:** Node.js `v24.16.0`, pnpm `12.9.1`
- **Database:** PostgreSQL `16.15` (`postgres:16-alpine`, container `nexushub_pg` trên `127.0.0.1:5436`)

---

## 3. Lệnh Đã Chạy & Kết quả Đo Thật (**CHẠY CỤC BỘ**)

- **Lệnh thực thi:**
  ```bash
  pnpm db:migrate && node --experimental-strip-types scripts/run-baseline-rls.ts
  ```
- **Bảng tổng hợp kết quả theo cỡ kênh (`20` warmup + `300` vòng đo mỗi cỡ):**

| Cỡ kênh (`channel_members`) | Số vòng đo | Số câu SQL / tin | `Actual Rows` (`EXPLAIN ANALYZE` top plan) | `p50` (ms) | `p95` (ms) | `p99` (ms) | `min` (ms) | `max` (ms) |
|---|---|---|---|---|---|---|---|---|
| **50 thành viên** | `300` | **`7`** | `1` (`Result` bọc kiểm tra `FORCE RLS`) | `5.586` | `7.521` | `10.436` | `4.065` | `13.059` |
| **500 thành viên** | `300` | **`7`** | `1` (`Result` bọc kiểm tra `FORCE RLS`) | `5.201` | `8.084` | `9.837` | `3.887` | `11.299` |
| **5.000 thành viên** | `300` | **`7`** | `1` (`Result` bọc kiểm tra `FORCE RLS`) | `5.044` | `7.126` | `8.523` | `3.934` | `11.903` |

- **Đầu ra JSON nguyên văn:**
  ```json
  {
    "benchmark": "baseline-rls-multiscale",
    "dbRole": "app_rls_user",
    "forceRlsEnabled": true,
    "o1StatementInvariant": true,
    "results": [
      {
        "memberCount": 50,
        "iterations": 300,
        "warmup": 20,
        "sqlStatementsPerWrite": 7,
        "memberCheckPlanNode": "Result",
        "memberCheckActualRows": 1,
        "latencyMs": { "p50": 5.586, "p95": 7.521, "p99": 10.436, "min": 4.065, "max": 13.059 }
      },
      {
        "memberCount": 500,
        "iterations": 300,
        "warmup": 20,
        "sqlStatementsPerWrite": 7,
        "memberCheckPlanNode": "Result",
        "memberCheckActualRows": 1,
        "latencyMs": { "p50": 5.201, "p95": 8.084, "p99": 9.837, "min": 3.887, "max": 11.299 }
      },
      {
        "memberCount": 5000,
        "iterations": 300,
        "warmup": 20,
        "sqlStatementsPerWrite": 7,
        "memberCheckPlanNode": "Result",
        "memberCheckActualRows": 1,
        "latencyMs": { "p50": 5.044, "p95": 7.126, "p99": 8.523, "min": 3.934, "max": 11.903 }
      }
    ]
  }
  ```

---

## 4. Kết luận về Bất biến `O(1)` của `NFR-03` & Phạm vi Kiểm chứng

1. **Có giữ bất biến `O(1)` của `NFR-03` hay không?** **CÓ — ĐÃ GIỮ VỮNG BẤT BIẾN `O(1)` Ở TẦNG DATABASE.**
   - Số câu lệnh SQL mỗi tin nhắn **bằng nhau tuyệt đối (`7 = 7 = 7`, `o1StatementInvariant = true`)** dù kích thước kênh tăng gấp 100 lần từ `50` lên `5.000` thành viên.
   - Lệnh kiểm tra thành viên dưới `FORCE ROW LEVEL SECURITY` chỉ đọc **`1` dòng** (`Actual Rows = 1`, tra trực tiếp theo khoá chính `(workspace_id, channel_id, user_id)` thay vì quét bảng), nên độ trễ `p50`/`p95`/`p99` không tăng theo số thành viên (`p50 = 5.044 ms` ở `5.000` thành viên vs `5.586 ms` ở `50`).
2. **Phạm vi chưa kiểm chứng trong GĐ2a (thuộc GĐ3 / GĐ6):**
   - Phép đo này chạy đơn luồng nối tiếp để cô lập chi phí RLS đa cỡ kênh; chưa kiểm thử tranh chấp row-lock nhiều senders đồng thời (`RSK-018`) và chưa đo phần phát WebSocket `>= 500` kết nối đồng thời bằng k6 trên Gateway (`NFR-03` phần WS).

---

## 5. Bổ sung Đo GĐ3b — Bất biến `O(1)` Trên Toàn Bộ Nghiệp vụ Chat Cộng tác (`100` vòng/cỡ)

- **Lệnh thực thi:** `node --experimental-strip-types scripts/run-benchmark-gd3b.ts` (`app_rls_user` + `FORCE RLS` + `SET LOCAL` qua `ChatService` thật trên cùng máy i9-9880H, 16 GiB RAM, Node `v24.16.0`, PostgreSQL `16.15`).
- **Kết quả SQL Statements per Operation (`50 / 500 / 5.000` thành viên — `o1Invariant = true`):**

| Thao tác | `50` TV (SQL) | `500` TV (SQL) | `5.000` TV (SQL) | Độ trễ `p50 / p95` tại `5.000` TV (ms) |
|---|---|---|---|---|
| `sendMessage` (single-CTE) | `6` | `6` | `6` | `7.729 / 15.555` |
| `sendThreadReply` (single-CTE) | `7` | `7` | `7` | — |
| `editMessage` | `10` | `10` | `10` | `10.931 / 23.362` |
| `addReaction` | `7` | `7` | `7` | `8.474 / 15.53` |
| `removeReaction` | `7` | `7` | `7` | — |
| `deleteMessage` | `8` | `8` | `8` | — |
| `markChannelRead` | `6` | `6` | `6` | — |
| `getUnreadSummary` | `4` | `4` | `4` | — |

- **Xác nhận phân rã đúng `6` câu SQL mỗi tin `sendMessage` (kiểm chứng trực tiếp tại `Pool.connect` trên kênh `5.000` TV ở `large-channel-gd3c.test.ts`):**
  1. `BEGIN`
  2. `SELECT set_config('app.workspace_id', $1, true)`
  3. `SELECT cm.role, (g.resource_id IS NOT NULL) AS has_guest_grant FROM channel_members cm LEFT JOIN guest_resource_grants g ...` *(kiểm tra tư cách thành viên + quyền Guest)*
  4. `SELECT message_id, seq::text AS seq, created_at FROM message_idempotency_keys ...` *(kiểm tra trùng `client_message_id` trước khi khoá sequence)*
  5. **Single-CTE nguyên tử:** `WITH seq_update AS (UPDATE channel_sequences ...), idem_insert AS (INSERT INTO message_idempotency_keys ...), msg_insert AS (INSERT INTO messages ...), outbox_insert AS (INSERT INTO outbox_events ...)` *(cấp `seq` + lưu idempotency + lưu tin + ghi outbox trong 1 round-trip SQL)*
  6. `COMMIT`

---

## 6. Bổ sung Đo Lặp Kênh Nóng Full-Stack (`5` vòng/cấu hình — GĐ3c Bước 0)

- **Lệnh thực thi:** `node --experimental-strip-types scripts/run-benchmark-hot-channel.ts`
- **Công cụ sinh tải & topo chạy chung:** 20 async `fetch` loops trong Node.js chạy chung 1 tiến trình với API (`NestJS/Fastify`), Outbox Relay Worker (`poll = 40 ms`), và WS Gateway (`hydrateBatch = 15 ms`) trên cùng máy macOS (`Intel i9-9880H`, `16 GiB RAM`, Node `v24.16.0`) cùng PostgreSQL `16.15` + Redis `7` Docker. Chi phí context-switch event loop và gom lô nội bộ làm tăng độ trễ post-ACK.
- **Kết quả đo (`5` vòng lặp mỗi cấu hình — trung vị `[min .. max]`):**

| Cấu hình Rate Limit | Lý do cấu hình | Accepted / 429 | Thông lượng (`msg/s`) | HTTP ACK `p50 / p95 / p99` (ms) | WS E2E `p50 / p95 / p99` (ms) | Post-ACK `p50 / p95` (ms) |
|---|---|---|---|---|---|---|
| **Tắt trần burst** (`MAX=100000`, `WIN=5s`) | Cô lập trần khoá dòng `channel_sequences` với 20 senders × 100 tin/vòng | `2000 / 0` | **`283,81`** `[246,70 .. 289,21]` | `50,16` `[48,52..54,18]` / `177,69` `[172,62..200,58]` / `260,30` `[256,21..336,17]` | `152,00` `[150,37..167,70]` / `285,27` `[276,82..327,82]` / `373,44` `[365,42..442,29]` | `89,05` `[83,19..101,64]` / `145,90` `[145,08..163,54]` |
| **Bật rate limit chuẩn** (`MAX=10`, `WIN=5s`) | Kiểm chứng chặn burst 20 senders × 25 lượt/vòng tại Redis trước khi chạm DB | `200 / 300` (`min=max`) | **`208,94`** `[168,91 .. 217,36]` | `50,83` `[43,46..55,25]` / `169,80` `[147,11..232,42]` / `270,60` `[185,86..403,64]` (`429`: `16,28 / 23,75 ms`) | `156,98` `[139,87..197,51]` / `273,10` `[250,07..378,65]` / `393,68` `[298,09..543,73]` | `94,79` `[73,01..138,40]` / `167,07` `[151,03..180,89]` |

- **Kết luận trung thực về WS E2E:** Dù single-CTE giúp ACK giảm rõ rệt (`82,57 -> 50,16 ms`), độ trễ WS E2E (`114 -> 158 ms` ở đơn vòng GĐ3b, `152,00 ms` trung vị 5 vòng) **không** cải thiện tương ứng vì chặng **Post-ACK Delivery** (`~89 ms` ở `p50`) nằm ở Outbox Worker polling (`40 ms`) + Gateway hydrate batch (`15 ms`) + Internal API round-trip và tranh chấp 1 event loop khi chạy gộp tiến trình. Rate limit `10 tin/5s` chặn chính xác `300/500` lượt vượt ngưỡng với `429` phản hồi ở `16,28 ms` (`p50`) mà không làm tăng tải khoá DB.

---

## 7. Bổ sung Đo Bão Join/Leave Song song (`250` thao tác) Cho `member_count` (Vá GĐ3c Bước 0.3)

- **Bối cảnh:** Khi trigger `0013` cập nhật trực tiếp 1 dòng `channels.member_count` và `joinPublicChannel` gọi `SELECT count(*) FROM channel_members`, bão `250` thao tác đồng thời (`150` `POST /join` + `100` `DELETE /members/:uid`) trên kênh `3.000` thành viên gặp tranh chấp khoá hàng trên dòng `channels.id`.
- **Giải pháp thử nghiệm ([0014_channel_member_buckets.sql](../../packages/db/migrations/0014_channel_member_buckets.sql)):** Tách đếm thành viên sang **16 bucket độc lập** `channel_member_buckets(workspace_id, channel_id, bucket 0..15)` (bật `ENABLE + FORCE RLS`) phân bố theo `(abs(hashtext(user_id::text)) % 16)` kèm `ORDER BY` cố định để triệt tiêu deadlock khi cập nhật nhiều bucket, và bỏ `COUNT(*)` trên `channel_members`.
- **Kết quả đo (`tests/integration/large-channel-gd3c.test.ts` — 250 ops song song, 0 deadlock, sai lệch đếm `= 0` (`3151 == 3151`)):**

| Phương án | Deadlocks / Lỗi | Sai lệch `member_count` | `p50` (ms) | `p95` (ms) | `max` (ms) |
|---|---|---|---|---|---|
| **Trước (`0013` — 1 dòng `channels` + `COUNT(*)`)** | `0` | `0` | `464,3` | `908,6` | `973,4` |
| **Sau (`0014` — 16 bucket RLS + `SUM` O(1))** | `0` | `0` | **`275,4` (`-40,7%`)** | **`429,8` (`-52,7%`)** | **`438,7` (`-54,9%`)** |
