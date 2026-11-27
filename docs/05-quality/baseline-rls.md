# Baseline Đo Chi phí RLS & Ghi DB — NexusHub (GĐ2a)

**Người thực hiện:** `[VAI: Backend Engineer]`, `[VAI: QA Engineer]`  
**Ngày đo:** 2026-11-27  
**Trạng thái:** **ĐÃ CHẠY THẬT** trên PostgreSQL Docker (`nexushub_pg`, `postgres:16-alpine`) sau migration `0001_roles_and_core.sql`.  
**Mã nguồn kịch bản đo:** [scripts/run-baseline-rls.ts](../../scripts/run-baseline-rls.ts)

---

## 1. Mục tiêu & So sánh với `SPIKE-01`

Trong GĐ1 ([spike-report.md](./spike-report.md) §1.3), `SPIKE-01` chạy bằng role mặc định chưa bật `FORCE ROW LEVEL SECURITY`, chưa gọi `SET LOCAL app.workspace_id`, và chưa kiểm tra tư cách thành viên người gửi (`channel_members`).  
Ở GĐ2a, phép đo **Baseline RLS** cô lập và đo trực tiếp chi phí một transaction ghi tin nhắn chuẩn sản phẩm qua `withTenantTx` bằng role **`app_rls_user`** (`NOBYPASSRLS` + `FORCE ROW LEVEL SECURITY`).

Mỗi lần ghi (`baseline-rls-write`) thực hiện tuần tự **7 câu lệnh SQL** trong 1 transaction:
1. `BEGIN`
2. `SELECT set_config('app.workspace_id', $1, true)`
3. `SELECT 1 FROM channel_members WHERE workspace_id = $1 AND channel_id = $2 AND user_id = $3 LIMIT 1`
4. `UPDATE channel_sequences SET last_seq = last_seq + 1 WHERE channel_id = $1 AND workspace_id = $2 RETURNING last_seq`
5. `INSERT INTO messages (id, workspace_id, channel_id, seq, sender_id, content) VALUES (...)`
6. `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload) VALUES (...)`
7. `COMMIT`

---

## 2. Cấu hình Máy & Phiên bản Môi trường Thực tế

- **Hệ điều hành:** macOS Darwin `24.6.0` (`x86_64`)
- **CPU:** `Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz` (16 logical CPUs)
- **RAM:** `16 GiB`
- **Runtime:** Node.js `v24.16.0`, pnpm `12.9.1`
- **Database:** PostgreSQL `16.15` (`postgres:16-alpine`, container `nexushub_pg` trên `127.0.0.1:5436`)

---

## 3. Lệnh Đã Chạy & Kết quả Đo Thật (**ĐÃ CHẠY**)

- **Lệnh thực thi:**
  ```bash
  pnpm db:migrate && node --experimental-strip-types scripts/run-baseline-rls.ts
  ```
- **Số lần lặp:** `20` lần warmup + **`300` lần đo chính thức** (`iterations = 300`).
- **Đầu ra JSON nguyên văn:**
  ```json
  {
    "benchmark": "baseline-rls-write",
    "dbRole": "app_rls_user",
    "forceRlsEnabled": true,
    "iterations": 300,
    "warmup": 20,
    "sqlStatementsPerWrite": 7,
    "latencyMs": {
      "p50": 3.272,
      "p95": 4.732,
      "p99": 6.549,
      "min": 2.836,
      "max": 10.159
    }
  }
  ```

---

## 4. Nhận xét & Phạm vi Kiểm chứng

1. **Chi phí `FORCE RLS` + `SET LOCAL` + Membership check ở đường ghi đơn là rất nhỏ (`p50 = 3.272 ms`, `p95 = 4.732 ms`, `p99 = 6.549 ms`):** Dù bật đầy đủ `FORCE ROW LEVEL SECURITY` trên cả `channel_members`, `channel_sequences`, `messages` (partitioned) và `outbox_events`, transaction ghi chỉ mất dưới ~7 ms ở phân vị 99 trên máy phát triển.
2. **Phạm vi chưa kiểm chứng trong GĐ2a:** Phép đo này chạy đơn luồng nối tiếp (`1` writer, `1` kênh mẫu) để lập **đường cơ sở RLS**, chưa tái tạo tranh chấp ghi đồng thời 20 senders (`RSK-018`) và chưa chạy kiểm chứng bất biến `O(1)` trên 3 cỡ kênh `50 / 500 / 5.000` (`NFR-03`) — phần đó thuộc phạm vi kiểm thử tích hợp Chat ở GĐ3.
