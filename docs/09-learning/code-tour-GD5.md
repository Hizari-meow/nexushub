# Code Tour Giai đoạn 5: Tìm kiếm Toàn cục Bảo mật ACL (Meilisearch + Fail-Closed PostgreSQL RLS) — Hướng dẫn Tự Học

**Tài liệu liên quan:** [ADR-0010](../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md), [ADR-0003](../03-architecture/adr/ADR-0003-search-engine-meilisearch-vs-opensearch-pgfts.md), [search-threat-model.md](../06-security/search-threat-model.md), [0020_search_gd5.sql](../../packages/db/migrations/0020_search_gd5.sql), [search.service.ts](../../apps/api/src/search/search.service.ts), [search-indexer.ts](../../apps/worker/src/search-indexer.ts), [meili-client.ts](../../packages/shared/src/meili-client.ts), [global-search-modal.tsx](../../apps/web/src/components/global-search-modal.tsx), [GD5-search-review.md](../08-project/gate-reviews/GD5-search-review.md)

---

## 1. Kiến trúc Tổng quan & Hai Luồng Trọng tâm

GĐ5 chọn mô hình **Hybrid Fail-Closed (`Meilisearch v1.12` + Hậu kiểm Live PostgreSQL `FORCE RLS`)**: Meilisearch lo tốc độ tìm kiếm BM25 tiếng Việt và lọc sơ bộ bằng `acl_tokens`, còn PostgreSQL là nguồn chân lý duy nhất để xác minh lại quyền đọc, trạng thái xoá mềm (`ADR-0012`) và vòng đời (`DRAFT` / `ARCHIVED`) trước khi nhả dù chỉ 1 kết quả hay gợi ý.

### Luồng 1: Đường Ghi Dữ liệu → Outbox Trigger → Worker Indexer → Meilisearch

```mermaid
flowchart LR
  Write["API Transaction<br/>(Tin nhắn / Kênh / Tài liệu /<br/>Wiki Page / Thành viên)"] -->|"Cùng Tx nghiệp vụ<br/>Ghi search_outbox_events +<br/>pg_notify / outbox:wakeup"| Outbox[("search_outbox_events")]
  Outbox -->|"Worker poll 120 ms / lô 100<br/>FOR UPDATE SKIP LOCKED<br/>(search_indexer_user + SAVEPOINT)"| Loader["applyVersionedSearchEvent<br/>Kiểm tra deleted_at, DRAFT, ARCHIVED<br/>+ watermark search_index_state"]
  Loader -->|"deleted_at != null hoặc<br/>DRAFT / ARCHIVED"| DeleteMeili["Meili DELETE document<br/>(MEILI_INDEXER_KEY)"]
  Loader -->|"Còn sống & PUBLISHED<br/>(gán *_folded + acl_tokens)"| UpsertMeili["Meili UPSERT document<br/>(MEILI_INDEXER_KEY)"]
```

### Luồng 2: Đường Tìm kiếm E2E, Hậu kiểm Fail-Closed & Thu hồi Quyền Tức thời

```mermaid
sequenceDiagram
  autonumber
  actor User as Người dùng (Cmd+K / REST)
  participant API as SearchController + AuthGuard
  participant PG as PostgreSQL (app_rls_user + FORCE RLS)
  participant Meili as Meilisearch (Mạng internal:true)

  User->>API: GET /api/v1/workspaces/:wsId/search?q=...
  API->>API: AuthGuard (JWT + Redis session/user revoke + live membership)
  API->>API: Rate limit (60 req/60s) + normalizeUserSearchQuery (<= 200 ký tự)
  API->>PG: withDedicatedClient -> Tx1: readEffectiveScopesSingleSqlTx (1 SQL UNION ALL)
  PG-->>API: { role, acl_tokens[] }
  API->>API: buildServerEnforcedFilter (STRICT_ACL_TOKEN_RE) + Ký Tenant Token HS256 (TTL 60s)
  API->>Meili: POST /indexes/nexushub_search/search (qForMeili đ->d + sentinel tags)
  Meili-->>API: Ứng viên hits[]
  Note over API,PG: Vòng lặp cursor (tối đa MAX_SEARCH_FETCH_ROUNDS = 3)<br/>trên cùng PoolClient -> Tx2 độc lập
  API->>PG: Tx2: postCheckHitsTx (kiểm ACTIVE lại + deleted_at IS NULL + LIVE ACL/DRAFT/ARCHIVED)
  alt PostgreSQL lỗi / gián đoạn
    PG--xAPI: Lỗi DB
    API-->>User: HTTP 503 SERVICE_UNAVAILABLE (Fail-Closed, 0 kết quả rò rỉ)
  else PostgreSQL xác minh xong
    PG-->>API: Chỉ trả verified hits + tiêu đề/nội dung sống
    API->>API: formatVerifiedHit (escape XSS + parse sentinel / buildFoldedAwareHighlight)
    API-->>User: SearchResultItem[] (titleSegments/snippetSegments -> React <mark>, 0 dangerouslySetInnerHTML)
  end
```

---

## 2. Bảy Hàm & Cơ chế Cốt lõi Cần Nắm

1. **Gom Phạm vi Quyền Bằng 1 Câu SQL (`UNION ALL`) & Dùng Chung `PoolClient` ([search.service.ts](../../apps/api/src/search/search.service.ts) — `readEffectiveScopesSingleSqlTx` & `withDedicatedClient`):**
   - Trước tối ưu, server chạy 4 truy vấn riêng để lấy kênh được phép, space wiki, tài liệu, và membership rồi checkout kết nối pool lần thứ 2 cho `postCheckHitsTx`.
   - Phiên bản tối ưu gộp phần đọc scope thành **1 câu SQL `UNION ALL`** (`Tx1`), sau đó tái sử dụng chính `PoolClient` đó mở `Tx2` cho `postCheckHitsTx`. Hai transaction vẫn độc lập hoàn toàn (`BEGIN ... SET LOCAL app.workspace_id ... COMMIT`) nên giữ nguyên ranh giới `FORCE RLS` mà không tốn thêm slot pool hay round-trip kiểm tra thừa.

2. **Dựng Biểu thức Lọc Tuyệt đối Ở Server + Ký Tenant Token HS256 ([search.service.ts](../../apps/api/src/search/search.service.ts) — `SearchService.buildServerEnforcedFilter` & [meili-client.ts](../../packages/shared/src/meili-client.ts) — `createMeiliWorkspaceTenantToken`):**
   - Input `q` của người dùng chỉ đưa vào trường `q`, **tuyệt đối không chạm chuỗi `filter`**.
   - `buildServerEnforcedFilter` kiểm tra `workspaceId` theo `STRICT_UUID_RE`, kiểm tra `typeFilter` theo enum `SearchEntityTypeSchema`, và lọc từng phần tử `acl_tokens` qua `STRICT_ACL_TOKEN_RE` trước khi ghép `(workspace_id = "...") AND acl_tokens IN [...]`.
   - Ngoài `MEILI_SEARCH_KEY` (chỉ có quyền `actions: ["search"]`), khi có `MEILI_SEARCH_KEY_UID`, API tự ký JWT HS256 **Tenant Token (`ttlSeconds = 60`)** nhúng `searchRules: { [indexUid]: { filter: "workspace_id = \"...\"" } }` làm lớp khoá cứng thứ hai ngay trong Meilisearch.

3. **Hậu kiểm Fail-Closed & Vòng lặp Phân trang Cursor ([search.service.ts](../../apps/api/src/search/search.service.ts) — `postCheckHitsTx` & `search`):**
   - `postCheckHitsTx` chạy batch query live trong PostgreSQL cho 4 nhóm thực thể (`messages`, `channels`, `documents/wiki_pages`, `workspace_memberships`), đồng thời **kiểm lại trạng thái `ACTIVE`** của user trong workspace ngay tại thời điểm hậu kiểm để bịt cả khe hở vài mili-giây khi quyền vừa bị thu hồi.
   - Bất kỳ lỗi DB nào ở bước hậu kiểm đều chuyển thành `ServiceUnavailableException` (`HTTP 503`), **tuyệt đối không trả hits thô từ Meilisearch**.
   - Nếu hàng loạt kết quả top đầu vừa mất quyền bị post-check loại bỏ, vòng lặp cursor tăng `rawOffset` trên thứ hạng Meilisearch tối đa `MAX_SEARCH_FETCH_ROUNDS = 3` vòng để lấp đủ trang `1` không làm user thấy trang trắng bất thường (`RSK-020`). Endpoint `/search/suggest` đi qua **chính xác cùng hàm `search()`** nên không thể rò rỉ gợi ý hay tổng đếm thô.

4. **Phân tách 3 Khóa Meilisearch & Từ chối Khởi động Khi Cấu hình Yếu ([prod-env.ts](../../packages/shared/src/prod-env.ts) — `assertProductionSecurityConfig` & [bootstrap-meili-keys.ts](../../scripts/bootstrap-meili-keys.ts)):**
   - `MEILI_MASTER_KEY` chỉ dùng một lần trong container `meili-init` lúc khởi tạo `MEILI_SEARCH_KEY` và `MEILI_INDEXER_KEY`.
   - `assertProductionSecurityConfig("api")` chặn ngay nếu thấy `MEILI_MASTER_KEY` hoặc `MEILI_INDEXER_KEY` trong env của API; `assertProductionSecurityConfig("worker")` chặn `MEILI_MASTER_KEY`; cả hai đều từ chối khoá mẫu (`*_dev_*`) ngoài `development`/`test`.

5. **Worker Outbox Indexer Quyền Tối thiểu & Chống Ghi đè Sự kiện Cũ ([search-indexer.ts](../../apps/worker/src/search-indexer.ts) — `applyVersionedSearchEvent` & `processSearchOutboxBatch`):**
   - Kết nối bằng role `search_indexer_user` dưới `FORCE RLS` (không có quyền đọc `password_hash`, `failed_login_attempts`, `locked_until` của bảng `users`).
   - Trước khi ghi đè chỉ mục, kiểm tra bảng `search_index_state` theo `version`: nếu đã có bản mới hơn (`last_version >= event.version`) thì bỏ qua; nếu `deleted_at IS NOT NULL` hoặc `DRAFT`/`ARCHIVED` thì gửi lệnh xoá tài liệu khỏi Meilisearch và lưu watermark tombstone `is_deleted = TRUE` để sự kiện cũ tới muộn không thể "hồi sinh" dữ liệu đã xoá.
   - `processSearchOutboxBatch` dùng `SAVEPOINT sp_search_evt` trên **chính `claimClient` đang giữ khoá `FOR UPDATE`** (sửa deadlock khi chạy song song `DELETE workspaces`).

6. **Tái Lập Chỉ mục & Kiểm tra Nhất quán Dữ liệu ([search-indexer.ts](../../apps/worker/src/search-indexer.ts) — `reindexSearchFromPostgres` & `checkSearchIndexConsistency`):**
   - Dùng truy vấn gộp theo lô hằng số trên toàn workspace (`collectCanonicalWorkspaceSearchDocs`) + ghi từng lô `5.000` tài liệu vào Meilisearch để tránh N+1.
   - Cho phép vận hành đối khớp tập ID (`id`, `workspace_id`, `kind`) giữa `PG` vs `Meilisearch` (`missingInMeiliIds`, `unexpectedInMeiliIds`) qua `pnpm search:check-consistency` và tự chữa lành idempotent qua `pnpm search:reindex` (còn tính đúng đắn ACL và nội dung sống luôn do `postCheckHitsTx` cưỡng chế tại thời điểm truy vấn).

7. **Tìm kiếm Tiếng Việt & Chống XSS Đầu ra Độc lập ([search-utils.ts](../../packages/shared/src/search-utils.ts) & [global-search-modal.tsx](../../apps/web/src/components/global-search-modal.tsx)):**
   - `foldVietnameseSearchText` chuẩn hoá NFD, thay **`đ -> d, Đ -> D`**, hạ chữ thường và gộp khoảng trắng cho cả 2 cột chỉ mục `title_folded` / `content_folded` và chuỗi `qForMeili`.
   - Khi trả kết quả, API yêu cầu Meilisearch bọc từ khớp bằng sentinel chứa nonce ngẫu nhiên per-instance (`__NH_HL_O_<hex>__`), thoát HTML trước qua `parseSentinelHighlight` (hoặc tái tạo khớp theo word offset từ bản có dấu sống bằng `buildFoldedAwareHighlight`), và UI `GlobalSearchModal` render hoàn toàn bằng mảng `<mark>` / `<span>` React — **0 `dangerouslySetInnerHTML`**.

---

## 3. Tự Kiểm tra Hiểu Bài (8 Câu Hỏi & Đáp Án)

1. **Tại sao bắt buộc phải hậu kiểm (`postCheckHitsTx`) trên PostgreSQL dù Meilisearch đã lọc bằng `acl_tokens` và Tenant Token?**
   - *Đáp án:* Vì đồng bộ PG -> Outbox Worker -> Meilisearch mang tính bất đồng bộ (`~50–170 ms`). Nếu một user vừa bị thu hồi quyền khỏi kênh riêng/workspace, hoặc quản trị viên vừa xoá/chuyển trang Wiki sang `DRAFT`/`ARCHIVED` trước khi Worker xử lý xong outbox, Meilisearch vẫn tạm thời giữ tài liệu/token cũ. `postCheckHitsTx` đọc trực tiếp PostgreSQL live (dưới `FORCE RLS`) sẽ cắt đứt 100% ứng viên hết quyền ngay tức thì và fail-closed (`HTTP 503`) nếu DB lỗi.
2. **Tại sao input của người dùng KHÔNG BAO GIỜ được ghép trực tiếp vào biểu thức `filter` của Meilisearch?**
   - *Đáp án:* Nếu nội suy chuỗi `q` hoặc tham số query trực tiếp vào `filter` của Meilisearch (ví dụ `acl_tokens = "${userInput}"`), kẻ tấn công có thể chèn dấu ngoặc kép/toán tử `") OR (workspace_id != "..."` để vượt filter lọc theo kênh hoặc rò dữ liệu tenant khác (filter injection). Vì vậy `buildServerEnforcedFilter` chỉ nhận `workspaceId` đã khớp `UUID`, `typeFilter` qua Zod enum, và danh sách `acl_tokens` truy vấn từ PG qua `STRICT_ACL_TOKEN_RE`.
3. **Vì sao phải tách 3 khóa `MEILI_MASTER_KEY`, `MEILI_INDEXER_KEY`, `MEILI_SEARCH_KEY` và thêm Workspace Tenant Token HS256 — và ranh giới mà chúng KHÔNG bảo vệ là gì?**
   - *Đáp án:* Phân tách 3 khóa áp dụng nguyên tắc tối thiểu đặc quyền theo **thao tác**: `MEILI_SEARCH_KEY` cấp cho `api` bị Meilisearch chặn ghi/xóa index và chặn tạo khóa (`actions: ["search"]`); `MEILI_INDEXER_KEY` của `worker` bị chặn quản trị `/keys`; chỉ `MEILI_MASTER_KEY` trong bước `meili-init` một lần mới tạo được khóa mới. Tenant Token HS256 (`ttlSeconds = 60`) khóa cứng `workspace_id` trong token gửi sang Meilisearch như một lớp ràng buộc bổ sung chống lỗi code gửi nhầm hoặc client giả mạo filter workspace khác.
   - **Giới hạn quan trọng (KHÔNG bảo vệ được):** (1) **Nếu bản thân container `api` bị chiếm quyền (RCE / lộ env hoặc RAM)**, kẻ tấn công **vẫn đọc được toàn bộ chỉ mục của mọi workspace**, vì chính `api` đang nắm giữ cả `MEILI_SEARCH_KEY` lẫn `MEILI_SEARCH_KEY_UID` (có thể gọi search trực tiếp bằng `MEILI_SEARCH_KEY` không lọc workspace hoặc tự ký Tenant Token cho bất kỳ `workspace_id` nào); (2) **Meilisearch lưu toàn bộ văn bản đã lập chỉ mục ở dạng văn bản thuần (plaintext) trong LMDB trên volume đĩa** (`/meili_data`), nên nếu đĩa/volume host bị đọc trực tiếp thì Tenant Token không bảo vệ được — bắt buộc phải phân quyền thư mục `chmod 700`, mã hóa đĩa/volume và khóa mạng `internal: true` (chi tiết tại [search-threat-model.md](../06-security/search-threat-model.md)). Tương tự về các đánh đổi giới hạn thời gian ở tầng xác thực (cửa sổ ân hạn `3.000 ms` khi xoay Refresh Token — cấp các `accessToken` 15 phút gắn phiên kế nhiệm trong `<= 3 s` với `cookies: null`), xem thêm `RSK-040` tại [risk-register.md](../08-project/risk-register.md) và [code-tour-GD2b.md §2](./code-tour-GD2b.md).
4. **Cơ chế chống "hồi sinh dữ liệu đã xoá" (`zombie document`) khi Worker xử lý sự kiện Outbox đến lệch thứ tự hoạt động như thế nào?**
   - *Đáp án:* Bảng `search_index_state` lưu `(workspace_id, entity_type, entity_id, last_indexed_version, is_deleted)`. Khi `applyVersionedSearchEvent` chạy, nó so sánh `event.version` với `last_indexed_version`: nếu đã có bản mới hơn (hoặc `is_deleted = TRUE` đã xoá ở tombstone phiên bản `>=`), sự kiện cũ bị bỏ qua không bao giờ ghi ngược vào Meilisearch.
5. **Tại sao `search_indexer_user` không dùng role `app_rls_user` hay superuser, và được giới hạn quyền ở tầng SQL ra sao?**
   - *Đáp án:* `search_indexer_user` chỉ phục vụ lập chỉ mục nên chỉ có `SELECT` đúng các cột cần thiết trên `messages`, `channels`, `documents`, `wiki_pages`, `workspace_memberships`, và chỉ đọc `(id, email, display_name, status)` của bảng `users` — **cấm đọc hoàn toàn** `password_hash`, `failed_login_attempts`, `locked_until` — đồng thời mọi bảng tenant vẫn bật `FORCE RLS` yêu cầu `SET LOCAL app.workspace_id`.
6. **Vì sao GĐ5 vẫn chọn cơ chế sentinel nonce + React `<mark>` thay vì nhận thẳng HTML `<em>` từ Meilisearch?**
   - *Đáp án:* Nội dung chat và tên trang do user nhập có thể chứa thẻ `<img onerror=...>`, `<script>` hoặc chính chuỗi thẻ đánh dấu giả mạo. Nếu Meilisearch bọc sẵn `<em>` rồi frontend dùng `dangerouslySetInnerHTML`, XSS có thể lọt qua khi highlight hoặc bị phá HTML khi crop giữa thẻ. Dùng nonce ngẫu nhiên sinh lúc khởi động `SearchService` để tách token, thoát mọi HTML, rồi render qua `<span>` / `<mark>` thuần React loại bỏ hoàn toàn bề mặt tấn công XSS.
7. **Giải pháp phân trang khi hậu kiểm loại bỏ một phần kết quả hoạt động ra sao để tránh trang 1 bị rỗng (`RSK-020`)?**
   - *Đáp án:* Server bám sát **cursor = `rawOffset`** trên bảng xếp hạng gốc của Meilisearch, mỗi vòng kéo tối đa `batchSize` ứng viên, hậu kiểm PG, và lặp tối đa `MAX_SEARCH_FETCH_ROUNDS = 3` vòng cho tới khi thu đủ `limit` mục hợp lệ hoặc Meilisearch cạn kết quả — vừa tránh trang trắng trang đầu, vừa giới hạn công việc tối đa `O(3)` vòng tránh DoS khi user mất quyền gần hết workspace.
8. **Sự khác biệt giữa cách GĐ5 xử lý `DRAFT`, bản ghi đã xoá và trang Wiki `ARCHIVED` là gì?**
   - *Đáp án:* Cả bản ghi xoá mềm (`deleted_at IS NOT NULL`, `ADR-0012`), trang `DRAFT` và `ARCHIVED` đều bị loại hoàn toàn khỏi Meilisearch để mặc định không xuất hiện trong kết quả/gợi ý/snippet. Riêng khi người dùng chủ động bật cờ `includeArchived=true`, `searchArchivedWikiPagesTx` truy vấn trực tiếp bảng `wiki_pages` trong PostgreSQL (giới hạn `200` trang gần nhất) qua chính `computeEffectiveDocRoleFromRow` để giữ an toàn tuyệt đối mà không làm phình chỉ mục Meilisearch.
