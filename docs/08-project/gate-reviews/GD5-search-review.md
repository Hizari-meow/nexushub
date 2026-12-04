# Gate Review Giai đoạn 5: Tìm kiếm Toàn cục Bảo mật ACL (Meilisearch + PostgreSQL Fail-Closed RLS)

**Nhánh thực hiện:** `feat/GD5-search` *(tách từ `main` sau GĐ6 chuẩn bị triển khai; chờ mở PR và CI xanh trước khi merge vào `main`)*  
**Ngày kiểm tra:** 2026-12-04  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`, `[VAI: Performance Engineer]`

---

## 1. Review Độc lập & Các Lỗi Thật Đã Phát hiện + Sửa trong GĐ5

1. **`[Security/Authz Bug #1 — RESOURCE_TYPE Sai Tên Khi Đọc ACL Guest Cho Tài liệu]`:**
   - *Phát hiện:* Trong hàm đọc phạm vi quyền [search.service.ts](../../../apps/api/src/search/search.service.ts) (`readEffectiveScopesSingleSqlTx` và `readEffectiveScopesLegacyMultiQuery`), nhánh `guest_resource_grants` ban đầu so sánh `gr.resource_type = 'DOCUMENT'` trong khi toàn hệ thống GĐ4a (`docs.service.ts` / `0015`) lưu `'DOC'`. Nếu giữ nguyên `'DOCUMENT'`, tài khoản Guest được cấp quyền xem một tài liệu riêng lẻ không nhận được token `doc:<id>` từ Meilisearch.
   - *Cách xử lý:* Chuẩn hoá về `gr.resource_type = 'DOC'` và giữ bộ test xác minh Guest tìm thấy đúng tài liệu được cấp trong [tests/integration/search.test.ts](../../../tests/integration/search.test.ts).

2. **`[DB Deadlock Bug #2 — Worker Search Indexer Mở 2 Kết nối Trên Cùng Giao dịch Khóa `FOR UPDATE`]`:**
   - *Phát hiện:* `processSearchOutboxBatch` trong [search-indexer.ts](../../../apps/worker/src/search-indexer.ts) mở transaction `claimClient` giữ khoá `FOR UPDATE SKIP LOCKED` trên `search_outbox_events`, rồi lại gọi `applyVersionedSearchEvent` mượn một kết nối pool thứ hai đọc/ghi `search_index_state`. Khi benchmark song song tạo/xoá nhiều workspace (`ON DELETE CASCADE` vào `search_outbox_events`), hai kết nối tranh lock gây deadlock/treo cleanup.
   - *Cách xử lý:* Thêm tham số `existingTxClient` vào `applyVersionedSearchEvent` dùng `SAVEPOINT sp_search_evt` tái sử dụng chính `claimClient`, loại bỏ hoàn toàn hai kết nối giữ khoá lồng nhau.

3. **`[Worker/Perf Bug #3 — N+1 Queries Khi Reindex & Check Consistency Quy mô 50.000 Tài liệu]`:**
   - *Phát hiện:* `collectCanonicalWorkspaceSearchDocs` trước đây gọi `loadLiveEntityForSearchTx` lặp từng dòng khiến tác vụ `reindexSearchFromPostgres` và `checkSearchIndexConsistency` phát sinh hàng trăm nghìn truy vấn PostgreSQL ở quy mô `50.000` bản ghi.
   - *Cách xử lý:* Viết lại `collectCanonicalWorkspaceSearchDocs` thành truy vấn gộp theo lô hằng số trên toàn workspace (`messages`, `channels`, `documents + wiki_pages`, `doc_snapshots`, `doc_yjs_updates`, `workspace_memberships`) và chia lô upsert Meilisearch `5.000` tài liệu/batch.

4. **`[Frontend Bundler Bug #4 — Rò Node Builtin `node:crypto` Vào Webpack Client Bundle]`:**
   - *Phát hiện:* Việc re-export module tạo Tenant Token HS256 (`node:crypto`) từ root barrel `@nexushub/shared` làm `next build --webpack` của `apps/web` lỗi khi đóng gói Client Component `GlobalSearchModal`.
   - *Cách xử lý:* Tách `packages/shared/src/meili-client.ts` thành subpath exports riêng `@nexushub/shared/meili-client` chỉ nạp từ phía server (`apps/api`, `apps/worker`, `scripts`), giữ client bundle sạch 100%.

5. **`[Vietnamese Query Bug #5 — Biến đổi `đ/Đ` Phía Query & Đánh giá Trung thực Giới hạn Từ Ngắn / Tiếng Lóng]`:**
   - *Phát hiện:* Dù chỉ mục lưu `title_folded` / `content_folded` (`đ -> d`), Meilisearch v1.12 khi tìm từ có chứa chữ `đ` trên trường gốc đôi lúc lệch điểm nếu không gập `đ -> d` ở truy vấn đầu vào.
   - *Cách xử lý:* Chuyển đổi `đ -> d, Đ -> D` cho `qForMeili` trước khi gửi Meilisearch, đạt `56/56` trên tập cơ sở và `21/21` trên tập truy vấn tiếng Việt độc lập chuẩn (`IND-01..IND-21`); đồng thời ghi nhận trung thực 2 ca biên không vượt qua từ khoá ngắn `IND-22` (tiếng lóng `ko`/`dc`) và `IND-23` (lỗi gõ từ 3 ký tự `dya` dưới ngưỡng fuzzy `5` ký tự).

6. **`[Container Hardening Bug #6 — Đủ `HEALTHCHECK`, `COOKIE_SECURE`, và Cách ly Khóa Trên Compose Production]`:**
   - *Phát hiện:* Khi dựng [scripts/run-benchmark-gd5.mjs](../../../scripts/run-benchmark-gd5.mjs) trong mạng Docker Compose nội bộ, `api` và `worker` thiếu `HEALTHCHECK` trong Dockerfile để `depends_on: service_healthy` chờ đúng lúc; đồng thời xác nhận `assertProductionSecurityConfig` chặn `MEILI_MASTER_KEY` và `MEILI_INDEXER_KEY` không thể lọt vào môi trường `api`.
   - *Cách xử lý:* Hoàn thiện `HEALTHCHECK` ở Dockerfile, cập nhật [deployment-guide.md](../../04-operations/deployment-guide.md) bổ sung bước `meili-init` và bảng mặc định GĐ5 Search, và ghi nhận giới hạn `LIMIT 200` cho tìm `ARCHIVED` cùng khuyến nghị `mem_limit >= 1 GiB` Meilisearch trong `RSK-037`.

---

## 2. Phạm vi Ngoài GĐ5 & Bảo lưu Vận hành

- **Chưa triển khai trong GĐ5:** Module Thông báo hợp nhất (Unified Notifications) chưa thực hiện; mở rộng `ARCHIVED` vượt `200` trang gần nhất hiện giữ là giới hạn có chủ đích bảo vệ RAM (`RSK-037`).
- **Triển khai công khai (Internet/HTTPS):** Vẫn hoãn tới bước cuối cùng theo danh sách tại [pre-deploy-checklist.md](../../07-operations/pre-deploy-checklist.md).

---

## 3. Báo cáo Trung thực ĐÃ CHẠY / CHƯA CHẠY

| Hạng mục | Trạng thái | Lệnh & Kết quả Thực tế |
|---|---|---|
| **Audit Deps, Docs & npm** | **ĐÃ CHẠY** | `pnpm audit:deps` (`8` manifests: `0` gói cấm); `pnpm audit:docs` (toàn bộ markdown `0` liên kết hỏng); `pnpm audit --audit-level=high` (`0` high/critical, `5` moderate). |
| **Lint / Format / Build / Typecheck** | **ĐÃ CHẠY** | `pnpm lint` (`0` lỗi), `pnpm format:check` (`All matched files use Prettier code style!`), `pnpm build` (cả Next.js `next build --webpack` + all packages), `pnpm typecheck` (`7/7` workspace packages đạt). |
| **Unit Tests** | **ĐÃ CHẠY** | `pnpm test:unit` — **`6` files / `30/30` passed** (`single-flight` `2/2`, `proxy-guard` `1/1`, `search-utils` `5/5`, `observability` `2/2`, `auth` `10/10`, `shared` `10/10`). |
| **Integration Tests (`CI=true`)** | **ĐÃ CHẠY** | `CI=true TESTCONTAINERS_RYUK_DISABLED=true pnpm exec vitest run --project integration --maxWorkers=3` — **`10` files / `76/76` passed** (`search.test.ts` `8/8`: `56/56` cơ sở + `21/21` truy vấn độc lập chuẩn + 2 ca biên `IND-22`, `IND-23` ghi nhận trung thực). |
| **Playwright E2E (`6` specs)** | **ĐÃ CHẠY** | `TESTCONTAINERS_RYUK_DISABLED=true pnpm test:e2e` — **`6/6` passed (`32.7s`)**, bao gồm [tests/e2e/search.spec.ts](../../../tests/e2e/search.spec.ts) (`Cmd+K`, highlight `<mark>`, điều hướng phím, thu hồi quyền không rò rỉ). |
| **Benchmark GĐ5 Mạng Nội bộ Docker Compose (`3` vòng × `1k/10k/50k`)** | **ĐÃ CHẠY** | `node scripts/run-benchmark-gd5.mjs` (`0` cổng host-mapped; [load-test-report.md §8](../../05-quality/load-test-report.md#8-kết-quả-đo-hiệu-năng-gđ5-search--mạng-nội-bộ-docker-compose-thật-1k--10k--50k-3-vòng)): `50k` E2E `p50=52,73..57,47 ms`, `p95=90,87..100,68 ms`, `p99=114,54..139,12 ms`; SQL tối ưu giảm `p50 -1,49..-4,70 ms`; Outbox sync lag `p95=143,71 ms`; `sendMessage` vẫn `6` SQL. |
| **Docker Build Verify (4 Dockerfiles Production)** | **ĐÃ CHẠY** | `docker build` cho `apps/api/Dockerfile`, `apps/gateway/Dockerfile`, `apps/worker/Dockerfile`, `apps/web/Dockerfile` (`node:22-alpine`, non-root) — **4/4 thoát mã `0`**. |
| **Unified Notifications & Public Deploy / Merge `main` / CI GitHub PR** | **CHƯA CHẠY** | Unified Notifications chưa triển khai; triển khai công khai vẫn hoãn theo [pre-deploy-checklist.md](../../07-operations/pre-deploy-checklist.md); dừng tại `feat/GD5-search` chờ mở PR & merge trên GitHub khi CI xanh. |
