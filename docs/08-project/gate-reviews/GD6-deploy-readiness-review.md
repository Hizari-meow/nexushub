# Gate Review Giai đoạn 6 (Vá GĐ4b & Sẵn sàng Triển khai Production)

**Nhánh thực hiện:** `feat/GD6-prod-deploy` *(tách từ `main` `343679d` sau CI #12 xanh; mở PR và chỉ merge khi CI xanh)*  
**Ngày kiểm tra:** 2026-12-02  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`, `[VAI: SRE / DevOps]`

---

## 1. Review Độc lập (Lỗi Thật Đã Phát hiện & Vá Kịp thời Trong Đợt này)

1. **`[Security/Authz #1 — Kẽ hở DRAFT trong Space Kín & Sửa Trang ARCHIVED qua /docs/:id]`:**
   - *Phát hiện:* Khi viết ma trận kiểm tra quyền trên mọi đường vào ([wiki.test.ts](../../../tests/integration/wiki.test.ts)), `computeEffectiveDocRoleFromRow` trả `OWNER` cho `DRAFT` đối với Workspace `ADMIN` ngay cả khi trang nằm trong Space `RESTRICTED` mà admin đó không là thành viên; ngoài ra `DocsService.updateDocSettings` và `DocsService.setDocAcl` chưa chặn Workspace Admin gọi thẳng route `/docs/:docId` sửa cài đặt/ACL của trang `ARCHIVED`.
   - *Cách xử lý:* Bắt buộc `spaceAclMode !== 'RESTRICTED'` với nhánh admin của `DRAFT` và chặn `403 FORBIDDEN` cho `updateDocSettings`/`setDocAcl` khi `doc.wikiStatus === 'ARCHIVED'` ([docs.service.ts](../../../apps/api/src/docs/docs.service.ts)).
2. **`[Perf #2 — Hồi quy Tải cây 10k trang do Batch childCount ANY(10.000 UUIDs)]`:**
   - *Phát hiện:* Sau khi bổ sung truy vấn đếm số trang con (`childCount`) bằng `WHERE wp.parent_document_id = ANY($4::uuid[])` cho mọi chế độ của `getSpaceTree`, chạy [run-benchmark-gd4b.ts](../../../scripts/run-benchmark-gd4b.ts) phát hiện độ trễ cây 10.000 trang đầy đủ nhảy vọt từ `~180 ms` lên `6.946 ms`!
   - *Cách xử lý:* Khi tải cây chưa phân trang (`parentMode === 'all' && limit === null`), tính `childCount` trực tiếp trên RAM từ kết quả trả về; chỉ chạy câu SQL `childCount` khi đang lọc/phân trang theo nhánh (`parentId=root&limit=50`). Kết quả: full `10k` trở về **`187,27 ms`**, còn lazy root `10k` giảm payload **518×** (`7.362.383 B` → **`14.214 B`**) và DOM Chromium xuống **`0,6 ms`**.
3. **`[Docker/Runtime #3 — Thiếu Direct Dependency `express` & `drizzle-orm` Trong Bundle Production]`:**
   - *Phát hiện:* Khi test CLI `seed:demo` trong `NODE_ENV=production` và chạy thử `docker run nexushub/api:prod`, cơ chế `node_modules` cô lập của `pnpm deploy --prod` làm lộ lỗi `ERR_MODULE_NOT_FOUND` đối với `express` (trong `bootstrap.ts`) và `drizzle-orm` (chưa khai báo ở `apps/api/package.json`).
   - *Cách xử lý:* Dùng `NestExpressApplication` (`useBodyParser("json", ...)` / `disable("x-powered-by")` / `set("trust proxy", 1)`) bỏ import trực tiếp `express`, và thêm `"drizzle-orm": "^0.45.4"` vào `apps/api/package.json`.
4. **`[Prod Compose #4 — Nhánh `AppModule.register()` Quên `REDIS_PASSWORD` & `migrate` Đòi Mật khẩu Redis]`:**
   - *Phát hiện:* Khi dựng thật `docker-compose.prod.yml` bật `redis --requirepass`, container `api` báo `503 NOAUTH Authentication required` trên `/readyz` do `AppModule.register()` giữ bản sao `new Redis(...)` thiếu `password`; đồng thời test `auth-workspace.test.ts` phát hiện `assertProductionSecurityConfig("migrate")` vô lý đòi `REDIS_PASSWORD` cho bước chỉ chạy PostgreSQL.
   - *Cách xử lý:* Rút gọn về một hàm `createApiRedisFromEnv()` duy nhất trong [app.module.ts](../../../apps/api/src/app.module.ts) và chỉ kiểm tra `REDIS_PASSWORD` ở `api`/`gateway`/`worker` trong [prod-env.ts](../../../packages/shared/src/prod-env.ts).
5. **`[Backup/Restore #5 — `pg_dump --no-acl` Xoá Sạch Quyền Role Tối thiểu & Child Partition Lock]`:**
   - *Phát hiện:* Trong lần chạy đầu [verify-backup-restore.mjs](../../../scripts/verify-backup-restore.mjs), việc truyền `--no-acl` cho `pg_dump` làm mất `GRANT`/`REVOKE` phân tách 4 DB role (`app_rls_user`, `auth_lookup_user`, `worker_system_user`, `nexushub_schema_owner`); đồng thời query kiểm tra RLS cần tách rõ bảng cha (`NOT relispartition`) với kiểm tra `0` quyền trực tiếp trên partition con `messages_*`.
   - *Cách xử lý:* Bỏ `--no-acl` khỏi [backup-pg.sh](../../../scripts/backup-pg.sh) và `verify-backup-restore.mjs`, bổ sung kiểm tra `has_table_privilege(...)` cho toàn bộ partition con sau khi `pg_restore`.

---

## 2. Báo cáo Trung thực ĐÃ CHẠY / CHƯA CHẠY

| Hạng mục Kiểm chứng | Trạng thái | Lệnh & Kết quả Thực tế |
|---|---|---|
| **BƯỚC 0 Vá GĐ4b (`6/6` commits riêng)** | **ĐÃ CHẠY** | `fc41314`, `8e486fa`, `282b008`, `ae66384`, `0cc6626`, `044f3dc` trên nhánh `feat/GD6-prod-deploy`. |
| **Audit Deps, Docs & npm CVE** | **ĐÃ CHẠY** | `pnpm audit:deps` (`0` gói cấm), `pnpm audit:docs` (`0` broken links), `pnpm audit --audit-level=high` (`0` high/critical; `cross-spawn` thu hẹp về `^7.1.0`, còn `5 moderate` dev-only ở `drizzle-kit`/`testcontainers`). |
| **Lint, Format, Build & Typecheck** | **ĐÃ CHẠY** | `pnpm lint` (`0` errors), `pnpm format:check` (`100%` đạt), `pnpm build` (8/8 packages + Next.js), `pnpm typecheck` (đạt). |
| **Unit Tests** | **ĐÃ CHẠY** | `pnpm test:unit` — **`5` files / `25/25` passed** (gồm test `assertSeedDemoAllowed` gọi subprocess `NODE_ENV=production` và `assertProductionSecurityConfig`). |
| **Integration Tests (`CI=true`)** | **ĐÃ CHẠY** | `CI=true TESTCONTAINERS_RYUK_DISABLED=true pnpm test:integration` — **`9` files / `67/67` passed** (`40.88s`, `wiki.test.ts` `10/10` gồm ma trận quyền mọi đường vào, fallback gỡ owner/cấm Guest, lazy tree RLS/zero N+1, mất `ctrl:revoke` ở timer + Redis reconnect). |
| **Playwright E2E (`5` specs)** | **ĐÃ CHẠY** | `TESTCONTAINERS_RYUK_DISABLED=true pnpm test:e2e` — **`5/5` passed (`22.7s`)**. |
| **Benchmark GĐ4b (`1k/10k` + Chromium DOM)** | **ĐÃ CHẠY** | `CI=true TESTCONTAINERS_RYUK_DISABLED=true node --experimental-strip-types scripts/run-benchmark-gd4b.ts` — đo cả payload bytes (`7.362.383 B` → `14.214 B`) & DOM Chromium (`202,2 ms` → `0,6 ms`) ([load-test-report.md §7](../../05-quality/load-test-report.md#7-kết-quả-đo-hiệu-năng-gđ4b-wiki-1k--10k-cây-trang-backlinks-acl--stale-worker)). |
| **Build 4 Production Docker Images & Kiểm tra Startup** | **ĐÃ CHẠY** | Build đa tầng non-root (`uid=100(nexushub)`): `api` (`347 MB`), `gateway` (`292 MB`), `worker` (`316 MB`), `web` (`314 MB`); kiểm tra thực thi container từ chối `JWT_SECRET` mẫu dev / thiếu `PG_WORKER_PASS`. |
| **Full Compose Production Smoke (`Caddy HTTPS` + `bootstrap-admin` + `smoke-test-prod`)** | **ĐÃ CHẠY** | Dựng tạm `docker-compose.prod.yml` (`postgres`, `redis --requirepass`, `migrate`, `api`, `gateway`, `worker`, `web`, `caddy` `localhost` TLS), xác thực `bootstrap-admin.ts` (`Ops HQ`) + `smoke-test-prod.mjs` (`securityHeaders: ok`, `internalEndpointsBlocked: true`, `httpsHostCookiesVerified: true`, `wsChatHandshake: ok`). |
| **Sao lưu & Khôi phục Thật (`pg_dump -> pg_restore` DB mới)** | **ĐÃ CHẠY** | `node scripts/verify-backup-restore.mjs` — dump `174.948 B` (`293,14 ms`), restore vào `nexushub_restored` (`1.045,77 ms`), đối khớp dữ liệu `100%`, `rlsViolations: 0`, `crossTenantCheck: passed`. |
| **Triển khai VPS Internet thật & GĐ5 Search** | **CHƯA CHẠY** | Không giả định nhà cung cấp cloud và chủ đích dừng ở nhánh PR `feat/GD6-prod-deploy` chờ review; GĐ5 Search/Notifications chưa bắt đầu theo yêu cầu. |
