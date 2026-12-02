# Code Tour Giai đoạn 6 (Kèm Vá GĐ4b): Sẵn sàng Triển khai Production — Hướng dẫn Tự Học

**Tài liệu liên quan:** [docker-compose.prod.yml](../../docker-compose.prod.yml), [Caddyfile.prod](../../deploy/caddy/Caddyfile.prod), [.env.production.example](../../.env.production.example), [prod-env.ts](../../packages/shared/src/prod-env.ts), [seed-guard.ts](../../packages/shared/src/seed-guard.ts), [deployment-guide.md](../04-operations/deployment-guide.md), [runbook.md](../04-operations/runbook.md), [backup-pg.sh](../../scripts/backup-pg.sh), [verify-backup-restore.mjs](../../scripts/verify-backup-restore.mjs), [GD6-deploy-readiness-review.md](../08-project/gate-reviews/GD6-deploy-readiness-review.md)

---

## 1. Kiến trúc Mạng Triển khai & Quy trình Sao lưu – Khôi phục

```mermaid
flowchart LR
  User["Trình duyệt HTTPS / WSS"] -->|"443/80"| Caddy["Caddy 2.8 (TLS + Security Headers + 2MB Limit)"]
  Caddy -->|"/internal*, /api/v1/internal*, /metrics → 404"| Blocked["Chặn tại Edge"]
  Caddy -->|"/* (mạng edge)"| Web["web:3005 (Next.js Standalone, non-root, read-only)"]
  Caddy -->|"/api/v1/* (mạng edge)"| API["api:3100 (NestJS + 1MB limit + Cookie __Host-)"]
  Caddy -->|"/ws/* (mạng edge)"| GW["gateway:3101 (WS Chat + Yjs + Ctrl Revalidate)"]
  API -->|"mạng internal: true"| PG[("PostgreSQL 16 (FORCE RLS, không mở port)")]
  API -->|"mạng internal: true"| Redis[("Redis 7 (requirepass, không mở port)")]
  GW -->|"internal"| Redis
  GW -->|"internal http://api:3100/internal/*"| API
  Worker["worker:3102 (internal: true, non-root)"] -->|"worker_system_user"| PG
  Worker -->|"internal"| Redis
  Migrate["migrate (one-shot nexushub_schema_owner)"] -->|"0007+ & role pass sync"| PG
```

```mermaid
sequenceDiagram
  autonumber
  participant Cron as backup-pg.sh (Host Cron)
  participant PG as PostgreSQL 16 (nexushub)
  participant Restore as DB Mới (nexushub_restored)
  participant Verify as CI-RLS-CHECK & Tenant Test

  Cron->>PG: pg_dump -Fc --no-owner (giữ nguyên GRANT/REVOKE roles)
  PG-->>Cron: .dump + .dump.sha256 + pg_restore --list verify
  Note over Restore: Dừng ghi app hoặc diễn tập sang DB mới hoàn toàn
  Cron->>Restore: CREATE DATABASE ... OWNER nexushub_schema_owner
  Cron->>Restore: pg_restore -U nexushub_schema_owner --no-owner -1
  Restore->>Verify: Kiểm tra relrowsecurity & relforcerowsecurity trên mọi bảng cha
  Restore->>Verify: Kiểm tra 0 quyền trực tiếp trên messages_* partitions
  Restore->>Verify: Test app_rls_user + SET LOCAL app.workspace_id cô lập tenant
```

---

## 2. Sáu Điểm Kỹ thuật Cốt lõi Đợt Vá GĐ4b & Chuẩn bị Production

1. **Vá Quyền & Ràng buộc Chủ sở hữu Wiki (`0018`, [docs.service.ts](../../apps/api/src/docs/docs.service.ts), [workspace.service.ts](../../apps/api/src/workspace/workspace.service.ts)):**
   - Khắc phục kẽ hở `DRAFT` trong Space `RESTRICTED` để Admin workspace nhưng không thuộc Space không xem lén được qua `docId`; chặn sửa `/docs/:docId` & `/acls` trên trang `ARCHIVED`.
   - `enforce_wiki_page_integrity` và `enforce_published_wiki_doc_owner` ở PostgreSQL cấm `GUEST` sở hữu trang wiki (`WIKI_OWNER_CANNOT_BE_GUEST`). Khi thành viên sở hữu trang bị gỡ hoặc rời workspace (`POST /workspaces/:wsId/leave`), hệ thống ưu tiên chuyển cho Workspace `OWNER` trước; nếu không còn thành viên hợp lệ (`workspace chỉ 1 thành viên` hoặc chỉ còn `Guest`), tự động đưa các trang `PUBLISHED` về `ARCHIVED` trong cùng transaction kèm `audit_logs`.
2. **Tải Cây Trang Lười & Phân trang Có Bằng chứng `FORCE RLS` ([wiki.service.ts](../../apps/api/src/wiki/wiki.service.ts) & [wiki/page.tsx](../../apps/web/src/app/workspaces/[workspaceId]/wiki/page.tsx)):**
   - `GET /wiki/spaces/:spaceId/tree` nhận `parentId` (`root` hoặc UUID), `limit`, `offset`, trả `childCount`, `totalCount`, `hasMore`, `nextOffset`. Toàn bộ truy vấn tách nằm chung 1 `withTenantTx` (hằng số câu SQL bất kể số lượng trang, không N+1). Ở mốc `10.000` trang, payload giảm **518×** (`7.362.383 B` → `14.214 B`) và DOM render ban đầu trong Chromium giảm từ `202,2 ms` xuống `0,6 ms`.
3. **Từ chối Khởi động Khi Thiếu / Yếu Bí mật & Khoá `seed:demo` ([prod-env.ts](../../packages/shared/src/prod-env.ts) & [seed-guard.ts](../../packages/shared/src/seed-guard.ts)):**
   - `assertProductionSecurityConfig` chạy đầu tiên ở `api`, `gateway`, `worker`, `migrate`: ngoài `development`/`test`, bắt buộc có `JWT_SECRET`, `INTERNAL_API_SECRET`, `REDIS_PASSWORD`, mật khẩu 4 role Postgres, từ chối chuỗi mẫu `*_dev_*`/`changeme`, và cấm `COOKIE_SECURE=false` để luôn bật cờ `__Host-` + `Secure` + `HttpOnly`.
   - `pnpm seed:demo` gọi `assertSeedDemoAllowed` ngay từ dòng đầu tiên, từ chối thoát lỗi nếu `NODE_ENV=production` mà không có cờ tường minh kép.
4. **Đa tầng Đóng gói Docker An toàn (`apps/*/Dockerfile` + [.dockerignore](../../.dockerignore)):**
   - Dùng `pnpm deploy --prod --legacy` tách hoàn toàn `devDependencies` (kể cả compiler C++ xây `argon2`) khỏi runner `node:22-alpine`, chạy bằng user không phải root (`uid=100(nexushub)`), filesystem container đặt `read_only: true` với `tmpfs` nhỏ cho `/tmp`, kèm `HEALTHCHECK` bằng Node `fetch`.
5. **Cô lập Mạng & Reverse Proxy HTTPS ([docker-compose.prod.yml](../../docker-compose.prod.yml) & [Caddyfile.prod](../../deploy/caddy/Caddyfile.prod)):**
   - Mạng `internal: true` cô lập `postgres`, `redis`, `worker`; chỉ duy nhất Caddy mở cổng `80/443`, chặn `/internal*`, `/api/v1/internal*`, `/metrics` bằng `404`, giới hạn `request_body 2MB` (API giới hạn JSON `1mb`), và gắn đủ `Strict-Transport-Security`, `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`.
6. **Sao lưu Giữ ACL Role & Diễn tập Khôi phục Thật ([backup-pg.sh](../../scripts/backup-pg.sh) & [verify-backup-restore.mjs](../../scripts/verify-backup-restore.mjs)):**
   - Tránh cờ `--no-acl` khi chạy `pg_dump` để giữ nguyên ma trận quyền tối thiểu `GRANT`/`REVOKE` của `app_rls_user`, `auth_lookup_user`, `worker_system_user` và `0` quyền trực tiếp trên partition con `messages_*` sau khi `pg_restore`.

---

## 3. Tự Kiểm tra Hiểu Bài (8 Câu Hỏi & Đáp Án)

1. **Tại sao trong `backup-pg.sh` KHÔNG được truyền `--no-acl` vào `pg_dump`?**
   - *Đáp án:* Vì cơ chế bảo mật PostgreSQL của NexusHub dựa vào `GRANT`/`REVOKE` chi tiết theo từng role (`auth_lookup_user` chỉ đọc vài cột `users`, `worker_system_user` chỉ sửa 4 cột `outbox_events`/`wiki_pages`, và thu hồi toàn bộ quyền trực tiếp trên các bảng partition con `messages_*`). Dùng `--no-acl` sẽ xoá mất các lệnh phân quyền này trong bản backup.
2. **Vì sao khi khởi tạo database mới lần đầu trên production, bước `migrate` cần truyền `PG_OWNER_PASS` nhưng các lần deploy sau lại không bắt buộc?**
   - *Đáp án:* Migration `0001..0006` tạo các role hệ thống lần đầu dưới superuser/owner và `migrate-cli.ts` đồng bộ mật khẩu mạnh từ `.env.production` sang PostgreSQL qua `ALTER ROLE`. Sau khi `0006` đã chạy, `canUseSchemaOwner` trả `true` nên các migration `0007+` chỉ kết nối bằng `nexushub_schema_owner` quyền hạn chế.
3. **Điều gì xảy ra nếu kẻ xấu thử đặt `COOKIE_SECURE=false` trên cụm `NODE_ENV=production` để đánh lừa API hạ cấp cookie?**
   - *Đáp án:* `assertProductionSecurityConfig("api")` kiểm tra `env.COOKIE_SECURE === "false"` ngoài `development`/`test` và ném lỗi `SECURITY CONFIG ERROR` khiến container `api` từ chối khởi động ngay từ bootstrap, bảo đảm cookie luôn dùng tiền tố `__Host-` kèm cờ `Secure`, `HttpOnly`, `SameSite=Lax`.
4. **Tại sao trong `app.module.ts` từng xảy ra lỗi `NOAUTH Authentication required` khi bật Redis password dù đã thêm `password` ở một chỗ?**
   - *Đáp án:* `AppModule` có hai nơi khai báo provider `API_REDIS`: decorator `@Module` và hàm `AppModule.register(options)`. Lúc kiểm thử container `docker-compose.prod.yml` thật mới phát hiện nhánh `register()` chưa gọi `createApiRedisFromEnv()`. Gộp về một hàm dùng chung đã loại bỏ hoàn toàn trùng lặp.
5. **Khi thành viên sở hữu `200` trang Wiki `PUBLISHED` bị gỡ và không còn thành viên thường/admin/owner nào hoạt động trong workspace, hệ thống xử lý thế nào để không vi phạm DB trigger?**
   - *Đáp án:* `WorkspaceService` cập nhật trạng thái các trang `PUBLISHED` của người đó sang `ARCHIVED` (`archived_at = now(), is_stale = FALSE`) kèm ghi `audit_logs` (`WIKI_PAGES_ARCHIVED_ON_SOLE_OWNER_REMOVAL`) **trước** khi đặt `workspace_memberships.status = 'DISABLED'` trong cùng một transaction, vừa bảo toàn lịch sử chỉ đọc vừa thoả mãn trigger `trg_prevent_orphan_published_wiki_owner`.
6. **Làm sao chứng minh `getSpaceTree` khi tách truy vấn `doc_acls`, `childCount` và `users` không phá vỡ `FORCE RLS` hoặc tạo N+1 query?**
   - *Đáp án:* Toàn bộ các truy vấn con đều chạy tuần tự trên **cùng một `PoolClient`** bên trong `this.dbService.withTenant` (`BEGIN` → `SET LOCAL app.workspace_id = $wsId` → các câu `SELECT ... ANY($uuids)` → `COMMIT`), kiểm chứng bằng test instrumentation trong `wiki.test.ts` (số câu SQL hằng số `<= 10` ở cả cây 5 và cây nhiều tầng, và truy vấn sang tenant khác dưới `app_rls_user` trả `0` dòng).
7. **Tại sao phải dùng `resolveStrongJwtSecret` chung và từ chối cả chuỗi đủ 32 ký tự như `nexushub_dev_jwt_secret_minimum_32_bytes_key` ngoài dev?**
   - *Đáp án:* Vì chuỗi bí mật dev được commit công khai trong mã nguồn; nếu người vận hành quên đổi trên production thì kẻ tấn công chỉ việc tự ký JWT hợp lệ với key công khai đó. `isWeakOrPlaceholderSecret` từ chối mọi prefix/substring dev, mẫu placeholder (`changeme`, `replace_with`) và chuỗi lặp ký tự ít entropy.
8. **Sự khác biệt giữa RPO/RTO hiện tại với mô hình `pg_dump` định kỳ so với WAL Streaming/PITR?**
   - *Đáp án:* `pg_dump` mỗi 6 giờ cho **RPO tối đa 6 giờ** (mất phần dữ liệu mới nhất kể từ lần dump gần nhất) và **RTO 15–45 phút** cho DB nhỏ; để hạ RPO xuống vài giây cần bổ sung WAL archiving (`pgBackRest` / `wal-g`) ở giai đoạn vận hành nâng cao hơn.
