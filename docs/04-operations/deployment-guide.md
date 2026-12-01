# Hướng dẫn Triển khai & Bảo mật Môi trường — NexusHub

**Người lập:** `[VAI: Security Engineer]`, `[VAI: SRE / DevOps]`  
**Phạm vi:** Quản lý bí mật (Secrets), Phân quyền PostgreSQL khi triển khai ngoài môi trường dev (`staging` / `production`).

---

## 1. Nguyên tắc Mật khẩu & Biến Môi trường (KHÔNG Mặc định Ngoài Dev)

- **Tuyệt đối không dùng mật khẩu mặc định khi `NODE_ENV` không phải `development` hoặc `test`:**
  - Công cụ chạy migration ([packages/db/src/migrate-cli.ts](../../packages/db/src/migrate-cli.ts)) sẽ **từ chối chạy** (`throw Error`) nếu `NODE_ENV=production` hoặc `staging` mà thiếu `PG_SCHEMA_OWNER_PASS` (hoặc `DATABASE_MIGRATE_URL`). Mật khẩu mặc định `nexushub_schema_dev_pass` chỉ tồn tại trong migration khởi tạo cho Docker dev local và **bắt buộc phải xoay vòng (rotate)** ngay khi dựng DB `staging`/`production`.
  - Bắt buộc cấu hình các bí mật sau qua Secret Manager / biến môi trường hệ thống:
    - `DATABASE_MIGRATE_URL` hoặc `PG_SCHEMA_OWNER_PASS` (chạy migration `0006+` bằng `nexushub_schema_owner`, `NOSUPERUSER NOBYPASSRLS`)
    - `DATABASE_APP_URL` hoặc `PG_APP_PASS` (`app_rls_user`, chịu `FORCE RLS`)
    - `DATABASE_WORKER_URL` hoặc `PG_WORKER_PASS` (`worker_system_user`, `NOBYPASSRLS`)
    - `DATABASE_AUTH_URL` hoặc `PG_AUTH_PASS` (`auth_lookup_user`, `NOBYPASSRLS`)
    - `JWT_SECRET` (tối thiểu 32 bytes ngẫu nhiên, ví dụ `openssl rand -base64 48`)
    - `COOKIE_SECURE=true` (bắt buộc bật dưới HTTPS ở staging/production)
    - `ALLOWED_WS_ORIGINS` (danh sách domain web hợp lệ cách nhau bởi dấu phẩy, phục vụ `Origin` check chống CSWSH)

---

## 2. Quy trình Khởi tạo Database Ngoài Dev

```sql
-- Chạy một lần sau khi bootstrap 0001..0006 trên cụm staging/production để xoay vòng mật khẩu dev:
ALTER ROLE nexushub_schema_owner WITH PASSWORD '<SECRET_FROM_VAULT>';
ALTER ROLE app_rls_user          WITH PASSWORD '<SECRET_FROM_VAULT>';
ALTER ROLE worker_system_user    WITH PASSWORD '<SECRET_FROM_VAULT>';
ALTER ROLE auth_lookup_user      WITH PASSWORD '<SECRET_FROM_VAULT>';
```

Sau bước bootstrap ban đầu, tài khoản `nexushub_owner` (superuser) chỉ giữ ở kho bí mật khẩn cấp; mọi lần nâng cấp schema thường kỳ chạy bằng:

```bash
NODE_ENV=production DATABASE_MIGRATE_URL="postgres://nexushub_schema_owner:<SECRET>@<HOST>:5432/nexushub" pnpm db:migrate
```

---

## 3. Cấu hình Cookie Phiên & Bảo vệ `__Host-`

Thiết lập thực tế tại [`apps/api/src/auth/cookie.utils.ts`](../../apps/api/src/auth/cookie.utils.ts) và [`apps/web/src/lib/api-client.ts`](../../apps/web/src/lib/api-client.ts):

| Môi trường | `COOKIE_SECURE` | Cookie Refresh | Cookie CSRF | Thuộc tính áp dụng |
|---|---|---|---|---|
| **Production / Staging HTTPS** (`NODE_ENV=production` hoặc `COOKIE_SECURE=true`) | `true` | `__Host-nexushub_refresh` | `__Host-nexushub_csrf` | `Secure=true`, `SameSite=Lax`, `Path=/`, không đặt `Domain` (tuân thủ RFC 6265bis cho tiền tố `__Host-`); Refresh bật `HttpOnly=true`, CSRF `HttpOnly=false` để double-submit header `X-CSRF-Token`. |
| **Local Dev / CI E2E HTTP** (`http://127.0.0.1` / `localhost`, `COOKIE_SECURE=false`) | `false` | `nexushub_refresh` | `nexushub_csrf` | Trình duyệt từ chối cookie tiền tố `__Host-` trên kết nối HTTP thuần, nên tắt tiền tố ở local; `HttpOnly=true` cho Refresh (`Path=/api/v1/auth`), `SameSite=Lax`. |

---

## 4. Cách ly Mạng & Bảo vệ Endpoint Nội bộ (`/internal/*`)

Các endpoint `/internal/v1/*` phục vụ giao tiếp nội bộ giữa Gateway và API (`batch-range`, `messages`, `subscriptions/revalidate`, `seq-snapshot`). Lớp phòng vệ được áp dụng theo chiều sâu:

1. **Web Proxy (`apps/web`):** [`apps/web/src/app/api/v1/[...path]/route.ts`](../../apps/web/src/app/api/v1/[...path]/route.ts) chỉ forward `/api/v1/*` và từ chối `404` ngay tại lớp biên nếu path chứa phân đoạn `internal`; không chuyển tiếp header `x-internal-secret`.
2. **Public Ingress / Reverse Proxy (Bắt buộc ở Staging/Production):**
   - Cấu hình Ingress / Nginx / ALB **chặn HTTP 403/404 mọi request tới `/internal/*` từ Internet**.
   - Đặt API, Gateway, Worker, PostgreSQL, Redis trong **Private Subnet / VPC riêng**, chỉ mở cổng HTTP Ingress cho Web (`3005`) và Public API (`/api/v1/*`, `/ws/*`); traffic `/internal/*` chỉ đi qua Service DNS nội bộ hoặc mTLS mesh.
3. **Bí mật nội bộ `INTERNAL_API_SECRET` & Hướng nâng cấp GĐ6 (`RSK-027`):**
   - Ngoài `development`/`test`, `INTERNAL_API_SECRET` bắt buộc ≥ 16 ký tự và được kiểm tra bằng `crypto.timingSafeEqual`.
   - Bí mật tĩnh dài hạn không cung cấp danh tính từng service; ở GĐ6 Production Hardening cần xoay vòng định kỳ và nâng cấp lên **mTLS hoặc short-lived internal JWT** cấp bởi KMS/Workload Identity.

---

## 5. Giá trị Cấu hình Mặc định Khi Triển khai (Production Defaults)

| Thành phần | Biến môi trường / Hằng số | Giá trị Mặc định | Nơi cài đặt |
|---|---|---|---|
| **Outbox Relay Backup Poll** | `OUTBOX_BACKUP_POLL_MS` | `75 ms` (kèm kích hoạt tức thời `outbox:wakeup`), lô `batchSize = 50` | [`packages/shared/src/index.ts`](../../packages/shared/src/index.ts), [`apps/worker/src/main.ts`](../../apps/worker/src/main.ts) |
| **Gateway Hydrate Batch & Cache** | Hằng số nội bộ | Gom lô `15 ms` (tối đa `200` `seq`/request), Redis/local cache TTL `5 s` | [`apps/gateway/src/gateway-server.ts`](../../apps/gateway/src/gateway-server.ts) |
| **Chat Send Rate Limit** | `CHAT_RATE_LIMIT_MAX` / `CHAT_RATE_LIMIT_WINDOW_SEC` | **`10` tin / `5 s`** mỗi `(workspaceId, channelId, userId)` (fallback bộ nhớ siết 50%: tối thiểu `3` khi Redis lỗi) | [`apps/api/src/chat/chat.service.ts`](../../apps/api/src/chat/chat.service.ts) |
| **Login Rate Limit** | Hằng số trong `RateLimitService` | `20` lượt/`15 phút` theo IP (`10` khi Redis lỗi) + cooldown tăng dần `(emailHash, ip)` (`30s / 120s / 480s / 900s`) | [`apps/api/src/auth/rate-limit.service.ts`](../../apps/api/src/auth/rate-limit.service.ts) |
| **WS Backpressure Threshold** | `WS_MAX_BUFFERED_BYTES` / `WS_MAX_PENDING_FRAMES` | **`262.144` bytes (`256 KiB`)** hoặc (`bufferedAmount > 0` và **`>= 200` frames** đang chờ) → ngắt `4008 SLOW_CONSUMER` | [`apps/gateway/src/gateway-server.ts`](../../apps/gateway/src/gateway-server.ts) |
| **WS Heartbeat & Revalidation** | `WS_HEARTBEAT_INTERVAL_MS` / `WS_CHANNEL_REVALIDATE_INTERVAL_MS` | Heartbeat `25.000 ms`, rà quyền kênh định kỳ `30.000 ms` | [`packages/shared/src/index.ts`](../../packages/shared/src/index.ts), [`apps/gateway/src/gateway-server.ts`](../../apps/gateway/src/gateway-server.ts) |
| **Chế độ Kênh Lớn & Presence** | `LARGE_CHANNEL_THRESHOLD` / `PRESENCE_TTL_SECONDS` / `PRESENCE_DEBOUNCE_MS` | Ngưỡng `> 300` thành viên (Pull); `<= 300` thành viên dùng ZSET TTL `45 s` + Push debounce `350 ms` | [`packages/shared/src/index.ts`](../../packages/shared/src/index.ts) |
| **Yjs Frame & Doc Size Limits** | `YJS_MAX_FRAME_BYTES` / `YJS_MAX_DOC_BYTES` | Tối đa **`262.144` bytes (`256 KiB`)**/frame (`FRAME_TOO_LARGE`, đóng `4009`) và **`5.242.880` bytes (`5 MiB`)**/tài liệu (`DOC_SIZE_LIMIT_EXCEEDED`, đóng `4009`) | [`apps/gateway/src/yjs-docs.ts`](../../apps/gateway/src/yjs-docs.ts) |
| **Yjs Write & Awareness Rate Limit** | `YJS_RATE_LIMIT_MAX` / `YJS_AWARENESS_RATE_LIMIT_MAX` | Write: **`240` updates / `5 s`** (~`48/s`, từ chối bằng `RATE_LIMITED` không ngắt socket); Awareness: tối đa `4 KiB`/frame (`4009 AWARENESS_TOO_LARGE`) & **`30` frames / `5 s`** (`AWARENESS_RATE_LIMITED`) | [`apps/gateway/src/yjs-docs.ts`](../../apps/gateway/src/yjs-docs.ts) |
| **Yjs Active Rooms & Idle Eviction** | `YJS_MAX_ROOMS_PER_GATEWAY` / `YJS_ROOM_IDLE_TTL_MS` / `YJS_BATCH_DEBOUNCE_MS` | Tối đa **`1.000` phòng mở**/Gateway (vượt trả `ROOM_LIMIT_EXCEEDED`, đóng `4013`); flush DB theo lô **`400 ms`**; thu hồi phòng không hoạt động sau TTL (mặc định **`300.000 ms` (`5 phút`)**, luôn flush trước khi huỷ) | [`apps/gateway/src/yjs-docs.ts`](../../apps/gateway/src/yjs-docs.ts) |
| **Worker Yjs Compaction Triggers & Lag Alert** | `DOC_COMPACT_INTERVAL_MS` / `DOC_COMPACT_MIN_UPDATES` / `DOC_COMPACT_MIN_BYTES` / `DOC_COMPACT_LAG_WARN_*` | Chạy mỗi **`30.000 ms`**; kích hoạt gộp snapshot khi **`>= 20` updates HOẶC `>= 262.144` bytes (`256 KiB`)**; phát cảnh báo log + tăng metric `nexushub_doc_compaction_lag_warnings_total` nếu tụt hậu (`>= 1.000` updates/tài liệu, `>= 4 MiB`/tài liệu, hoặc tuổi backlog `>= 300 s`) | [`apps/worker/src/doc-compactor.ts`](../../apps/worker/src/doc-compactor.ts), [`packages/observability/src/index.ts`](../../packages/observability/src/index.ts) |
