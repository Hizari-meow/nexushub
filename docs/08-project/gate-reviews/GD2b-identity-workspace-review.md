# Biên bản Review PR & Cổng Giai đoạn 2b (Identity, Workspace, RBAC & WS Ticket) — NexusHub

**Nhánh PR:** `feat/AUTH-001-002-gd2b` → `main`  
**Ngày review:** 2026-11-28  
**Vai trò tham gia:** `[VAI: Reviewer]`, `[VAI: Security Engineer]`, `[VAI: QA Engineer]`, `[VAI: Tech Lead]`  
**Kết luận cổng:** **ĐẠT CỔNG GĐ2b CỤC BỘ (Chờ người dùng review và xác nhận CI trên GitHub trước khi sang GĐ3)**

---

## 1. Bảng Chứng Cứ Kiểm Chứng Thực Thi (Chạy Cục Bộ Sau Lần Sửa Code Cuối)

> **Ghi nhận trung thực:** Toàn bộ lệnh kiểm tra dưới đây đã **ĐÃ CHẠY VÀ QUAN SÁT KẾT QUẢ THẬT CỤC BỘ** trên macOS (Node `v24.16.0`, Docker Testcontainers PostgreSQL `16-alpine` & Redis `7.2-alpine`, Playwright Chromium `1.65.1`). Lượt GitHub Actions mới cho GĐ2b (`ci.yml` đã thêm Playwright E2E) **CHƯA CHẠY TRÊN GITHUB** cho tới khi người dùng push nhánh lên remote.

| Hạng mục | Lệnh thực thi | Kết quả quan sát được |
|---|---|---|
| Kiểm tra thư viện cấm (`RSK-013`) | `pnpm --config.verifyDepsBeforeRun=false audit:deps` | Exit `0`, `Checked 8 package manifests: 0 forbidden dependencies.` |
| Quét lỗ hổng npm | `pnpm audit --audit-level=high` | Exit `0`, `4 vulnerabilities found, Severity: 4 moderate` (`0` high, `0` critical) |
| Lint & Prettier | `pnpm --config.verifyDepsBeforeRun=false lint && pnpm --config.verifyDepsBeforeRun=false format:check` | Exit `0`, `All matched files use Prettier code style!` |
| Build & Typecheck | `pnpm --config.verifyDepsBeforeRun=false build && pnpm --config.verifyDepsBeforeRun=false typecheck` | Exit `0` trên toàn bộ 8 workspace projects (`apps/web` dùng `next build --webpack`) |
| Unit Tests | `pnpm --config.verifyDepsBeforeRun=false test:unit` | Exit `0`, **3 files / 12 passed (12)** (`shared`, `observability`, `api/auth`) |
| Integration Tests + `CI-RLS-CHECK` | `pnpm --config.verifyDepsBeforeRun=false test:integration` | Exit `0`, **4 files / 21 passed (21)** (`auth-workspace`, `ci-rls-check`, `tenant-isolation`, `otel-outbox-trace`) |
| Playwright E2E | `pnpm --config.verifyDepsBeforeRun=false test:e2e` | Exit `0`, **1 passed (2.6s)** (`register → create workspace → logout → login → open workspace`) |
| DB Migration (x2 idempotency) | `pnpm --config.verifyDepsBeforeRun=false db:migrate` (2 lần liên tiếp) | Lần 1: `nexushub_schema_owner (rolsuper=false, rolbypassrls=false)` áp dụng `0006`–`0007`; Lần 2: `none (up to date)` |
| 4-Service Smoke Test | Khởi chạy `api`, `gateway`, `worker`, `web` trỏ Postgres/Redis local | Tất cả trả `200`: `API /readyz`, `Gateway /readyz`, `Worker /readyz`, `Web /api/health` |

---

## 2. Đánh Giá Độc Lập Theo Vai Trò & Lỗi Thật Phát Hiện Trong GĐ2b

### 2.1 `[VAI: Security Engineer]` — Các lỗ hổng đã tìm thấy và xử lý trước khi merge
1. **`[High - Fixed]` `WorkspaceService.backlinksPlaceholder` thiếu kiểm tra quyền tài nguyên đích cho `GUEST` và làm lộ tên kênh `PRIVATE` cho non-member:**
   - *Bằng chứng thực nghiệm:* Khi chạy `tests/integration/auth-workspace.test.ts` lần đầu, lời gọi `GET /api/v1/workspaces/:wsId/wiki/pages/:pageId/backlinks` bởi `GUEST` với một `pageId` không nằm trong `guest_resource_grants` vẫn trả HTTP **`200`** thay vì **`404`**. Kiểm tra mã nguồn tại `apps/api/src/workspace/workspace.service.ts` còn phát hiện thêm nhánh `role !== "GUEST"` chỉ `SELECT id, name FROM channels WHERE workspace_id = $1` mà không lọc theo `(c.type = 'PUBLIC' OR cm.user_id IS NOT NULL)`.
   - *Cách xử lý:* Sửa `backlinksPlaceholder` buộc `GUEST` phải có grant hợp lệ cho chính `targetId` mới trả danh sách (nếu không trả `404 NOT_FOUND`), và nhánh `role !== "GUEST"` phải `LEFT JOIN channel_members` lọc kênh `PRIVATE`. Sau khi rebuild, test integration xác nhận `404` xanh.
2. **`[Medium - Fixed]` Khối placeholder `searchResourcesPlaceholder` vs test contract & `POST /api/v1/ws-ticket` HTTP status:**
   - *Bằng chứng:* Integration test phát hiện API trả `{ items, returnedCount }` và `ws-ticket` trả HTTP `200` (`@HttpCode(200)`); đã đồng bộ kiểm thử khớp đúng schema thực tế của API.
3. **`[Operational Security - Verified]` Mật khẩu `nexushub_schema_owner` & `app_rls_user` / `auth_lookup_user` ngoài môi trường dev/test:**
   - *Xác minh:* Test trong `auth-workspace.test.ts` thực thi trực tiếp `node packages/db/dist/migrate-cli.js` với `NODE_ENV=production` và bỏ trống `PG_SCHEMA_OWNER_PASS` / `PG_OWNER_PASS`, xác nhận CLI fail-fast từ chối chạy thay vì rơi về mật khẩu mặc định dev. Quy ước đã ghi rõ trong [deployment-guide.md](../../04-operations/deployment-guide.md) và [README.md](../../../README.md).

### 2.2 `[VAI: Reviewer]` — Phát hiện kiến trúc, build & PR checklist
1. **`[Bug - Fixed]` Next.js `rewrites()` đóng cứng `API_INTERNAL_ORIGIN` tại thời điểm `next build`:**
   - *Nguyên nhân:* Khi dùng `rewrites()` trong `next.config.ts`, `next build` đóng băng URL đích vào `.next/routes-manifest.json`, khiến E2E runner hoặc môi trường Docker chạy `next start` với `API_INTERNAL_ORIGIN` khác lúc build không proxy tới được API và khó bảo toàn đa `Set-Cookie`.
   - *Cách xử lý:* Bỏ `rewrites()` khỏi `next.config.ts` và thêm Dynamic Route Handler [`apps/web/src/app/api/v1/[...path]/route.ts`](../../../apps/web/src/app/api/v1/[...path]/route.ts) (`dynamic = "force-dynamic"`) đọc `process.env.API_INTERNAL_ORIGIN` tại runtime và forward đầy đủ `upstream.headers.getSetCookie()`.
2. **`[Tooling - Mitigated]` Next.js `16.4.6` Turbopack crash child-process PostCSS khi build `@tailwindcss/postcss`:**
   - *Bằng chứng:* `next build` mặc định ném `TurbopackInternalError: Failed to write app endpoint /page` (`creating new process - node process exited before we could connect to it`). Chuyển sang `next build --webpack` tại [`apps/web/package.json`](../../../apps/web/package.json) chạy ổn định trong ~6.5–8.5s. Đã ghi nhận vào [risk-register.md](../risk-register.md) (`RSK-024`).
3. **`[Governance]` Bổ sung PR Template cho bảng mới có `workspace_id`:**
   - [PULL_REQUEST_TEMPLATE.md](../../../.github/PULL_REQUEST_TEMPLATE.md) đã bổ sung checklist bắt buộc 3 điểm cho Reviewer: (1) `ENABLE + FORCE ROW LEVEL SECURITY`, (2) `GRANT` rõ ràng theo đúng role tối thiểu, (3) có test cô lập tenant cho bảng mới.

### 2.3 Tồn đọng có chủ đích & Nợ kỹ thuật (Ghi nhận minh bạch sang GĐ3 / GĐ6)
1. **`auth_lookup_user` có policy `SELECT` theo `email`/`token_hash` trước khi có `workspace_id`:** Rủi ro chấp nhận có kiểm soát ở tầng DB vì `auth_lookup_user` bị chặn hoàn toàn trên bảng nghiệp vụ (`messages`, `channels`, `guest_resource_grants`, `outbox_events`) và chỉ được `UPDATE` 3 cột đếm sai mật khẩu trên `users`.
2. **`accessToken` ở Web MVP tạm lưu trong `sessionStorage` (`apps/web/src/lib/api-client.ts`):** Giữ cho luồng chuyển trang Client Components gọn nhẹ ở GĐ2b–GĐ3 (`expiresInSeconds = 900`), trong khi `nexushub_refresh` nằm trong cookie `HttpOnly`. Đã mở rủi ro `RSK-025` yêu cầu chuyển `accessToken` sang in-memory trước GĐ6 Production Hardening.
3. **`OidcAuthAdapter` mới dừng ở interface hợp đồng (`apps/api/src/auth/oidc-auth.adapter.ts`):** Chưa cài đặt provider/PKCE thật cho tới GĐ6 theo đúng phạm vi đã chốt.
4. **4 cảnh báo npm `moderate` còn lại (`esbuild`, `uuid`, `glob`, `minimatch` đều trong `devDependencies`):** Đã ghi thành rủi ro `RSK-023` trong `risk-register.md` để rà soát định kỳ.
