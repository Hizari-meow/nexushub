# Sổ tay Vận hành Sự cố (Operations Runbook) — NexusHub

**Phạm vi:** Vận hành cụm NexusHub Production chạy bằng `docker-compose.prod.yml` trên 1 máy chủ Linux (không phụ thuộc nhà cung cấp cloud cụ thể).

---

## 0. Lệnh Kiểm tra Sức khoẻ Nhanh (Triage 60 giây)

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production ps
docker compose -f docker-compose.prod.yml --env-file .env.production logs --tail=80 api gateway worker caddy
```

---

## 1. Dịch vụ Không Lên Hoặc Báo Unhealthy (`/readyz` = 503)

- **Triệu chứng:** Container khởi động lại liên tục (`Restarting`), `caddy` trả `502`, hoặc `/readyz` trả `503`.
- **Nguyên nhân hay gặp:**
  1. Thiếu biến môi trường bảo mật hoặc còn giữ mật khẩu mẫu dev (`assertProductionSecurityConfig` chặn ngay khi khởi động).
  2. Chưa chạy bước `migrate` hoặc `nexushub_schema_owner` chưa đổi mật khẩu khớp `.env.production`.
  3. PostgreSQL hoặc Redis chưa sẵn sàng/sai `REDIS_PASSWORD`.
- **Xử lý từng bước:**
  1. Xem log dịch vụ lỗi: `docker compose -f docker-compose.prod.yml logs --tail=100 <service>` (tìm `SECURITY CONFIG ERROR` hoặc lỗi `FATAL: password authentication failed`).
  2. Nếu PostgreSQL mới tạo nhưng role runtime có mật khẩu lệch `.env.production`: chạy lại bước migration bootstrap có truyền đủ `PG_OWNER_PASS`:
     ```bash
     docker compose -f docker-compose.prod.yml --env-file .env.production run --rm migrate
     ```
  3. Khởi động lại dịch vụ sau khi sửa `.env.production`:
     ```bash
     docker compose -f docker-compose.prod.yml --env-file .env.production up -d --force-recreate api gateway worker web
     ```

---

## 2. Đĩa Database Đầy Hoặc Bảng Phình To

- **Triệu chứng:** PostgreSQL ghi lỗi `No space left on device` hoặc chuyển sang chỉ đọc, `api` trả `500`, `worker` báo lỗi ghi outbox/compaction.
- **Kiểm tra nhanh:**
  ```bash
  df -h
  docker compose -f docker-compose.prod.yml exec postgres psql -U "$PG_OWNER_USER" -d "$PG_DB" -c "\dt+ *" -c "SELECT pg_size_pretty(pg_database_size('$PG_DB'));"
  ```
- **Xử lý khẩn cấp:**
  1. Dọn ảnh Docker cũ và bản backup quá hạn ngoài Retention:
     ```bash
     docker image prune -f
     find /var/backups/nexushub -type f -mtime +14 -delete
     ```
  2. Kiểm tra backlog bảng `doc_yjs_updates` (Worker nén tự động nếu lag `>= 1.000` updates) và `outbox_events` / `message_idempotency_keys`: đảm bảo `worker` đang chạy (`UP`) để `cleanupExpiredIdempotencyKeys` & `doc-compactor` giải phóng hàng chờ; nếu cần khẩn, mở rộng volume đĩa host trước khi chạy `VACUUM` trên bảng không bị lock lâu.

---

## 3. Redis Mất Kết nối Hoặc Restart

- **Triệu chứng:** `api` log `"Redis rate limiter unavailable; falling back to stricter bounded in-memory limits"`; Realtime Chat/Yjs tạm gián đoạn; `/readyz` trả `503`.
- **Ảnh hưởng thiết kế:**
  - `RateLimitService` tự động lùi sang bộ đếm RAM nội tiến trình siết chặt 50% (tối thiểu `3`), **không mở toang auth/chat**.
  - Lưu trữ thật PostgreSQL không mất tin nhắn hoặc Yjs update đã flush.
- **Xử lý:**
  1. Kiểm tra container Redis (`OOM` hay lỗi volume `/data`):
     ```bash
     docker compose -f docker-compose.prod.yml logs --tail=100 redis
     docker compose -f docker-compose.prod.yml up -d redis
     ```
  2. Ngay khi Redis `PONG` trở lại (`ready` event), **Gateway tự động subscribe lại toàn bộ topic và gọi `revalidateSubscribedChannels()` + `yjsDocs.revalidateAllPeers()` + phát `seq-snapshot`**, nên client vừa giữ quyền hợp lệ tự đồng bộ tiếp còn phiên bị gỡ quyền trong lúc Redis đứt sẽ bị cắt ngay (`4003`).

---

## 4. Gateway Restart / Drain Kết nối WebSocket

- **Triệu chứng:** Cần nâng cấp Gateway hoặc số `nexushub_gateway_slow_consumer_disconnects_total` tăng cao.
- **Cơ chế an toàn sẵn có:**
  - Khi nhận `SIGTERM`, Gateway gửi `ws.reconnect_hint` (`GATEWAY_SHUTDOWN`), chờ flush buffer Yjs còn treo xuống API/DB trước khi đóng process.
  - Phía trình duyệt (`WebSocketProvider` / `Chat` client) nên kết nối lại kèm jitter để tránh bão handshake cùng millisecond.
- **Thao tác nâng cấp sạch:**
  ```bash
  docker compose -f docker-compose.prod.yml --env-file .env.production up -d --no-deps --build gateway
  ```
  Sau khi lên lại, kiểm tra `docker compose -f docker-compose.prod.yml logs --tail=50 gateway` xác nhận `NexusHub Realtime Gateway started`.

---

## 5. Khôi phục Database Từ Bản Sao lưu (`pg_dump`)

- **Bước 1 — Dừng tầng ghi ứng dụng để tránh ghi lệch lúc khôi phục:**
  ```bash
  docker compose -f docker-compose.prod.yml stop api gateway worker web
  ```
- **Bước 2 — Kiểm tra checksum `.sha256` và khôi phục sang DB sạch dưới quyền `nexushub_schema_owner`:**
  ```bash
  sha256sum -c /var/backups/nexushub/nexushub-<ts>.dump.sha256
  docker compose -f docker-compose.prod.yml exec -T postgres psql -U "$PG_OWNER_USER" -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS nexushub_recovery; CREATE DATABASE nexushub_recovery OWNER nexushub_schema_owner; GRANT USAGE, CREATE ON SCHEMA public TO nexushub_schema_owner;"
  docker compose -f docker-compose.prod.yml exec -T postgres pg_restore -U nexushub_schema_owner -d nexushub_recovery --no-owner --role=nexushub_schema_owner -1 < /var/backups/nexushub/nexushub-<ts>.dump
  ```
- **Bước 3 — Kiểm tra lại toàn bộ `FORCE RLS` (theo mẫu `scripts/verify-backup-restore.mjs`) rồi hoán đổi tên DB & bật lại stack:**
  ```bash
  docker compose -f docker-compose.prod.yml exec -T postgres psql -U "$PG_OWNER_USER" -d nexushub_recovery -c "SELECT col.table_name FROM information_schema.columns col JOIN pg_class cls ON cls.relname=col.table_name WHERE col.table_schema='public' AND col.column_name='workspace_id' AND NOT (cls.relrowsecurity AND cls.relforcerowsecurity);"
  # Nếu trả 0 dòng: đổi tên nexushub -> nexushub_old, nexushub_recovery -> nexushub rồi start lại stack.
  docker compose -f docker-compose.prod.yml --env-file .env.production up -d
  ```

---

## 6. Xoay Bí mật (Secret Rotation) & Thu hồi Phiên Khẩn cấp

1. **`JWT_SECRET`:** Tạo chuỗi mới bằng `openssl rand -hex 32`, cập nhật `.env.production` và recreate cả **`api` lẫn `gateway`** (`docker compose up -d --force-recreate api gateway`). Lưu ý: mọi Access Token `15 phút` hiện hành sẽ mất hiệu lực và client dùng cookie Refresh (`HttpOnly`) để lấy token mới ký bằng key mới.
2. **`INTERNAL_API_SECRET`:** Tạo chuỗi mới bằng `openssl rand -base64 32`, cập nhật `.env.production` và recreate **`api` + `gateway`** đồng bộ.
3. **Mật khẩu PostgreSQL Role (`app_rls_user`, `auth_lookup_user`, `worker_system_user`, `nexushub_schema_owner`) & `REDIS_PASSWORD`:** Chạy `ALTER ROLE ... WITH PASSWORD ...` trong PostgreSQL, cập nhật `.env.production`, và recreate service tương ứng.
4. **Thu hồi khẩn cấp 1 nhân sự nghỉ việc / mất máy:** Bấm Revoke Member trong Workspace UI hoặc gọi `POST /api/v1/workspaces/:wsId/members/:userId/revoke` — hệ thống vô hiệu hoá membership, thu hồi toàn bộ `refresh_sessions`, đánh dấu `revoked:user:*` trong Redis và bắn `ctrl:revoke` đóng WS (`4003`) + xoá cache `y-indexeddb` khi thiết bị chạm mạng lại.
