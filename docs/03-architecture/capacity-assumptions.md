# Giả định Công suất & Mô hình Tài nguyên (Capacity Assumptions) — NexusHub

**Phiên bản:** 1.1.0 (Cập nhật sau Review độc lập GĐ1: Bổ sung tổng RAM toàn stack & Docker Compose profiles)  
**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [PRD.md](../00-vision/PRD.md), [SRS.md](../01-requirements/SRS.md), [risk-register.md](../08-project/risk-register.md)

> **TUYÊN BỐ TRUNG THỰC BẮT BUỘC:**  
> Mọi con số dưới đây là **GIẢ ĐỊNH TÍNH TOÁN LÝ THUYẾT** cho Phương án `b` (tối đa 5.000 thành viên/workspace & kênh). **CHƯA CHẠY** bất kỳ phép đo tải k6 nào ở GĐ1. Kết quả đo thật ở GĐ6 sẽ ghi **bắt buộc kèm cấu hình CPU/RAM/OS máy chạy test** trong `docs/05-quality/load-test-report.md`.

---

## 1. Tách bạch Bất biến Độc lập Máy vs Chỉ số Gắn Phần cứng

| Hạng mục | Thuộc tính / Mục tiêu | Cách kiểm chứng |
|---|---|---|
| **Quy mô thiết kế Workspace & Kênh** | Tối đa **5.000 thành viên** / Workspace & Kênh | DB seed đủ 5.000 user & 5.000 `channel_members` trong kênh test |
| **Bất biến O(1) Fan-out (`NFR-03`)** | Số SQL queries trên mỗi tin nhắn mới ≤ 4 queries, **0 dòng quét từ `channel_members`** bất kể kênh 10 hay 5.000 thành viên | Đếm SQL queries bằng PG logger / `pg_stat_statements` (độc lập máy!) |
| **Sức chứa WS đồng thời** | Mục tiêu thiết kế: 1.500–2.500 WS/workspace (Production). Mức test bắt buộc GĐ6: **≥ 500 WS connections đồng thời** (không dùng ngưỡng tuỳ ý) | Chạy k6 trên Docker Compose (2 Gateway) và báo cáo **cùng CPU/RAM/`ulimit -n` thực tế** |
| **Độ trễ (`NFR-01`)** | Bất biến nội bộ (`outbox_relay_ms` p95 < 50ms, `db_write_ms` p95 < 30ms); đầu-cuối mục tiêu p95 < 300ms | Histogram Prometheus + k6 timestamp (ghi rõ nếu chạy chung 1 máy bị tranh chấp CPU) |
| **SLO Sẵn sàng (`NFR-07`)** | **99.9%** là *mục tiêu thiết kế production* (≥ 2 node, không đo trong test ngắn). Game Day đo thời gian reconnect ≤ 15s & 0 mất tin | Tắt 1 Gateway (`SIGKILL`) & restart Redis ở GĐ6 |

---

## 2. Ước tính Tổng Tài nguyên Stack trên Máy Dev (`F-14`)

Để tránh máy dev **16 GB RAM** bị swap làm méo số đo hiệu năng, `docker-compose.yml` ở GĐ2 sẽ chia theo **Docker Compose Profiles**:

| Nhóm Service | Profile | RAM giả định (Idle → Tải test) | Ghi chú |
|---|---|---|---|
| **Core Stack (`default`):** PG 16 + Redis 7 + Meilisearch + MinIO + API + 1 Gateway + Worker + Next.js | mặc định | ~1.5 GB → ~3.0 GB | Dùng để code & chạy integration test hằng ngày |
| **Multi-GW / Load Profile (`ha`):** thêm Gateway #2 + Nginx/HAProxy | `ha` | +200–400 MB | Dùng cho `SPIKE-01`, `SPIKE-02`, Game Day |
| **Observability Profile (`obs`):** OTel Collector + Prometheus + Grafana | `obs` | +600 MB – 1.2 GB | Bật khi kiểm tra metrics/traces & chạy k6 |
| **Optional Dev Tools (`dev-tools`):** Mailpit, Mock OIDC (GĐ6) | `dev-tools` | +150–300 MB | Chỉ bật khi test email/SSO |
| **Tổng toàn bộ khi chạy full test tải + k6** | all | **~3.5 GB – 5.5 GB RAM** (chưa tính OS + IDE + Chrome) | Khuyến nghị tắt bớt tab trình duyệt/IDE nặng khi chạy k6 hoặc chạy trên máy ≥ 16 GB RAM (tốt nhất 32 GB) |

---

## 3. Tính toán Lưu trữ & Bộ nhớ (Giả định 5.000 nhân sự / 1 năm)

- **PostgreSQL Chat:** 5.000 user × 30 tin/ngày × 250 ngày = 37,5 triệu tin/năm (~3,1 triệu tin/tháng; ~3,5 GB/tháng cả index). Phân vùng theo tháng giữ mỗi partition nhỏ gọn trong RAM.
- **`message_idempotency_keys` (TTL 30 ngày — Migration `0010`):**
  - Mỗi dòng gồm 5 UUID (`workspace_id`, `channel_id`, `sender_id`, `client_message_id`, `message_id` = 80 B) + `seq` (8 B) + `created_at` (8 B) + header tuple PostgreSQL (~24 B) + chi phí PK 4 cột & index `idx_msg_idempotency_created_at` (~100–140 B) ≈ **~220–260 B/dòng**.
  - Với 150.000 tin/ngày (5.000 user × 30 tin/ngày): dung lượng phát sinh hằng ngày khoảng **`~33–39 MB/ngày`**.
  - Job worker hằng ngày gọi `cleanup_expired_idempotency_keys(30, 5000)` giữ tổng kích thước ổn định ở mức steady-state **~1,0–1,2 GB** (`30 ngày`) thay vì phình vô hạn (`~9,8 GB/năm`).
- **PostgreSQL Yjs Updates:** Debounce 400 ms giúp giảm số dòng `doc_yjs_updates` đi ~5–15 lần so với ghi từng phím gõ (ước tính lý thuyết), kết hợp Compaction Worker giữ kích thước tài liệu ổn định.
- **Meilisearch:** Với dataset test 50.000–200.000 bản ghi, LMDB tiêu thụ ~200–600 MB RAM (phù hợp máy dev 16 GB).

---

## 4. Trạng thái Kiểm chứng

| Giả định | Trạng thái |
|---|---|
| Bất biến O(1) query/message & p95 Store-First + Outbox Relay | **ĐÃ CHẠY** (`SPIKE-01` & Full-stack GĐ3a/GĐ3b/GĐ3c: `O(1)` 6 SQL ở 50/500/5.000 thành viên; kênh nóng 5 vòng: `283,81 msg/s`, ACK `p95 = 177,69 ms`) |
| Đa mốc WS kênh lớn 5.000 TV (`100 / 300 / 500 / 800 / 1.000` WS đồng thời, mỗi mốc 3 vòng) | **ĐÃ CHẠY (GĐ3c)** | Đạt `500/500` WS (`p95 = 174,32 ms < 300 ms`, Server RSS `312,9 MiB`) và `800/800` WS (`p95 = 243,78 ms`). Tại `1.000/1.000` WS đơn node, `p95 = 328,08 ms` do bão hoà 1 core Event Loop CPU (`94,2%–98%`); chi tiết tại [load-test-report.md](../05-quality/load-test-report.md) |
| Multi-Gateway ngang ≥ 2 node (`ha` profile) & > 1.000 WS (`k6` ngoài laptop) | **CHƯA CHẠY** | Dành cho GĐ6 (`docker-compose` `ha` + k6) để kiểm chứng scale ngang vượt ngưỡng 1 core node đơn |
| Debounce 400ms Yjs + Compaction an toàn qua 2 Gateway | **CHƯA CHẠY** (`SPIKE-02` / GĐ4) |
| Meilisearch `đ→d` & 500 `acl_tokens` p95 < 100ms | **CHƯA CHẠY** (`SPIKE-03` / GĐ5) |
| Tổng RAM thực tế Docker Compose full profile trên máy dev | **CHƯA CHẠY** (GĐ6) |
