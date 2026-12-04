# Gate Review Đợt Vá Cứng GĐ5 Tìm kiếm, Đánh giá Độc lập Tiếng Việt & Đa Tab Auth (`fix/GD5-hardening`)

**Nhánh thực hiện:** `fix/GD5-hardening` *(tách từ `main` tại `5714d28`; dừng trước `git push` để mở PR và chỉ merge khi CI xanh)*  
**Ngày kiểm tra:** 2026-12-04  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`, `[VAI: Performance / QA Engineer]`

---

## 1. Các Lỗi Thật Đã Phát hiện & Sửa Qua Đo Thật + Review Độc lập

1. **`[Perf Bug — Kênh nóng 20×100 & Poison-Pill Fallback]` (`apps/worker/src/search-indexer.ts`):**
   - *Phát hiện khi đo thật:* `processSearchOutboxBatch` ban đầu gọi `meiliClient.addDocuments([live.doc])` + `waitForTask()` tuần tự từng dòng (`< 16 ev/s`), khiến đợt burst `20 × 100 = 2.000` tin nhắn bị treo quá `120 s` không xả xong. Sau đó trong PR review độc lập phát hiện thêm 2 điểm rủi ro ở bản gom lô đầu tiên: (a) batch fail sẽ rollback vô hạn mà không tăng `retry_count`/`DLQ`, và (b) `updateBacklogMetrics()` bị bỏ qua nếu batch ném lỗi, đồng thời quét bảng outbox mỗi `120 ms` lúc rảnh.
   - *Cách xử lý:* Triển khai `MeiliBatchCollector` gom tối đa `batchSize = 100` sự kiện thành `1` lần `deleteDocumentsBatch` + `1` lần `addDocuments` nâng thông lượng lên tối đa **`170,2 events/s`**, kèm fallback tự động về chế độ từng dòng khi batch Meili lỗi để cô lập poison-pill vào `retry_count` / `DLQ` (đã có integration test chứng minh), đưa `updateBacklogMetrics()` vào `finally` và hạ chu kỳ quét khi hoàn toàn rảnh xuống `>= 5 s`.
2. **`[Benchmark Cleanup FK Bug]` (`scripts/bench-gd5-container-worker.mjs`):**
   - *Phát hiện:* Cleanup cuối vòng benchmark tắt trigger trên `messages`/`documents`/`wiki_pages`/`channels` nhưng quên `trg_search_memberships` trên `workspace_memberships`, gây lỗi `FK search_outbox_events_workspace_id_fkey` khi `DELETE FROM workspaces`.
   - *Cách xử lý:* Tắt/bật lại đầy đủ trigger trên cả `workspace_memberships` trong quy trình dọn dẹp benchmark.
3. **`[Postgres RLS Concurrency Bug — Hai Tab Refresh Đồng thời]` (`packages/db/migrations/0021_auth_refresh_grace_select.sql`, `apps/api/src/auth/auth.service.ts`):**
   - *Phát hiện:* Hai cơ chế ẩn làm gãy cuộc đua hai caller cùng gọi `POST /api/v1/auth/refresh`: (a) `0008_auth_lookup_column_grants.sql` chưa cấp `GRANT SELECT (replaced_by_session_id)` cho `auth_lookup_user` (`HTTP 500`); (b) chính sách RLS `auth_lookup_sessions_update (USING revoked_at IS NULL)` lọc mất dòng trên `SELECT ... FOR UPDATE` sau khi giao dịch thứ nhất commit, và `now()` giữ thời điểm `BEGIN` khiến `now() - revoked_at < 0` làm gãy kiểm tra `>= 0`.
   - *Cách xử lý:* Bổ sung `0021` + cập nhật kiểm tra cột `tenant-isolation.test.ts`; dùng `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` trước `SELECT` thường + `clock_timestamp()` + `RETURNING id` trên xoay vòng `UPDATE`; nâng cấp `logout()` dùng chung advisory lock thu hồi trọn `token_family_id` chống race giữa tab vừa refresh và tab bấm Đăng xuất; đồng thời thêm `navigator.locks` + `BroadcastChannel` thuần RAM (`0` Web Storage) trong `api-client.ts`.
4. **`[UI State Bug — Stuck loadingMore Khi Abort]` (`apps/web/src/components/global-search-modal.tsx`):**
   - *Phát hiện từ Code Review:* Dùng chung 1 `abortControllerRef` khiến `loadingMore` bị kẹt `true` vĩnh viễn nếu người dùng gõ đè hoặc đóng modal giữa lúc `handleLoadMore` đang bay.
   - *Cách xử lý:* Tách riêng `loadMoreControllerRef`, reset `setLoadingMore(false)` sạch khi huỷ/chuyển truy vấn/đóng modal.
5. **`[SPIKE-03B Borderline & Threat Honesty]` (`docs/05-quality/load-test-report.md §8.5`, `docs/06-security/search-threat-model.md`, `docs/09-learning/code-tour-GD5.md` Q3, `docs/05-quality/vn-frozen-queries-report.md`):**
   - Ghi nhận trung thực `legacy_3x` vòng 3 từng FAIL `>= 100 ms`; tối ưu lô thích ứng đạt cả `3` vòng `< 85 ms`; nêu thẳng giới hạn Tenant Token khi `api` bị chiếm quyền và plaintext LMDB trên đĩa; khoá SHA-256 trước khi chạy 36 truy vấn tiếng Việt mới đạt `31/36` (`5` ca trượt nguyên trạng).

---

## 2. Xác nhận Review Độc lập (`Code Reviewer` & `Security Reviewer`)

- **Security Reviewer Verdict:** `PASS` (`0` Critical/High/Medium). Đã xác nhận khoá `preauth->workspace` (`replacement.workspace_id === session.workspace_id`), chặn replay sau `logout` (`replaced_by_session_id === null`), chặn replay sau xoay tiếp (`replacement.revoked_at !== null`), trần cứng grace `<= 15_000 ms`, `0` Web Storage cho `BroadcastChannel`, và minh bạch ranh giới plaintext/compromised-API. **2 khuyến nghị hardening đã vá luôn trong đợt này:** (a) thu hồi cả `token_family_id` kèm advisory lock trong `logout()` + `RETURNING id` chống hồi sinh phiên khi race, và (b) thêm `revoked_age_ms >= -50` & `replacement.user_id === session.user_id`.
- **Code Reviewer Findings:** Phát hiện **1 P0 (`tenant-isolation.test.ts` thiếu `replaced_by_session_id` của `0021`)**, **4 P1 (poison-pill DLQ bypass, backlog gauge skipped on error + 120ms idle scan, stuck `loadingMore`, `logout()`/`selectWorkspace()` vs `refreshSession()` race)**, và **4 P2 (`SAVEPOINT` release/error, `limit=50` adaptive round-0 cap, `AUTH_REFRESH_GRACE_MS=""`, `sharedRefreshBroadcast` self-replay & transient 5xx cookie clear)** — **toàn bộ đã được sửa và kiểm chứng lại bằng full CI suite bên dưới.**

---

## 3. Báo cáo Trung thực ĐÃ CHẠY / CHƯA CHẠY (Sau Toàn bộ Chỉnh sửa Cuối)

| Hạng mục | Trạng thái | Lệnh & Kết quả Thực tế Quan sát Được |
|---|---|---|
| **Audit Deps, Docs Links & npm Audit** | **ĐÃ CHẠY** | `pnpm audit:deps` (`8` manifests: `0` gói cấm); `pnpm audit:docs` (`70` markdown files: `0` broken links); `pnpm audit --audit-level=high` (thoát `0`: `0` high/critical, `5` moderate dev-only). |
| **Lint / Format / Build / Typecheck** | **ĐÃ CHẠY** | `pnpm lint` (`0` lỗi); `pnpm format:check` (`All matched files use Prettier code style!`); `pnpm build` (all packages + Next.js webpack); `pnpm typecheck` (`7/7` packages đạt). |
| **Unit Tests** | **ĐÃ CHẠY** | `pnpm test:unit` — **`6` files / `31/31` passed** (`single-flight` `2/2`, `proxy-guard` `1/1`, `search-utils` `5/5`, `observability` `3/3`, `auth` `10/10`, `shared` `10/10`). |
| **Integration Tests (`CI=true`, 10 files)** | **ĐÃ CHẠY** | `CI=true TESTCONTAINERS_RYUK_DISABLED=true pnpm exec vitest run --project integration --maxWorkers=3` — **`10` files / `77/77` passed (`65,36 s`)**, gồm `tenant-isolation` (cập nhật `0021`), `auth-workspace` (`5/5` grace + reuse 2 chiều), `search` (`9/9`, poison-pill `DLQ` fallback, `36` câu đóng băng SHA-256 `31/36`), `ci-rls-check` (`5/5`), `wiki` (`10/10`), `docs-collab` (`11/11`), `large-channel-gd3c` (`5/5`), `chat-collab` (`7/7`), `chat-core` (`10/10`), `otel-outbox-trace` (`1/1`). |
| **Playwright E2E (`8` tests)** | **ĐÃ CHẠY** | `TESTCONTAINERS_RYUK_DISABLED=true pnpm test:e2e` — **`8/8` passed (`30,7 s`)**, bổ sung mới test `GlobalSearchModal` debounce + `AbortController` và test 2 tab cùng dùng một phiên đồng thời refresh không bị văng (`0` Web Storage). |
| **Benchmark GĐ5 Breakdown + Adaptive (`50k` × 3 vòng)** | **ĐÃ CHẠY** | `node scripts/run-benchmark-gd5.mjs --breakdown-only` (`0` cổng host): `p50` `29,94..31,98 ms`, **`p95` `63,98..67,92 ms` (< `85 ms`)**, **`p99` `68,97..75,59 ms` (< `200 ms`)** ([load-test-report.md §8.5](../../05-quality/load-test-report.md)). |
| **Benchmark Ghi Kênh nóng `20×100` (`3` vòng)** | **ĐÃ CHẠY** | `node scripts/run-benchmark-gd5.mjs --write-impact-only` (`0` cổng host): Normal `p95` `15,06 -> 19,60 ms` (`lag p95=69,06ms`); Hot `20×100` `p95` `222,38 -> 254,49 ms` (peak queue `507`), max Indexer throughput **`170,2 events/s`**, `5/5` Prometheus metrics xác minh trên HTTP `/metrics` ([load-test-report.md §8.6](../../05-quality/load-test-report.md)). |
| **4× Production Dockerfiles Build Verify** | **ĐÃ CHẠY** | `docker build` cho `api`, `gateway`, `worker`, `web` — **4/4 thoát mã `0`** (`api 347MB`, `gateway 292MB`, `worker 317MB`, `web 314MB`). |
| **Push Git / Mở PR / Triển khai Công khai** | **CHƯA CHẠY** | Đứng tại nhánh riêng `fix/GD5-hardening` với **8 commits** tách bạch theo từng mục (không `git push` tự động); triển khai công khai vẫn hoãn tới bước cuối theo [pre-deploy-checklist.md](../../07-operations/pre-deploy-checklist.md). |
