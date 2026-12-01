# Gate Review Giai đoạn 4b: Vá GĐ4a & Hệ thống Wiki Phân cấp Cộng tác

**Nhánh thực hiện:** `feat/GD4b-wiki` *(tách từ `main` `cee07b4` sau CI #9 xanh; mở PR và chờ CI xanh trước khi merge vào `main`)*  
**Ngày kiểm tra:** 2026-12-01  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`, `[VAI: Performance Engineer]`

---

## 1. Review Độc lập (Lỗi Thật Đã Phát hiện & Sửa trong Đợt này)

1. **`[Security/RLS Bug #1 — FORCE RLS Chặn Hàm Compaction Metadata]` `list_compaction_candidate_docs` trả rỗng dưới `nexushub_schema_owner`:**
   - *Phát hiện:* Khi viết test cho ngưỡng kích thước `DOC_COMPACT_MIN_BYTES` (Vá Bước 0.5), `compactAllPendingDocs` trả `0` tài liệu được nén mặc dù có bản ghi trong `doc_yjs_updates`. Nguyên nhân: các migration `0007+` chạy bằng `nexushub_schema_owner` (không phải superuser), trong khi `doc_yjs_updates` bật **`FORCE ROW LEVEL SECURITY`**, làm các hàm `SECURITY DEFINER` không đặt `app.workspace_id` bị RLS chặn sạch dòng.
   - *Cách xử lý:* Trong [0016_doc_compaction_triggers_and_lag.sql](../../../packages/db/migrations/0016_doc_compaction_triggers_and_lag.sql), chuyển các hàm quét candidate/lag sang PL/pgSQL đặt cờ cục bộ `set_config('app.compaction_meta_scan', '1', true)` đi kèm policy hẹp `FOR SELECT TO nexushub_schema_owner` — không mở đọc `update_blob` bên ngoài hàm tổng hợp.

2. **`[Perf #2 — 10.000-Page Wiki Tree Nested Loop FORCE RLS (`7.208 ms -> 161,93 ms`)]`:**
   - *Phát hiện:* Chạy benchmark GĐ4b ([run-benchmark-gd4b.ts](../../../scripts/run-benchmark-gd4b.ts)) phát hiện tải cây `1.000` trang chỉ mất `93 ms` nhưng lên `10.000` trang vọt lên **`7.208,68 ms`** (`~7,2 s`) do PostgreSQL lặp Nested Loop `LEFT JOIN` qua 5 bảng bật `FORCE RLS` (`users` × 2, `doc_acls`, `guest_resource_grants` × 2) cộng thêm subquery `EXISTS` trong `ensureSpaceVisibleTx`.
   - *Cách xử lý:* Tách tải `doc_acls` theo `userId`, chỉ truy vấn `guest_resource_grants` khi `wsRole === 'GUEST'`, phân giải tên người dùng theo lô `ANY($uuid[])` một lần, và short-circuit `CASE WHEN` trong `ensureSpaceVisibleTx` ([wiki.service.ts](../../../apps/api/src/wiki/wiki.service.ts)). Độ trễ `10.000` trang giảm **44,5×** xuống **`161,93 ms`** (`47,47 ms` ở `1.000` trang).

3. **`[DB/API Bug #3 — PoolClient Concurrent Query & Sai Tên Cột Membership]`:**
   - *Phát hiện:* Khi chạy `tests/integration/wiki.test.ts` lần đầu, PostgreSQL phát cảnh báo `Calling client.query() when the client is already executing a query` tại `getPage` (`Promise.all` trên cùng 1 `PoolClient`), đồng thời `getOwnerTransferSuggestions` và `revokeMember` tham chiếu nhầm `wm.created_at` thay vì cột thật `wm.joined_at` trong `workspace_memberships`.
   - *Cách xử lý:* Tuần tự hoá truy vấn trên cùng transaction client và sửa sang `wm.joined_at`.

4. **`[E2E/Auth Race #4 — Refresh Token Replay Race & Import Strict pnpm]`:**
   - *Phát hiện:* Trong `tests/e2e/collab-docs.spec.ts`, import trực tiếp `"ws"` bị pnpm strict resolution chặn khi chạy Playwright (`Cannot find package 'ws'`); đồng thời ở `tests/e2e/wiki.spec.ts`, gọi `fetch('/api/v1/auth/refresh')` ngay sau `goto('/workspaces/...')` gây đụng độ xoay vòng refresh token với `ensureAccessToken()` của React.
   - *Cách xử lý:* Dùng `WsClient` từ `@nexushub/gateway` và bỏ điều hướng dư thừa trước khi tạo Guest invite trong Playwright.

5. **`[CI Flake Prevention #5]`:** Loại bỏ ngưỡng phụ thuộc tốc độ runner CI (`rangeCalls < burstCount * 3` từng làm CI #6 đỏ `40 < 40`, và `latenciesMs < 200ms`), thay bằng [single-flight.test.ts](../../../apps/gateway/src/single-flight.test.ts) dùng async barrier kiểm tra chính xác nguồn chỉ gọi `1` lần khi trùng đồng thời.

---

## 2. Phạm vi Bảo lưu / Ngoài GĐ4b (Để Sau)

- **Chưa triển khai trong GĐ4b (theo phạm vi thu hẹp):** Wiki Templates, visual text diff giữa các snapshot, inline paragraph comments, module thông báo đa kênh đầy đủ, và tìm kiếm toàn cục Meilisearch (GĐ5).

---

## 3. Báo cáo Trung thực ĐÃ CHẠY / CHƯA CHẠY

| Hạng mục | Trạng thái | Lệnh & Kết quả Thực tế |
|---|---|---|
| **BƯỚC 0 Vá GĐ4a (`7/7` commits)** | **ĐÃ CHẠY** | `0288707`, `d12e2fb`, `cf2e0a1`, `cf6bef4`, `4c32e26`, `952e814`, `704dec3` trên nhánh `feat/GD4b-wiki`. |
| **Migrations (`0016` + `0017`) × 2 lần** | **ĐÃ CHẠY** | `pnpm db:migrate` × 2 dưới `nexushub_schema_owner` (`rolsuper=false, rolbypassrls=false`), lần 2 `none (up to date)`. |
| **Audit Deps & Docs** | **ĐÃ CHẠY** | `pnpm audit:deps` (`0` gói cấm), `pnpm audit:docs` (`Checked 60 markdown files: 0 broken links`). |
| **Lint / Format / Build / Typecheck** | **ĐÃ CHẠY** | `pnpm lint` (`0` lỗi), `pnpm format:check` (`100%` đạt), `pnpm build` (tất cả workspace packages + `next build --webpack`), `pnpm typecheck` (`7/7` đạt). |
| **Unit Tests** | **ĐÃ CHẠY** | `pnpm test:unit` — **`5` files / `23/23` passed** (`single-flight` `2/2`, `auth` `10/10`, `shared` `8/8`, `observability` `2/2`, `proxy-guard` `1/1`). |
| **Integration Tests (`CI=true`)** | **ĐÃ CHẠY** | `CI=true TESTCONTAINERS_RYUK_DISABLED=true pnpm test:integration` — **`9` files / `63/63` passed** (`auth-workspace` `5/5`, `large-channel-gd3c` `5/5`, `chat-collab` `7/7`, `otel-outbox-trace` `1/1`, `docs-collab` `11/11`, `chat-core` `10/10`, `tenant-isolation` `13/13`, `ci-rls-check` `5/5`, `wiki` `6/6`). |
| **Playwright E2E (`5` specs)** | **ĐÃ CHẠY** | `TESTCONTAINERS_RYUK_DISABLED=true pnpm test:e2e` — **`5/5` passed** (`22.7s`, gồm `collab-docs.spec.ts` DOM XSS & `wiki.spec.ts`). |
| **Benchmark GĐ4b (`1k/10k` tree, backlinks, `10k` stale scan)** | **ĐÃ CHẠY** | `node --experimental-strip-types scripts/run-benchmark-gd4b.ts` — chi tiết tại [load-test-report.md §7](../../05-quality/load-test-report.md#7-kết-quả-đo-hiệu-năng-gđ4b-wiki-1k--10k-cây-trang-backlinks-acl--stale-worker). |
| **GĐ5 Search & Notifications / Merge `main` / CI GitHub PR mới** | **CHƯA CHẠY** | Chủ đích dừng tại cuối GĐ4b chờ mở PR nhánh `feat/GD4b-wiki` và CI GitHub chạy xanh. |
