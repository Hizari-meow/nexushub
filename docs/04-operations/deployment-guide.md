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
    - `DATABASE_SEARCH_INDEXER_URL` hoặc `PG_SEARCH_INDEXER_PASS` (`search_indexer_user`, `NOBYPASSRLS`, chỉ đọc cột chỉ mục)
    - `DATABASE_AUTH_URL` hoặc `PG_AUTH_PASS` (`auth_lookup_user`, `NOBYPASSRLS`)
    - `MEILI_MASTER_KEY` (tối thiểu 32 ký tự ngẫu nhiên — **chỉ cấp cho container `meilisearch` và bước khởi tạo `meili-init`**; `prod-env.ts` từ chối khởi động nếu biến này xuất hiện ở `api` hoặc `worker`)
    - `MEILI_SEARCH_KEY` (+ tuỳ chọn `MEILI_SEARCH_KEY_UID`, chỉ có quyền `["search"]` cấp riêng cho `api`) và `MEILI_INDEXER_KEY` (quyền ghi tài liệu chỉ mục cấp riêng cho `worker` & CLI `reindex`)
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
| **Login & Refresh Grace** | Hằng số trong `RateLimitService` / `AUTH_REFRESH_GRACE_MS` | Đăng nhập: `20` lượt/`15 phút` theo IP (`10` khi Redis lỗi) + cooldown tăng dần `(emailHash, ip)` (`30s / 120s / 480s / 900s`); **Refresh grace window đa tab:** mặc định **`3.000 ms`** (chặn tối đa `15.000 ms`, chỉ cấp khi kế nhiệm cùng scope còn active; quá cửa sổ hoặc đã xoay tiếp → thu hồi cả `token_family_id`) | [`apps/api/src/auth/rate-limit.service.ts`](../../apps/api/src/auth/rate-limit.service.ts), [`apps/api/src/auth/auth.service.ts`](../../apps/api/src/auth/auth.service.ts) |
| **WS Backpressure Threshold** | `WS_MAX_BUFFERED_BYTES` / `WS_MAX_PENDING_FRAMES` | **`262.144` bytes (`256 KiB`)** hoặc (`bufferedAmount > 0` và **`>= 200` frames** đang chờ) → ngắt `4008 SLOW_CONSUMER` | [`apps/gateway/src/gateway-server.ts`](../../apps/gateway/src/gateway-server.ts) |
| **WS Heartbeat & Revalidation** | `WS_HEARTBEAT_INTERVAL_MS` / `WS_CHANNEL_REVALIDATE_INTERVAL_MS` | Heartbeat `25.000 ms`, rà quyền kênh định kỳ `30.000 ms` | [`packages/shared/src/index.ts`](../../packages/shared/src/index.ts), [`apps/gateway/src/gateway-server.ts`](../../apps/gateway/src/gateway-server.ts) |
| **Chế độ Kênh Lớn & Presence** | `LARGE_CHANNEL_THRESHOLD` / `PRESENCE_TTL_SECONDS` / `PRESENCE_DEBOUNCE_MS` | Ngưỡng `> 300` thành viên (Pull); `<= 300` thành viên dùng ZSET TTL `45 s` + Push debounce `350 ms` | [`packages/shared/src/index.ts`](../../packages/shared/src/index.ts) |
| **Yjs Frame & Doc Size Limits** | `YJS_MAX_FRAME_BYTES` / `YJS_MAX_DOC_BYTES` | Tối đa **`262.144` bytes (`256 KiB`)**/frame (`FRAME_TOO_LARGE`, đóng `4009`) và **`5.242.880` bytes (`5 MiB`)**/tài liệu (`DOC_SIZE_LIMIT_EXCEEDED`, đóng `4009`) | [`apps/gateway/src/yjs-docs.ts`](../../apps/gateway/src/yjs-docs.ts) |
| **Yjs Write & Awareness Rate Limit** | `YJS_RATE_LIMIT_MAX` / `YJS_AWARENESS_RATE_LIMIT_MAX` | Write: **`240` updates / `5 s`** (~`48/s`, từ chối bằng `RATE_LIMITED` không ngắt socket); Awareness: tối đa `4 KiB`/frame (`4009 AWARENESS_TOO_LARGE`) & **`30` frames / `5 s`** (`AWARENESS_RATE_LIMITED`) | [`apps/gateway/src/yjs-docs.ts`](../../apps/gateway/src/yjs-docs.ts) |
| **Yjs Active Rooms & Idle Eviction** | `YJS_MAX_ROOMS_PER_GATEWAY` / `YJS_ROOM_IDLE_TTL_MS` / `YJS_BATCH_DEBOUNCE_MS` | Tối đa **`1.000` phòng mở**/Gateway (vượt trả `ROOM_LIMIT_EXCEEDED`, đóng `4013`); flush DB theo lô **`400 ms`**; thu hồi phòng không hoạt động sau TTL (mặc định **`300.000 ms` (`5 phút`)**, luôn flush trước khi huỷ) | [`apps/gateway/src/yjs-docs.ts`](../../apps/gateway/src/yjs-docs.ts) |
| **Worker Yjs Compaction Triggers & Lag Alert** | `DOC_COMPACT_INTERVAL_MS` / `DOC_COMPACT_MIN_UPDATES` / `DOC_COMPACT_MIN_BYTES` / `DOC_COMPACT_LAG_WARN_*` | Chạy mỗi **`30.000 ms`**; kích hoạt gộp snapshot khi **`>= 20` updates HOẶC `>= 262.144` bytes (`256 KiB`)**; phát cảnh báo log + tăng metric `nexushub_doc_compaction_lag_warnings_total` nếu tụt hậu (`>= 1.000` updates/tài liệu, `>= 4 MiB`/tài liệu, hoặc tuổi backlog `>= 300 s`) | [`apps/worker/src/doc-compactor.ts`](../../apps/worker/src/doc-compactor.ts), [`packages/observability/src/index.ts`](../../packages/observability/src/index.ts) |
| **Search Rate Limit & Input Guard** | `SEARCH_RATE_LIMIT_MAX` / `SEARCH_RATE_LIMIT_WINDOW_SEC` / `MAX_SEARCH_QUERY_CHARS` | **`60` lượt / `60 s`** mỗi `(workspaceId, userId)`; giới hạn **`200`** ký tự truy vấn, `DEFAULT_SEARCH_LIMIT = 20`, `MAX_SEARCH_LIMIT = 50`, `MAX_SEARCH_FETCH_ROUNDS = 3` | [`apps/api/src/search/search.controller.ts`](../../apps/api/src/search/search.controller.ts), [`apps/api/src/search/search.service.ts`](../../apps/api/src/search/search.service.ts), [`packages/shared/src/search-utils.ts`](../../packages/shared/src/search-utils.ts) |
| **Meilisearch 3-Key Split & Tenant Token** | `MEILI_URL` / `MEILI_SEARCH_KEY` / `MEILI_SEARCH_KEY_UID` / `MEILI_INDEXER_KEY` / `MEILI_MASTER_KEY` | Phân tách 3 khóa (`api` chỉ-tìm + Tenant Token HS256 `ttlSeconds = 60`; `worker` chỉ ghi; `MEILI_MASTER_KEY` chỉ dùng cho `meili-init` và bị `assertProductionSecurityConfig` chặn trên `api`/`worker`) | [`packages/shared/src/meili-client.ts`](../../packages/shared/src/meili-client.ts), [`packages/shared/src/prod-env.ts`](../../packages/shared/src/prod-env.ts) |
| **Worker Search Indexer** | `pollIntervalMs` / `batchSize` / `PG_SEARCH_INDEXER_USER` / `SEARCH_OUTBOX_LAG_WARN_*` | Poll backup **`120 ms`** (kèm `outbox:wakeup`), lô **`100`** sự kiện/lần (gom `1` HTTP batch upsert/delete sang Meilisearch) dưới role tối thiểu `search_indexer_user` (`FORCE RLS`); cảnh báo khi tồn đọng `>= 500` hoặc tuổi `>= 30 s`; tìm kiếm `ARCHIVED` giới hạn **`200`** trang gần nhất trên PostgreSQL | [`apps/worker/src/search-indexer.ts`](../../apps/worker/src/search-indexer.ts), [`apps/api/src/search/search.service.ts`](../../apps/api/src/search/search.service.ts) |

---

## 6. Triển khai Production Trên 1 Máy Chủ Linux (`docker-compose.prod.yml` + Caddy HTTPS)

Kiến trúc triển khai không phụ thuộc nhà cung cấp cloud (chạy trên mọi VPS / máy chủ Linux cài Docker Engine + Docker Compose v2 có mở cổng TCP `80`, `443` và bản ghi DNS `A`/`AAAA` trỏ về IP máy chủ):

- **4 Multi-stage Dockerfiles (`node:22-alpine`, user không phải root `uid=100(nexushub)`, tích hợp `HEALTHCHECK`):**
  - [apps/api/Dockerfile](../../apps/api/Dockerfile): kích thước đo thật **`347 MB`** (`72.6 MB` content size). Giới hạn `mem_limit: 768m`, `cpus: 1.00`, `read_only: true`.
  - [apps/gateway/Dockerfile](../../apps/gateway/Dockerfile): kích thước đo thật **`292 MB`** (`67.6 MB` content size). Giới hạn `mem_limit: 1024m`, `cpus: 1.00`, `read_only: true`.
  - [apps/worker/Dockerfile](../../apps/worker/Dockerfile): kích thước đo thật **`316 MB`** (`69.7 MB` content size). Giới hạn `mem_limit: 512m`, `cpus: 0.50`, `read_only: true`.
  - [apps/web/Dockerfile](../../apps/web/Dockerfile): kích thước đo thật **`314 MB`** (`76.8 MB` content size, Next.js `standalone`). Giới hạn `mem_limit: 512m`, `cpus: 0.75`, `read_only: true`.
- **Cô lập mạng trong [docker-compose.prod.yml](../../docker-compose.prod.yml):**
  - Chỉ **duy nhất `caddy`** mở cổng ra host (`80`, `443`).
  - PostgreSQL (`postgres`), Redis (`redis`), Meilisearch (`meilisearch`), `worker` nằm hoàn toàn trong mạng `internal: true` — không mở cổng ra host/Internet (`0` khai báo `ports:` cho `meilisearch`).
  - Phân tách 3 khóa Meilisearch: chạy `docker compose -f docker-compose.prod.yml --env-file .env.production run --rm meili-init` (hoặc [scripts/bootstrap-meili-keys.ts](../../scripts/bootstrap-meili-keys.ts)) một lần với `MEILI_MASTER_KEY` để sinh `MEILI_SEARCH_KEY` (`actions: ["search"]` cho `api`), `MEILI_SEARCH_KEY_UID` (phục vụ ký Tenant Token khoá `workspace_id` nội bộ) và `MEILI_INDEXER_KEY` (cho `worker`). `assertProductionSecurityConfig` từ chối khởi chạy ngoài dev/test nếu khóa yếu/mẫu hoặc nếu truyền nhầm `MEILI_MASTER_KEY` vào `api`/`worker`.
  - [deploy/caddy/Caddyfile.prod](../../deploy/caddy/Caddyfile.prod) tự cấp TLS HTTPS (Let's Encrypt), giới hạn `request_body { max_size 2MB }` (API Express thêm `API_MAX_BODY_SIZE=1mb`), chèn đủ security headers (`Strict-Transport-Security`, `Content-Security-Policy` với `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`), và **trả `404` ngay tại lớp biên** cho `/internal*`, `/api/v1/internal*`, `/metrics`.

### Các bước cài đặt lần đầu trên Linux Server sạch

```bash
# 1. Cài Docker Engine + Compose v2 trên máy chủ Linux và clone mã nguồn
git clone https://github.com/<org>/nexushub.git /opt/nexushub
cd /opt/nexushub

# 2. Tạo file .env.production từ mẫu và sinh bí mật ngẫu nhiên mạnh
cp .env.production.example .env.production
chmod 600 .env.production
# Sinh các chuỗi bí mật điền vào .env.production (KHÔNG dùng lại bất kỳ chuỗi *_dev_* nào):
openssl rand -hex 32                     # -> JWT_SECRET
openssl rand -base64 32 | tr -d '\n'     # -> INTERNAL_API_SECRET
openssl rand -base64 24 | tr -d '/+=\n'  # chạy riêng cho mỗi biến PG_OWNER_PASS, PG_SCHEMA_OWNER_PASS, PG_APP_PASS, PG_AUTH_PASS, PG_WORKER_PASS, REDIS_PASSWORD

# 3. Build image và khởi động PostgreSQL + Redis trước
docker compose -f docker-compose.prod.yml --env-file .env.production build
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --wait postgres redis

# 4. Chạy migration như một bước tách biệt dưới nexushub_schema_owner (lần đầu bootstrap đồng bộ luôn mật khẩu mạnh cho các role DB)
docker compose -f docker-compose.prod.yml --env-file .env.production run --rm migrate

# 4b. Khởi tạo bộ 3 khóa Meilisearch (chỉ dùng MEILI_MASTER_KEY tại bước này; điền MEILI_SEARCH_KEY, MEILI_SEARCH_KEY_UID, MEILI_INDEXER_KEY vào .env.production rồi xóa MEILI_MASTER_KEY khỏi env runtime)
docker compose -f docker-compose.prod.yml --env-file .env.production run --rm meili-init

# 5. Khởi động toàn bộ dịch vụ ứng dụng + Caddy HTTPS reverse proxy
docker compose -f docker-compose.prod.yml --env-file .env.production up -d

# 6. Tạo Quản trị viên (Owner) & Workspace đầu tiên (TUYỆT ĐỐI KHÔNG chạy pnpm seed:demo trên production!)
BASE_URL="https://chat.example.com" \
ADMIN_EMAIL="admin@company.com" \
ADMIN_NAME="Company Admin" \
ADMIN_PASSWORD="<16+ ký tự mạnh>" \
WORKSPACE_NAME="Company HQ" \
WORKSPACE_SLUG="company-hq" \
node --experimental-strip-types scripts/bootstrap-admin.ts

# 7. Chạy Smoke Test từ ngoài qua HTTPS (kiểm tra security headers, khoá /internal/*, cookie __Host-, WebSocket)
TARGET_BASE_URL="https://chat.example.com" node scripts/smoke-test-prod.mjs
```

> [!CAUTION]
> Khi `NODE_ENV=production`, lệnh `pnpm seed:demo` tự động từ chối chạy với exit code `1` trừ khi truyền đồng thời cờ `--allow-production-demo-seed` và biến `ALLOW_DEMO_SEED_IN_PRODUCTION=YES_CREATE_DEMO_USERS`. Trên máy chủ thật chỉ dùng [scripts/bootstrap-admin.ts](../../scripts/bootstrap-admin.ts).

---

## 7. Sao lưu (`pg_dump`), Kiểm thử Khôi phục & RPO/RTO

- **Sao lưu định kỳ:** Cài cron trên máy chủ chạy hằng ngày (hoặc mỗi 6 giờ tuỳ tải) với [scripts/backup-pg.sh](../../scripts/backup-pg.sh):
  ```cron
  0 */6 * * * cd /opt/nexushub && BACKUP_DIR=/var/backups/nexushub BACKUP_RETENTION_DAYS=14 ./scripts/backup-pg.sh >> /var/log/nexushub-backup.log 2>&1
  ```
  Script xuất file định dạng custom (`pg_dump -Fc --no-owner`, **giữ nguyên `GRANT`/`REVOKE` phân quyền role tối thiểu**), tạo checksum `.sha256` và kiểm thử đọc mục lục bằng `pg_restore --list`. Khuyến nghị đồng bộ `/var/backups/nexushub` sang ổ cứng / object storage ngoài máy chủ chính.
- **Kết quả bài kiểm tra khôi phục THẬT (chạy bởi [scripts/verify-backup-restore.mjs](../../scripts/verify-backup-restore.mjs)):**
  - Dump `nexushub_src` (`postgres:16-alpine` đã migrate đủ migration + seed dữ liệu mẫu đa tenant) → tạo database **mới hoàn toàn** (`nexushub_restored`) → `pg_restore --no-owner --role=nexushub_schema_owner -1`.
  - Kết quả đo được: kích thước dump **`174.948` bytes**, thời gian dump **`293,14 ms`**, thời gian khôi phục **`1.045,77 ms`**, đối khớp `100%` số dòng (`workspaces=2, users=1, channels=1, documents=1, wiki_pages=1`), **`0` vi phạm `CI-RLS-CHECK`** (cả bảng cha `FORCE RLS` lẫn `0` quyền trực tiếp trên partition con `messages_*`), và kiểm chứng `app_rls_user` cô lập tenant trên DB vừa khôi phục đạt `passed`.
- **Giả định RPO / RTO trung thực cho mô hình 1 máy chủ Linux:**
  - **RPO (Recovery Point Objective):** Tối đa **6 giờ** nếu cron chạy `0 */6 * * *` (hoặc **24 giờ** nếu chạy hằng ngày), vì chỉ dùng `pg_dump` định kỳ chứ chưa bật streaming WAL archiving / PITR liên tục.
  - **RTO (Recovery Time Objective):** Dự kiến **15–45 phút** cho sự cố database đơn thuần trên dữ liệu quy mô vừa (`< 10 GB`: tải dump + restore + chạy `CI-RLS-CHECK` + smoke test). Nếu hư hỏng toàn bộ máy chủ VPS cần dựng máy mới và cấp lại DNS/TLS, RTO giả định **1–2 giờ**. _(Chưa chạy diễn tập thảm hoạ mất VPS thật ngoài môi trường container cục bộ.)_

---

## 8. Quan sát Tối thiểu (Healthcheck, Logs, Metrics & Alerts)

- **Healthchecks:** Cả 4 container đều cài `HEALTHCHECK`; `/healthz` (liveness) và `/readyz` (kiểm tra PostgreSQL + Redis thực sự) chỉ mở nội bộ hoặc qua reverse proxy.
- **Structured JSON Logs (`@nexushub/observability`):** Tự động che (`redact`) trường nhạy cảm (`authorization`, `password`, `refreshToken`, `secret`, `x-internal-secret`, `cookie`).
- **Prometheus Metrics & Alert Rules:** Mỗi service xuất `/metrics` trên mạng nội bộ (`api:3100`, `gateway:3101`, `worker:3102`); mẫu cấu hình scrape và cảnh báo cơ bản (`NexusHubServiceDown`, `NexusHubOutboxDlqDetected`, `NexusHubSearchOutboxBacklogHigh`, `NexusHubSearchOutboxDlqDetected`, `NexusHubDocCompactionLagWarning`, `NexusHubGatewayHighSlowConsumerDrops`) nằm tại [deploy/prometheus/prometheus.prod.yml](../../deploy/prometheus/prometheus.prod.yml) và [deploy/prometheus/alerts.yml](../../deploy/prometheus/alerts.yml).
- **Xử lý sự cố:** Xem [docs/04-operations/runbook.md](./runbook.md).
