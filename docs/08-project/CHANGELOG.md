# Changelog — NexusHub

Tất cả thay đổi đáng chú ý của dự án được ghi lại tại đây theo quy ước [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.14.1] — Vá Cứng GĐ5 Tìm kiếm, Đánh giá Độc lập Tiếng Việt & Phối hợp Refresh Đa Tab (2026-12-04)
### Fixed & Hardened
- `[Search/Perf & SPIKE-03B]` Phân rã độ trễ theo 6 chặng trên `50.000` tài liệu × `100/300/500` scopes và đối chiếu trung thực PASS/FAIL với `SPIKE-03B` (`p95 < 100 ms`, cảnh báo `>= 85 ms`) tại [load-test-report.md §8.5](../05-quality/load-test-report.md#85-đối-chiếu-passfail-với-tiêu-chí-khoá-trước-spike-03b-phân-rã-độ-trễ-theo-chặng--tối-ưu-lô-ứng-viên-50000-tài-liệu-3-vòng); tối ưu lô ứng viên thích ứng (`adaptive`: vòng 0 `25` hits cho `limit=20` thay vì `60` + dừng sớm `format`) đưa `p50` giảm `20,8%–26,4%` (`29,94..31,98 ms`) và cả 3 vòng đều đạt **`p95 = 63,51..70,59 ms < 85 ms`** / **`p99 = 68,97..75,59 ms < 200 ms`**.
- `[Worker/Hot-Channel & Observability]` Phát hiện nút cổ chai gọi `addDocuments([doc]) + waitForTask()` từng dòng (`< 16 ev/s`) khi bắn kênh nóng `20 × 100`; nâng cấp `MeiliBatchCollector` gom lô `batchSize=100` nâng thông lượng Indexer lên tối đa **`170,2 events/s`** (kèm fallback từng dòng để cô lập poison-pill vào `retry_count` / `DLQ`, luôn cập nhật backlog gauge trong `finally` và hạ tần suất quét rảnh xuống `>= 5s`), bổ sung `5` metrics Prometheus `nexushub_search_outbox_*` + `2` cảnh báo [alerts.yml](../../deploy/prometheus/alerts.yml), và đo `sendMessage` Trước/Sau tại [load-test-report.md §8.6](../05-quality/load-test-report.md#86-tác-động-ghi-tin-nhắn-sendmessage-dưới-tải-thường--kênh-nóng-20--100-hàng-đợi-outbox-thông-lượng-indexer--giám-sát) (`7` SQL/DML server gồm `6` API + `1` trigger `INSERT`, tải thường `p95 15,06 -> 19,60 ms`, kênh nóng `222,38 -> 254,49 ms`).
- `[Security/Threat Model & Checklist]` Bổ sung [search-threat-model.md](../06-security/search-threat-model.md), sửa đáp án Câu 3 [code-tour-GD5.md](../09-learning/code-tour-GD5.md) nêu rõ giới hạn Tenant Token khi `api` bị chiếm quyền và việc LMDB `/meili_data` lưu văn bản thuần, đồng thời siết [pre-deploy-checklist.md §3.3](../07-operations/pre-deploy-checklist.md#3-đối-chiếu-giới-hạn-bộ-nhớ-mem_limit-với-thiết-kế-phòng-cộng-tác--hành-vi-sát-trần) (quyền thư mục `chmod 700`, mã hoá đĩa LUKS2/KMS, `mem_limit`, `0` cổng Meilisearch, `search:reindex` + `check-consistency` sau khôi phục).
- `[VN Eval/Test Matrix]` Khoá cứng SHA-256 (`6e821a63...`) bộ **36 truy vấn tiếng Việt mới hoàn toàn** ([vn-frozen-queries.json](../../tests/fixtures/vn-frozen-queries.json)) trước khi chạy không tinh chỉnh: đạt **`31/36` (`86,1%`)**, ghi nhận trung thực cả `5` ca trượt tại [vn-frozen-queries-report.md](../05-quality/vn-frozen-queries-report.md) và nêu rõ `IND-01..21` chỉ mang tính hồi quy; lập ma trận đối chiếu đầy đủ [search-test-matrix.md](../05-quality/search-test-matrix.md) cùng các test bổ sung (`GUEST` tìm `type=MEMBER`, `type=CHANNEL`, `restrictedArchivedWiki`, xoá mềm không sót snippet, out-of-order `UPSERT` bản sống, control chars, `search_indexer_user` `42501`, poison-pill `DLQ`).
- `[Web/Search UI]` Gắn `AbortController` cho cả tìm kiếm lẫn phân trang `handleLoadMore` trong [global-search-modal.tsx](../../apps/web/src/components/global-search-modal.tsx) và [api-client.ts](../../apps/web/src/lib/api-client.ts) (`debounce 200ms`, huỷ socket cũ khi gõ/đóng, reset `loadingMore` sạch khi bị huỷ), kiểm chứng bằng Playwright E2E tại [tests/e2e/search.spec.ts](../../tests/e2e/search.spec.ts).
- `[Auth/Multi-Tab Refresh]` Migration `0021_auth_refresh_grace_select.sql` (cấp `SELECT replaced_by_session_id` cho `auth_lookup_user`) + `pg_advisory_xact_lock(hashtextextended($1, 0))` + `clock_timestamp()` trong [auth.service.ts](../../apps/api/src/auth/auth.service.ts) tạo **cửa sổ ân hạn ngắn `3.000 ms`** (`AUTH_REFRESH_GRACE_MS`, chặn `preauth->workspace`, chặn sau xoay tiếp hoặc sau `logout`, chỉ cấp khi cùng scope ACTIVE) kết hợp Web Locks API (`navigator.locks`) + `BroadcastChannel` thuần RAM trong [api-client.ts](../../apps/web/src/lib/api-client.ts) (`0` Web Storage `RSK-025`); phủ test cả 2 chiều trên [auth-workspace.test.ts](../../tests/integration/auth-workspace.test.ts) (`tenant-isolation.test.ts` cập nhật `0021`) và E2E 2 tab đồng thời [auth-workspace.spec.ts](../../tests/e2e/auth-workspace.spec.ts).

## [0.14.0] — Giai đoạn 5: Tìm kiếm Toàn cục Bảo mật ACL & Đo Mạng Nội bộ Compose (2026-12-04)
### Added & Changed (SPIKE-03B -> BƯỚC 2 GĐ5 Search -> BƯỚC 3 Review)
- `[Spike & Corpus/VN]` Đánh giá thực nghiệm [SPIKE-03B](../05-quality/spike-03b-report.md) trên `50.000` tài liệu (`Meilisearch v1.12` + hậu kiểm PostgreSQL fail-closed được chốt trong [ADR-0003](../03-architecture/adr/ADR-0003-search-engine-meilisearch-vs-opensearch-pgfts.md) và [ADR-0010](../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md)); bổ sung **24 truy vấn tiếng Việt độc lập** ([search-vn-corpus.ts](../../packages/shared/src/search-vn-corpus.ts)) ngoài nguồn sinh corpus và gập `đ -> d, Đ -> D` cho cả chỉ mục lẫn truy vấn.
- `[Security/3-Key Split & Tenant Token]` Tách 3 khóa Meilisearch (`MEILI_MASTER_KEY` chỉ dùng lúc `meili-init`, `MEILI_INDEXER_KEY` cho `worker`, `MEILI_SEARCH_KEY` chỉ-tìm + Workspace Tenant Token HS256 TTL `60 s` cho `api`), cô lập `meilisearch` trong mạng `internal: true` (`0` cổng host-mapped trong [docker-compose.prod.yml](../../docker-compose.prod.yml)), cứng hoá kiểm tra khi khởi động trong [prod-env.ts](../../packages/shared/src/prod-env.ts) và [deployment-guide.md §5–6](../04-operations/deployment-guide.md).
- `[DB/Worker/Indexer]` Migration `0019_search_indexer_role_bootstrap.sql` & `0020_search_gd5.sql`: tạo `search_outbox_events`, `search_index_state`, và role tối thiểu `search_indexer_user` dưới `FORCE RLS` (bị chặn đọc `users.password_hash`/`locked_until`). Worker [search-indexer.ts](../../apps/worker/src/search-indexer.ts) lọc sạch bản ghi đã xoá mềm (`ADR-0012`), `DRAFT`, `ARCHIVED` khỏi chỉ mục, dùng `SAVEPOINT sp_search_evt` chống deadlock `FOR UPDATE`, gộp truy vấn bulk không N+1 và cung cấp CLI `pnpm search:reindex` & `pnpm search:check-consistency`.
- `[API/Web]` Triển khai `SearchModule` ([search.service.ts](../../apps/api/src/search/search.service.ts), [search.controller.ts](../../apps/api/src/search/search.controller.ts)) đọc phạm vi quyền bằng **1 câu SQL `UNION ALL`** + dùng chung 1 `PoolClient` với `postCheckHitsTx` fail-closed (`HTTP 503` khi DB lỗi), dựng filter tuyệt đối phía server qua `STRICT_ACL_TOKEN_RE`, phân trang cursor `MAX_SEARCH_FETCH_ROUNDS = 3`, chia chung đường dẫn cho `/search/suggest`, giới hạn `60 req/60s` (`429 Retry-After`), và modal `Cmd+K` ([global-search-modal.tsx](../../apps/web/src/components/global-search-modal.tsx)) dựng highlight `<mark>` bằng đoạn React không dùng `dangerouslySetInnerHTML`.
- `[QA/Benchmark/Docs]` Bổ sung [tests/integration/search.test.ts](../../tests/integration/search.test.ts) (`8/8`), [tests/e2e/search.spec.ts](../../tests/e2e/search.spec.ts), benchmark nội bộ Docker Compose 3 vòng (`1k/10k/50k`, `0` cổng host-mapped) tại [load-test-report.md §8](../05-quality/load-test-report.md#8-kết-quả-đo-hiệu-năng-gđ5-search--mạng-nội-bộ-docker-compose-thật-1k--10k--50k-3-vòng), [pre-deploy-checklist.md](../07-operations/pre-deploy-checklist.md) (`BYPASSRLS`, `uid=100`, Meilisearch), [code-tour-GD5.md](../09-learning/code-tour-GD5.md), [GD5-search-review.md](./gate-reviews/GD5-search-review.md), và cập nhật [risk-register.md](./risk-register.md) (`RSK-004`, `010`, `015`, `020`, `021`, thêm `RSK-037`).

## [0.13.0] — Vá GĐ4b & Chuẩn bị Triển khai Production GĐ6 (2026-12-02)
### Fixed & Hardened (Bước 0 Vá GĐ4b: 6/6 Commits Độc lập)
- `[Security/Authz]` Siết phân quyền `DRAFT` trong Space `RESTRICTED` cho admin ngoài Space và chặn `403` khi Workspace Admin gọi `/docs/:id` sửa/phân quyền trang `ARCHIVED`; bổ sung ma trận test trên mọi đường vào Wiki (`/docs/:id`, `/docs/:id/acls`, `/wiki/pages/:id`, `/ws/docs/:docId`, Named Versions list/preview/restore, Backlinks, Spaces/Tree).
- `[Wiki/Ownership]` Migration `0018_wiki_owner_non_guest.sql`: trigger PostgreSQL `enforce_wiki_page_integrity` & `enforce_published_wiki_doc_owner` cấm `GUEST` làm owner Wiki; `WorkspaceService.revokeMember` và `POST /workspaces/:wsId/leave` ưu tiên chuyển cho Workspace `OWNER` trước và tự động đưa các trang `PUBLISHED` sang `ARCHIVED` (kèm `audit_logs`) nếu workspace không còn thành viên hợp lệ.
- `[Wiki/Scale]` Nâng cấp `GET /wiki/spaces/:spaceId/tree` hỗ trợ `parentId` (`root`/UUID), `limit`, `offset`, `childCount`, `hasMore`, `nextOffset` và giao diện tải nhánh con lười trên [wiki/page.tsx](../../apps/web/src/app/workspaces/[workspaceId]/wiki/page.tsx); giảm payload `10.000` trang từ `7.362.383 B` → `14.214 B` (`518×`) và DOM Chromium từ `202,2 ms` → `0,6 ms`; xác nhận mọi truy vấn chạy trong cùng `withTenantTx` (`FORCE RLS`) và hằng số câu SQL (không N+1).
- `[Gateway/Docs]` Bổ sung integration test mất `ctrl:revoke` (do unsubscribe hoặc rớt `redisSub`) trên trang Wiki khi Archive / gỡ quyền Space `RESTRICTED`, chứng minh vòng rà quyền định kỳ `30 s` và hook Redis reconnect hạ quyền / đóng `4003` chính xác.
- `[Ops/Hygiene]` Chặn `pnpm seed:demo` chạy trong `NODE_ENV=production` ([seed-guard.ts](../../packages/shared/src/seed-guard.ts)) kèm test subprocess; thống nhất trường `backlinksCount` (giữ `visibleCount`), thu hẹp `cross-spawn` override về `^7.1.0` (`0` high/critical), dọn `README.md` và bổ sung `RSK-029..032` vào [risk-register.md](./risk-register.md).

### Added (Bước 1 GĐ6: Triển khai Production Đa Nền tảng)
- `[Containers/CI]` 4 Multi-stage non-root Dockerfiles (`apps/api/Dockerfile` `347 MB`, `apps/gateway/Dockerfile` `292 MB`, `apps/worker/Dockerfile` `316 MB`, `apps/web/Dockerfile` `314 MB`), [.dockerignore](../../.dockerignore), và job `docker-build-verify` trong [.github/workflows/ci.yml](../../.github/workflows/ci.yml).
- `[Compose/Caddy/Security]` [docker-compose.prod.yml](../../docker-compose.prod.yml) (mạng `internal: true` cách ly PG/Redis/Worker, giới hạn CPU/RAM, `read_only: true`, bước `migrate` dưới `nexushub_schema_owner`), [Caddyfile.prod](../../deploy/caddy/Caddyfile.prod) (TLS HTTPS tự động, `request_body 2MB`, HSTS/CSP `frame-ancestors 'none'`/`nosniff`, khoá `404` cho `/internal*` & `/metrics`), [.env.production.example](../../.env.production.example), từ chối khởi động khi thiếu/yếu bí mật hoặc `COOKIE_SECURE=false` ngoài dev ([prod-env.ts](../../packages/shared/src/prod-env.ts)), và giới hạn body Express (`API_MAX_BODY_SIZE=1mb`).
- `[Backup/Ops/Scripts]` [backup-pg.sh](../../scripts/backup-pg.sh) (giữ ACL role tối thiểu), bài kiểm tra khôi phục thật [verify-backup-restore.mjs](../../scripts/verify-backup-restore.mjs), CLI [bootstrap-admin.ts](../../scripts/bootstrap-admin.ts), [smoke-test-prod.mjs](../../scripts/smoke-test-prod.mjs), Prometheus [alerts.yml](../../deploy/prometheus/alerts.yml), [deployment-guide.md](../04-operations/deployment-guide.md), [runbook.md](../04-operations/runbook.md), [code-tour-GD6.md](../09-learning/code-tour-GD6.md) và [GD6-deploy-readiness-review.md](./gate-reviews/GD6-deploy-readiness-review.md).

## [0.12.0] — Giai đoạn 4b (Thu hẹp): Vá GĐ4a & Hệ thống Wiki Phân cấp Cộng tác (2026-12-01)
### Fixed & Hardened (Bước 0 GĐ4a: 7/7 Commits Độc lập)
- `[Security/CRDT XSS]` Cấm payload XSS từ client Yjs thô ngay tại Gateway (`findUnsafeYjsUpdateReason` kiểm node/mark/href ngoài allowlist trước `readSyncMessage`, đóng `4003 UNSAFE_CRDT_PAYLOAD`), làm sạch lại ở phía render (`SafeLinkExtension` + `sanitizeRenderDocHref`), kiểm chứng bằng raw Yjs integration test & Playwright DOM check.
- `[Security/Awareness]` Gateway ghi đè `userId`/`name` trong Yjs Awareness trực tiếp từ phiên DB đã xác thực (`Users` lookup), giới hạn `4 KiB`/frame (`4009 AWARENESS_TOO_LARGE`) & `30` frames/`5s` (`AWARENESS_RATE_LIMITED`).
- `[Gateway/Limits]` Đưa toàn bộ ngưỡng bảo vệ (`YJS_MAX_FRAME_BYTES=256KiB`, `YJS_MAX_DOC_BYTES=5MiB`, `YJS_RATE_LIMIT_MAX=240/5s`, `YJS_MAX_ROOMS_PER_GATEWAY=1000`, `YJS_ROOM_IDLE_TTL_MS=300000`) ra cấu hình mặc định tại [deployment-guide.md §5](../04-operations/deployment-guide.md#5-giá-trị-cấu-hình-mặc-định-khi-triển-khai-production-defaults); sửa `scheduleRoomEvictionIfEmpty` luôn flush trước khi huỷ và giữ phòng nếu còn pending updates; ghi công thức ước tính RAM cho `N` phòng.
- `[Worker/Compaction]` Migration `0016_doc_compaction_triggers_and_lag.sql`: bổ sung trigger compaction theo kích thước (`>= 256 KiB`) lẫn số lượng (`>= 20`), vá lỗi thật `FORCE ROW LEVEL SECURITY` chặn `nexushub_schema_owner` đọc danh sách candidate trong `SECURITY DEFINER` (`app.compaction_meta_scan`), thêm `inspectDocCompactionLag` + cảnh báo log & 4 metrics Prometheus trên `/metrics`.
- `[QA/Report]` Loại bỏ ngưỡng phụ thuộc wall-clock/CPU (`rangeCalls < burstCount * 3`, `latenciesMs < 200ms`) khỏi khẳng định đỏ/xanh CI, thay bằng unit test single-flight barrier ([single-flight.test.ts](../../apps/gateway/src/single-flight.test.ts)) và bất biến giao đủ `seq`/SQL hằng số; tách bạch micro-benchmark loopback `0,80 ms` khỏi độ trễ mạng thật trong [load-test-report.md](../05-quality/load-test-report.md).

### Added & Verified (GĐ4b Wiki — Phạm vi Thu hẹp)
- `[DB/RLS]` Migration `0017_wiki_gd4b.sql`: tạo `wiki_spaces`, `wiki_space_members`, `wiki_pages`, `wiki_page_links` bật `ENABLE + FORCE ROW LEVEL SECURITY`; 3 triggers cưỡng chế owner `PUBLISHED` phải `ACTIVE` và chống vòng lặp cây cha-con; `ON DELETE RESTRICT` chống xoá cha tạo mồ côi; cấp quyền tối thiểu 5 cột SELECT + 2 cột UPDATE (`is_stale`, `updated_at`) cho `worker_system_user`.
- `[API/Worker]` Triển khai `WikiModule` (`/api/v1/workspaces/:wsId/wiki/*`), hợp nhất ACL Space vào `DocsService.resolveEffectiveDocRoleTx` (ẩn `DRAFT`, hạ `ARCHIVED` về `VIEWER` live qua `ctrl:revoke`), đồng bộ backlinks hai chiều kèm lọc nguồn nghiêm ngặt cho Guest/non-member, xem trước Named Versions (`GET .../versions/:versionId`), Worker job `markStaleWikiPages` hỗ trợ đồng hồ giả lập, và chuyển giao owner hàng loạt/khi `revokeMember` đóng `RSK-009`.
- `[Web/QA/Benchmark]` Thêm UI `/workspaces/[wsId]/wiki` & `/workspaces/[wsId]/wiki/[pageId]` cùng nút Xem trước version trên Docs; vượt qua `wiki.test.ts` (`6/6`), Playwright E2E hai người dùng + Guest (`wiki.spec.ts`), và benchmark GĐ4b tối ưu tải cây `10.000` trang từ `7.208 ms` xuống **`161,93 ms`**.

## [0.11.0] — Giai đoạn 4a: Vá GĐ3c & Soạn thảo Cộng tác TipTap MIT + Yjs CRDT (2026-11-30)
### Fixed & Improved (Bước 0 GĐ3c: 5/5 Commits)
- `[Load Test/Perf]` Tách riêng `API`, `Worker`, `Gateway` và `4` tiến trình Driver Shard trong [run-load-test-gd3c.ts](../../scripts/run-load-test-gd3c.ts), chứng minh công cụ sinh tải không nghẽn (`CPU <= 31,8%`) mà chính Gateway đơn lẻ bão hoà CPU (`77,3–87,4%`), sửa kết luận điểm gãy `p95 > 300 ms` nằm giữa `500` WS (`191,48 ms`) và `800` WS (`321,57 ms`); đo lại đủ 5 mốc dưới đúng cấu hình mặc định tại [deployment-guide.md §5](../04-operations/deployment-guide.md#5-giá-trị-cấu-hình-mặc-định-khi-triển-khai-production-defaults) (`500 WS` `p95=149,53ms`).
- `[DB/Concurrency]` Migration `0014_channel_member_buckets.sql`: thay đếm thành viên đơn dòng bằng 16-bucket sharded counter (`channel_member_buckets`) kèm trigger giảm tranh chấp bão join/leave 250 thao tác (`p95 908,6 -> 429,8 ms`, `0` deadlock/`0` drift).
- `[Security/SQL]` Bổ sung test chứng minh non-member/guest không kích hoạt được Redis `SUBSCRIBE` và bị cắt khi gỡ khỏi kênh lớn; xác nhận `ChatService.sendMessage` giữ đúng `6` câu SQL (`3` tx + `3` nghiệp vụ).

### Added (Bước 1–3 GĐ4a: Collaborative Docs)
- `[DB/RLS]` Migration `0015_collab_docs_gd4a.sql`: tạo `documents`, `doc_acls` (`OWNER`/`EDITOR`/`COMMENTER`/`VIEWER`), `doc_yjs_updates` (`BIGSERIAL id`, bỏ `seq`), `doc_snapshots`, `doc_named_versions` với `ENABLE + FORCE ROW LEVEL SECURITY`, phân quyền cột tối thiểu cho `worker_system_user`, `list_compaction_candidate_docs(INTEGER)` (`SECURITY DEFINER`), nâng `CI-RLS-CHECK` và test cô lập tenant (`12/12`).
- `[API/Docs]` Xây dựng `DocsService`, `DocsController` (`/api/v1/workspaces/:wsId/docs*`) và `InternalDocsController`: CRUD tài liệu `WORKSPACE`/`RESTRICTED`, cập nhật & gỡ ACL phát `ctrl:revoke` (`DOC_ROLE_CHANGED` / `DOC_ACCESS_REVOKED`), Named Versions (lưu mốc & khôi phục bằng update Yjs mới không xoá lịch sử), và chia lô ghép `mergeUpdatesInChunks` tránh suy giảm $O(K^2)$.
- `[Gateway/Worker]` Cài đặt phòng Yjs `/ws/docs/:docId` (`earlyQueue`, `loadingRooms`, subscribe trước đọc DB + `gw_sync_step1`, batch 400 ms + `DOC_MSG_FLUSH`, giới hạn 256 KiB/frame & 5 MiB state, rate limit per-`(doc, user)`, backpressure `4008`), kiểm ACL từng frame ghi (`decoded.structs/ds` cho `SyncStep2`), phát ACK `StateVector`, rà soát định kỳ khi mất `ctrl:revoke`; Worker `compactDocumentUpdates` khoá `pg_advisory_xact_lock` và chỉ xoá đúng `WHERE id = ANY($mergedIds)`.
- `[Web/Security]` Tích hợp TipTap MIT 100% (`StarterKit`, `Collaboration`, `CollaborationCursor`, `Link`) + `y-indexeddb` offline/tự bù + xoá cache cục bộ khi bị thu hồi quyền, lọc XSS (`isAllowedDocLinkUrl`, `sanitizePastedDocHtml`), header CSP chặt tại `next.config.ts`, lập bảng kiểm toán 51 gói MIT tại [dependency-policy.md](../06-security/dependency-policy.md).
- `[QA/Docs]` Bổ sung bộ integration Spike 02 A–E + **250-round multi-GW fuzz test** (`docs-collab.test.ts` `6/6`), Playwright E2E hai trình duyệt (`collab-docs.spec.ts`), benchmark GĐ4a (`1k/10k/50k`), [code-tour-GD4a.md](../09-learning/code-tour-GD4a.md), [GD4a-collab-docs-review.md](./gate-reviews/GD4a-collab-docs-review.md) và cập nhật [risk-register.md](./risk-register.md).

## [0.10.0] — Giai đoạn 3c (Thu hẹp): Vá GĐ3b, Kênh lớn > 300 Thành viên & Đo tải Đa mốc (2026-11-30)
### Fixed & Hardened (Bước 0: 5/5 Commit Khép GĐ3b)
- `[Chat/Ordering]` Migration `0012_mutation_versions.sql`: bổ sung `edit_version` và `reaction_version` đơn điệu kèm `FOR UPDATE` khoá dòng khi sửa/reaction; nâng cấp `ChannelReorderBuffer` theo quy tắc **delete-wins** và chống reaction "ma" (kiểm chứng bằng 50 vòng xáo trộn thứ tự qua 2 Outbox Relay song song).
- `[Gateway/Cache]` Gắn khoá epoch Redis `inv:msg:{wsId}:{chId}:{seq}` + Lua script `LUA_CONDITIONAL_CACHE_PUT` ngăn hydrate `batch-range` đang bay ghi đè bản sửa mới hơn hoặc tin đã xoá vào cache 5s (`fetchBatchAndCacheSafely` vẫn giữ dòng chảy `chat.message` cho viewer mới).
- `[Security/Privacy]` Kiểm toán toàn bộ đường đọc tin đã xoá mềm (`getMessages`, `afterSeq`, `getThreadReplies` parent/items, Internal API, Gateway cache, `unread-summary`, danh sách kênh), redact triệt để `content`, `mentionChannel`, `mentionedUserIds`, `reactions`, ban hành [ADR-0012](../03-architecture/adr/ADR-0012-deleted-message-retention.md).
- `[Perf/Benchmark]` Đo lại kênh nóng `5` vòng lặp mỗi cấu hình (`scripts/run-benchmark-hot-channel.ts`), phân tách ACK (`50.16ms` p50) vs Post-ACK Relay/Hydrate (`89.05ms` p50) giải thích trung thực vì sao WS E2E giữ ở `152.00ms` p50, và chứng minh rate limit `10 tin/5s` chặn chính xác `300/500` lượt vượt ngưỡng (`429` ở `16.28ms` p50).
- `[Reliability/Security]` Nâng cấp `RateLimitService` fallback sang bộ nhớ cục bộ có trần `10.000` khoá (siết 50% ngưỡng cho login IP và chat send) khi Redis lỗi `ECONNREFUSED`, ban hành [ADR-0013](../03-architecture/adr/ADR-0013-rate-limit-redis-fallback.md).

### Added & Verified (Bước 1–3: Kênh lớn, Pull Presence, Backpressure & Đo tải Thật)
- `[DB/API]` Migration `0013_channel_member_counts.sql`: thêm `channels.member_count` duy trì bằng statement triggers; `checkChannelAccessInternal` trả `isLargeChannel` & `presenceMode` (`> 300`); bổ sung pull presence endpoint `GET /api/v1/workspaces/:wsId/channels/:chId/presence`.
- `[Worker/Gateway]` Outbox Relay xuất sự kiện kênh theo topic hẹp `ws:{wsId}:ch:{chId}:events`; Gateway chỉ subscribe topic khi `0 -> 1` và unsubscribe khi `1 -> 0`, fan-out theo `channelSubscribers` (`O(active)`), pull-only presence cho kênh `> 300` vs debounced push `350ms` cho kênh `<= 300`, và ngắt backpressure `4008 SLOW_CONSUMER` không làm nghẽn client khoẻ.
- `[Load Test/Docs]` Thực thi [run-load-test-gd3c.ts](../../scripts/run-load-test-gd3c.ts) đa mốc `100 / 300 / 500 / 800 / 1.000` WS (3 vòng/mốc) trên kênh `5.000` thành viên: đạt `500/500` (`p95 = 174.32ms`) & `800/800` (`p95 = 243.78ms`) và định vị rõ nghẽn CPU Event Loop đơn luồng ở `1.000/1.000` (`p95 = 328.08ms`); cập nhật [load-test-report.md](../05-quality/load-test-report.md), [capacity-assumptions.md](../03-architecture/capacity-assumptions.md), `RSK-001`/`RSK-008`, [code-tour-GD3c.md](../09-learning/code-tour-GD3c.md) và [GD3c-large-channel-review.md](./gate-reviews/GD3c-large-channel-review.md).

## [0.9.0] — Giai đoạn 3b: Chat Cộng tác & Hoàn thiện Độ tin cậy GĐ3a (2026-11-29)
### Added & Changed (Bước 0: 7/7 Commit Hoàn thiện GĐ3a)
- `[Gateway/Hydrate]` Gộp hydrate theo lô `(workspaceId, channelId, dải seq)` qua `POST /internal/v1/chat/messages/batch-range` kèm Redis single-flight lock + cache 5s (giảm từ `100 -> 36` lần gọi trên 2 GW và `200 -> 60` lần trên 4 GW cho burst 50 tin).
- `[Gateway/Security]` Thêm rà soát định kỳ `WS_CHANNEL_REVALIDATE_INTERVAL_MS` (`30s`) + ngay khi Redis reconnect (`subscriptions/revalidate`) để thu hồi thành viên bền vững kể cả khi mất `ctrl:revoke`.
- `[Client/WS]` Thêm `createWsHeartbeatWatchdog` phát hiện rớt TCP âm thầm quá 2 chu kỳ heartbeat (kèm test proxy TCP blackhole không gửi `FIN`/`RST`).
- `[API/Perf]` Tối ưu `ChatService.sendMessage` bằng **single-CTE `WITH`** cuối transaction (từ `157.17 -> 205.09 msg/s` và ACK `p95` `328.74 -> 253.61 ms` ở benchmark 20 senders × 100 tin), thêm rate limit Redis per-`(channel, user)` (`10 tin/5s`), cập nhật [ADR-0011](../03-architecture/adr/ADR-0011-channel-sequence-and-unread-accounting.md) & `RSK-018`.
- `[DB/Worker]` Migration `0010_idempotency_ttl_cleanup.sql`: thêm index `created_at`, hàm `SECURITY DEFINER cleanup_expired_idempotency_keys(30, 5000)`, job Worker hằng ngày và tính dung lượng tại [capacity-assumptions.md](../03-architecture/capacity-assumptions.md).
- `[Security/Docs]` Khoá chặt `/api/v1/internal/*` (`404`) qua [proxy-guard.ts](../../apps/web/src/lib/proxy-guard.ts), bổ sung [deployment-guide.md](../04-operations/deployment-guide.md) §4, thêm `RSK-027` & `RSK-028` vào [risk-register.md](./risk-register.md) (`0.4.0`).

### Added (GĐ3b: Chat Cộng tác)
- `[DB/Security]` Migration `0011_chat_collab_gd3b.sql`: mở rộng partitioned `messages` (`parent_message_id`, `also_send_to_channel`, `edited_at`, `deleted_at`, `reply_count`, `mention_channel`), tạo `message_reactions`, `message_mentions` (FK kép `(message_id, message_created_at)`), và `read_cursors` với `ENABLE + FORCE ROW LEVEL SECURITY`; nâng `CI-RLS-CHECK` lên `>= 14` bảng và cập nhật tenant isolation tests.
- `[API/Gateway/Shared]` Hỗ trợ đầy đủ chỉnh sửa tin (chỉ tác giả), xoá mềm giữ tombstone `seq` (tác giả/admin kênh/workspace admin), thread `parent_message_id` + `also_send_to_channel`, reactions chống trùng lặp (`ON CONFLICT DO NOTHING`), mention `@user` đúng thành viên kênh & `@channel` giới hạn Admin, `read_cursors` + `unread-summary` + `mute`; mở rộng `ChannelReorderBuffer` đệm mutation đến trước tin gốc theo `seq` và Gateway vô hiệu hoá cache 5s khi có cập nhật.
- `[Web/E2E/Docs]` Nâng cấp Chat UI với action bar Sửa/Xoá/Reaction, Thread Drawer, `@mention` picker, nút Tắt tiếng & Unread/Mention Sidebar badges; Playwright E2E 2 người dùng pass; thêm `pnpm seed:demo`, làm mới CV-ready [README.md](../../README.md), [code-tour-GD3b.md](../09-learning/code-tour-GD3b.md), và [GD3b-chat-collab-review.md](./gate-reviews/GD3b-chat-collab-review.md).

## [0.8.0] — Giai đoạn 3a: Chat Lõi Realtime, Idempotency, Outbox Relay & Bù tin (2026-11-28)
### Added
- `[DB/Security]` Migration `0009_chat_core.sql`: thêm `channels.dm_pair_key` + unique index DM, tạo bảng `message_idempotency_keys` tách khỏi bảng partitioned `messages` với `ENABLE + FORCE ROW LEVEL SECURITY` và `GRANT SELECT, INSERT` cho `app_rls_user`; cập nhật `CI-RLS-CHECK` (`>= 11` bảng `workspace_id`) và isolation tests.
- `[API/Chat]` Cài đặt `ChatService`, `ChatController` & `InternalChatController`: gửi/nhận tin trên `PUBLIC`, `PRIVATE`, `DM` theo nguyên tắc **lưu-trước-phát-sau** với `9` SQL statements `O(1)` bất kể cỡ kênh; idempotency `client_message_id` xử lý an toàn cả đua 100 request đồng thời không gây lỗ hổng `seq`; phân tách `joined` vs `browsePublic`, nút Tham gia, gỡ thành viên phát `ctrl:revoke` (`CHANNEL_ACCESS_REVOKED`) và chặn đọc lịch sử mới; phân trang lịch sử `beforeSeq` và bù tin `afterSeq`.
- `[Worker/Gateway]` Nâng cấp `startOutboxRelayLoop` (`outbox:wakeup` + backup poll `75ms` + retry khi lỗi Redis Pub/Sub) và `apps/gateway` (subscribe `ws:{wsId}:events`, khử trùng theo `(wsId, channelId, seq)`, hydrate nội dung qua Internal API, `ws.heartbeat` kèm `channelSeqs`, và tự gửi `last_seq` xuống client khi Redis reconnect).
- `[Shared/Web]` Bổ sung `ChannelReorderBuffer` trong `@nexushub/shared`, giao diện Chat tối giản tại [page.tsx](../../apps/web/src/app/workspaces/[workspaceId]/page.tsx) (kênh đã tham gia, duyệt kênh công khai, DM, trạng thái đang gửi/đã gửi/lỗi gửi lại, tự bù tin khi mất mạng) và runtime config [route.ts](../../apps/web/src/app/api/runtime-config/route.ts).
- `[QA/Benchmark]` Chuyển toàn bộ kịch bản `SPIKE-01` (A, B, C 100x trùng, D nhiều relay song song) + gỡ thành viên + `O(1)` 50/500/5.000 thành test integration thường trực [chat-core.test.ts](../../tests/integration/chat-core.test.ts); Playwright E2E 2 người dùng nhắn nhau + giả lập mất mạng tại [auth-workspace.spec.ts](../../tests/e2e/auth-workspace.spec.ts); benchmark `scripts/run-benchmark-gd3a.ts` đo thật 300 vòng/cỡ đạt `p95 = 18.255–24.276 ms`.
- `[Docs]` Viết [code-tour-GD3a.md](../09-learning/code-tour-GD3a.md) (sơ đồ + 8 câu tự kiểm tra) và [GD3a-chat-core-review.md](./gate-reviews/GD3a-chat-core-review.md).

## [0.7.1] — Hoàn thiện Bảo mật GĐ2b (Bước 0: 6/6 mục hoàn tất) (2026-11-28)
### Security & Changed
- `[Web/Auth]` Chuyển `accessToken` sang bộ nhớ JS (`inMemoryAccessToken`) kèm silent refresh cookie `HttpOnly` khi reload trang; E2E xác nhận `localStorage` & `sessionStorage` rỗng `0` key; đóng `RSK-025`.
- `[Auth/RateLimit]` Chuyển khoá đăng nhập sang cooldown tăng dần theo cặp `(emailHash, ip)` (`30s → 120s → 480s → 900s`) trên Redis, loại bỏ khoá DB toàn cục để attacker không thể khoá DoS tài khoản của người khác từ IP lạ.
- `[DB/Auth]` Migration `0008_auth_lookup_column_grants.sql`: thu hồi `SELECT password_hash` khỏi `auth_lookup_user`, cấp `GRANT` chặt theo từng cột và dùng hàm `SECURITY DEFINER` `public.auth_verify_user_lookup(TEXT)`; bổ sung test kiểm tra quyền qua `pg_catalog`.
- `[Security/Test]` Ghim JWT `aud` (`nexushub-api`), bổ sung test `alg: none`/hết hạn/sai `iss`-`aud`, thiếu CSRF/Referer, invite hết hạn/sai email, WS ticket TTL, và đo 20 lần thu hồi WS live (`p50=11.80ms`, `p95=16.98ms`, `max=19.03ms <= 2s`).
- `[Cookies/Docs]` Dùng tiền tố `__Host-nexushub_refresh` & `__Host-nexushub_csrf` (`Path=/`, `Secure=true`, `SameSite=Lax`) khi `COOKIE_SECURE=true`, tài liệu hoá tại [deployment-guide.md](../04-operations/deployment-guide.md); sửa link hỏng và thêm `pnpm audit:docs` vào CI.

---

## [0.7.0] — Giai đoạn 2b: Identity, Workspace, RBAC, Guest Isolation & WS Ticket (2026-11-28)
### Added
- `[DB/Security]` Migration `0006_auth_role_bootstrap.sql` (tạo role hẹp `auth_lookup_user` `NOSUPERUSER NOBYPASSRLS`) và `0007_identity_and_workspace.sql` (tạo `users`, `auth_identities`, `workspace_memberships`, `workspace_invites`, `refresh_sessions`, `guest_resource_grants`, `audit_logs` với `ENABLE + FORCE ROW LEVEL SECURITY`, `audit_logs` append-only cho `app_rls_user`, và `GRANT UPDATE` theo cột cho `auth_lookup_user`).
- `[API/Auth]` Cài đặt đầy đủ luồng Auth hai bước (`preauth` → `select-workspace`), `argon2id` (`memoryCost: 19_456`, `timeCost: 2`, `parallelism: 1`) + `DUMMY_ARGON2_HASH` anti-enumeration timing, rate limit 2 lớp Redis (IP + cặp `(emailHash, ip)` ngưỡng 5 tránh khoá DoS ở lần 5, DB soft-lock ở lần 10), xoay vòng cookie `HttpOnly` Refresh Token + phát hiện tái sử dụng thu hồi cả `token_family_id`, `CsrfGuard` (`Origin`/`Referer` + double-submit `X-CSRF-Token`), và hợp đồng `OidcAuthAdapter`.
- `[API/RBAC]` Cài đặt Workspace Picker, tạo workspace kèm `#general`, link mời dùng 1 lần lưu SHA-256 (`accepted_at IS NULL`), `AuthGuard` truy vấn membership live qua `withTenant`, `RolesGuard`, cô lập `GUEST` theo `guest_resource_grants` (kèm placeholder `/search` & `/wiki/pages/:pageId/backlinks` trả `404` khi không có quyền), và thu hồi thành viên phát sự kiện `ctrl:revoke` qua Redis Pub/Sub.
- `[Gateway/WS]` Cài đặt xác thực WebSocket tại `apps/gateway`: chặn CSWSH qua `ALLOWED_WS_ORIGINS` (`403`), tiêu thụ one-time WS ticket bằng Redis `GETDEL` (`4001 INVALID_OR_USED_TICKET`), đệm `earlyQueue` trước `await`, gia hạn `auth.refresh`, timeout theo `tokenExp + 60s`, và đóng socket ngay (`<= 2s`) khi nhận `ctrl:revoke` (`USER_REVOKED`).
- `[Web/E2E]` Xây dựng các màn hình Auth & Workspace (`/register`, `/login`, `/workspaces`, `/workspaces/[workspaceId]`, `/invite/[token]`), Dynamic API Proxy [route.ts](../../apps/web/src/app/api/v1/[...path]/route.ts), unit tests (`12/12`), integration tests Testcontainers (`21/21`), và Playwright E2E test (`tests/e2e/auth-workspace.spec.ts` chạy bởi `scripts/run-e2e.mjs` và gắn vào `.github/workflows/ci.yml`).
- `[Docs/Governance]` Bổ sung [code-tour-GD2b.md](../09-learning/code-tour-GD2b.md), [GD2b-identity-workspace-review.md](./gate-reviews/GD2b-identity-workspace-review.md), [deployment-guide.md](../04-operations/deployment-guide.md), checklist PR bắt buộc cho bảng mới có `workspace_id`, và `RSK-023`..`RSK-025` trong [risk-register.md](./risk-register.md).

### Security & Fixes
- `[Security]` Sửa `WorkspaceService.backlinksPlaceholder` yêu cầu kiểm tra grant của `GUEST` trên chính tài nguyên đích (`404 NOT_FOUND`) và lọc kênh `PRIVATE` cho non-member.
- `[Ops]` Bắt buộc mật khẩu `nexushub_schema_owner` / `nexushub_owner` / DB pools / `JWT_SECRET` chỉ đọc từ biến môi trường khi `NODE_ENV` khác `development`/`test` (kèm integration test kiểm chứng).

---

## [0.6.2] — Xác nhận CI GitHub Xanh, Nâng cấp Major (a)/(b)/Vitest 5 & Khoá Partition/Migration (2026-11-27)
### Verified
- `[CI]` Xác nhận GitHub Actions workflow `.github/workflows/ci.yml` (Run #1 trên `6311e54`, `1m 58s`) chạy xanh toàn phần trên `ubuntu-latest`.

### Changed
- `[Deps/a]` Nâng cấp `eslint@10.15.0` (`@eslint/js@10.0.1`), `next@16.4.6` (Turbopack), bổ sung `@next/eslint-plugin-next@16.4.6` vào `eslint.config.mjs`; sửa `no-useless-assignment` tại `apps/worker/src/outbox-relay.ts` và chuyển `apps/web/postcss.config.mjs` sang cú pháp object cho Turbopack.
- `[Deps/b]` Nâng cấp `@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express` lên `12.5.0` (bản ≥ 2 tuần tuổi, giữ nguyên `ioredis`, `pino`, `typescript@5.9.3`).
- `[Deps/Test]` Nâng cấp `vitest@5.1.0` (bỏ được override `tinypool`, giảm lỗ hổng moderate từ 7 xuống 4, `0` high/critical). Chi tiết tại [GD2a-major-upgrade-proposal.md](./gate-reviews/GD2a-major-upgrade-proposal.md).

### Security & Database
- `[DB/Security]` Migration `0004_partition_direct_access_lockdown.sql`: thu hồi mọi quyền trực tiếp trên các bảng con partition của `messages` (cả hiện tại lẫn mới tạo trong `ensure_messages_partitions`), mở rộng `CI-RLS-CHECK` kiểm tra bảng con và thêm test chứng minh `app_rls_user` truy vấn thẳng vào partition bị từ chối `permission denied`.
- `[DB/Ops]` Migration `0005_schema_owner_migrations.sql`: cấp quyền `LOGIN` (`NOSUPERUSER NOBYPASSRLS`) cho `nexushub_schema_owner`, chuyển quyền sở hữu toàn bộ bảng/sequence sang role này; cập nhật `packages/db/src/migrate-cli.ts` chạy migration `0006+` bằng `nexushub_schema_owner` và ghi quy ước vào [README.md](../../README.md).

---

## [0.6.1] — Khắc phục Tồn đọng GĐ2a (Bước 0: 6/6 mục hoàn tất, chờ duyệt nâng major) (2026-11-27)
### Added
- `[Security/DB]` Tạo migration `0002_worker_outbox_column_rls.sql` (thêm `sent_at`, giới hạn `worker_system_user` chỉ `UPDATE` 4 cột `status, retry_count, next_retry_at, sent_at`, thay `USING (true)` bằng policy hẹp theo `PENDING`/cửa sổ `SENT` 1 phút) và `0003_partition_fn_least_privilege.sql` (`nexushub_schema_owner` `NOSUPERUSER NOBYPASSRLS` sở hữu `messages` và `ensure_messages_partitions`, `REVOKE ALL FROM PUBLIC`, chỉ cấp `EXECUTE` cho `worker_system_user`).
- `[Security/BE]` Bổ sung `assertNonBypassRlsConnection` trong `packages/db/src/tenant-tx.ts` và gọi lúc khởi động ở cả `apps/api` (`DatabaseService.onModuleInit`) lẫn `apps/worker` (`bootstrap`) để fail-fast nếu kết nối nhầm bằng `SUPERUSER` hoặc `BYPASSRLS`; bổ sung kiểm tra payload mỏng trong `OutboxService.enqueue`.
- `[QA/Test]` Thêm test chứng minh `worker_system_user` bị `permission denied` khi sửa `payload`/`workspace_id`, `app_rls_user` bị từ chối chạy `ensure_messages_partitions`, `CI-RLS-CHECK` xác nhận chủ sở hữu hàm partition là `nexushub_schema_owner` (`rolsuper = false`), và `assertNonBypassRlsConnection` từ chối `ownerPool`.
- `[Tech Lead]` Lập báo cáo đánh giá rủi ro nâng cấp major tại [GD2a-major-upgrade-proposal.md](./gate-reviews/GD2a-major-upgrade-proposal.md).

### Changed
- `[CI/Docs]` Sửa thứ tự [.github/workflows/ci.yml](../../.github/workflows/ci.yml) (`pnpm build` chạy trước `typecheck`/`vitest`, bỏ `version` trùng trên `pnpm/action-setup@v4`); cập nhật [README.md](../../README.md) hướng dẫn đẩy GitHub & [GD2a-foundation-review.md](./gate-reviews/GD2a-foundation-review.md) ghi rõ kết quả hiện tại chỉ là **chạy cục bộ**.
- `[QA/BE]` Chạy lại Baseline RLS đa cỡ kênh (`50`, `500`, `5.000` thành viên × `300` vòng/cỡ) tại [baseline-rls.md](../05-quality/baseline-rls.md), xác nhận giữ vững bất biến `O(1)` tầng DB (`7` câu SQL/tin ở cả 3 cỡ).
- `[Learning]` Cập nhật câu trả lời #2 trong [code-tour-GD2a.md](../09-learning/code-tour-GD2a.md) nhấn mạnh `SUPERUSER` và `BYPASSRLS` vẫn bỏ qua `FORCE ROW LEVEL SECURITY`.

---

## [0.6.0] — Hoàn thiện Nền tảng Kỹ thuật GĐ2a (2026-11-27)
### Added
- `[Architect/BE]` Dựng pnpm monorepo TypeScript strict gồm `apps/web` (Next.js 15 App Router + Tailwind), `apps/api` (NestJS Modular Monolith), `apps/gateway` (`ws` + Redis), `apps/worker` (Partition Maintenance + Outbox Relay), `packages/shared`, `packages/db`, `packages/observability`.
- `[DevOps/SRE]` Tạo `docker-compose.yml` tách profile (`core`: PostgreSQL 16 + Redis 7; `search`: Meilisearch; `storage`: MinIO; `observability`: OTel Collector + Prometheus + Grafana; `loadtest`: k6) và CI GitHub Actions (`.github/workflows/ci.yml`) kèm template PR (`.github/PULL_REQUEST_TEMPLATE.md`).
- `[BE/Security]` Triển khai migration `packages/db/migrations/0001_roles_and_core.sql` (2 DB role `app_rls_user` & `worker_system_user` đều `NOBYPASSRLS`, bảng `messages` phân vùng theo tháng, `outbox_events`, hàm `SECURITY DEFINER ensure_messages_partitions`), helper `withTenantTx` (`SET LOCAL app.workspace_id`), và bộ test tích hợp Testcontainers (`CI-RLS-CHECK`, cô lập multi-tenant, nối W3C TraceContext qua Outbox).
- `[QA/BE]` Thực thi Baseline RLS benchmark 300 vòng ghi thật qua `app_rls_user` (`FORCE RLS` + `SET LOCAL` + kiểm tra thành viên) tại [baseline-rls.md](../05-quality/baseline-rls.md) và lập tài liệu học tập [code-tour-GD2a.md](../09-learning/code-tour-GD2a.md).

### Changed
- `[Architect/Security]` Cập nhật [ADR-0005](../03-architecture/adr/ADR-0005-multi-tenant-rls-and-partitioning.md), [ADR-0002](../03-architecture/adr/ADR-0002-event-bus-redis-streams-vs-nats-kafka.md), [data-model.md](../03-architecture/data-model.md) và [decision-briefs.md](../03-architecture/decision-briefs.md): thắt chặt `worker_system_user` sang mô hình **Least Privilege (`NOBYPASSRLS`)**, bỏ cấp `BYPASSRLS` toàn cục.
- `[Security]` Nâng cấp `drizzle-orm` (`^0.45.4`), `zod` (`^4.6.7`), `@opentelemetry/*` (`^2.12.0`), và thêm `overrides` trong `pnpm-workspace.yaml` để đạt `0` lỗ hổng `high`/`critical` khi chạy `pnpm audit --audit-level=high`; bổ sung `RSK-022` và cập nhật `RSK-017` sang `Controlled` trong [risk-register.md](./risk-register.md).

---

## [0.5.0] — Cập nhật Thiết kế dựa trên Kết quả 3 Spike (2026-11-27)
### Added
- `[QA/Tech Lead]` Tạo [test-strategy.md](../05-quality/test-strategy.md) quy định tháp kiểm thử và chuyển toàn bộ kịch bản gây lỗi của 3 spike thành test tích hợp thường trực ở GĐ3/GĐ4/GĐ5 (kèm randomized stress test cho Yjs đa Gateway).
- `[QA]` Lưu trữ nguyên văn dữ liệu thô các lần chạy spike vào `docs/05-quality/spike-raw-logs/` và thêm hướng dẫn tái lập tại `spikes/README.md`.
- `[Architect/QA]` Bổ sung rủi ro `RSK-021` vào [risk-register.md](./risk-register.md) (bộ lọc `acl_tokens` hàng trăm token trên 50.000+ tài liệu) kèm kế hoạch mini-spike `SPIKE-03B` ở đầu GĐ5 trong [spikes.md](./spikes.md).

### Changed
- `[Architect]` Cập nhật [ADR-0006](../03-architecture/adr/ADR-0006-chat-reliability-and-fanout.md) & [realtime-protocol.md](../03-architecture/realtime-protocol.md): chốt **Mode 1** mặc định vì **đơn giản hơn** (một đường phát, dù Mode 2 p95 thấp hơn), thêm khử trùng `(channelId, seq)` tại Gateway, polling dự phòng khi mất `outbox:wakeup`, bắt buộc client reorder buffer theo `seq`, và làm rõ cửa sổ phát hiện chậm tới 25s trên kênh im ắng vs reconnect bù ngay khi Gateway chết.
- `[BA]` Sửa [SRS.md](../01-requirements/SRS.md) `NFR-03` thành bất biến **"số câu lệnh SQL mỗi tin không đổi khi kích thước kênh tăng (50 / 500 / 5.000)"** (không nới số câu lệnh cho vừa spike); cập nhật [spike-report.md](../05-quality/spike-report.md) ghi rõ `SPIKE-01` chưa phản ánh chi phí `FORCE RLS` + `SET LOCAL` + kiểm tra thành viên.
- `[Architect]` Cập nhật [ADR-0011](../03-architecture/adr/ADR-0011-channel-sequence-and-unread-accounting.md): ghi nhận `~213 msg/s` (`ack p95 = 383 ms`) là trần thông lượng một kênh trên phần cứng test, dựa vào rate limit theo kênh và ghi mục tối ưu thứ tự transaction (lấy `seq` muộn nhất có thể).
- `[Architect]` Cập nhật [ADR-0004](../03-architecture/adr/ADR-0004-crdt-yjs-vs-ot-and-tiptap-mit.md) & [realtime-protocol.md](../03-architecture/realtime-protocol.md): bổ sung 3 cơ chế từ `SPIKE-02` (`earlyQueue`, `loadingRooms`, subscribe Redis trước khi đọc DB + `gw_sync_step1`), sửa câu chữ đánh đổi 400ms ("nếu gateway chết VÀ client không quay lại"), và thêm kế hoạch test ngẫu nhiên dài hạn.
- `[Architect]` Cập nhật [ADR-0010](../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md): chốt phân trang bằng vòng lặp có trần (`MAX_FETCH_ROUNDS`) và cursor trên thứ hạng gốc (không dùng offset sau lọc hay lấy dư cố định), đồng thời ghi rõ tiếng Việt mới kiểm tra trên 5 mẫu.
- `[Architect/Tech Lead]` Cập nhật [decision-briefs.md](../03-architecture/decision-briefs.md) đồng bộ các thay đổi trên.

---

## [0.4.0] — Thực thi & Báo cáo 3 Spike Kỹ thuật (2026-11-27)
### Added
- `[BE/QA/Architect]` Dựng mã nguồn thử nghiệm bỏ đi tại `spikes/` (`docker-compose.yml`, `spike-01-chat-outbox/`, `spike-02-yjs-compaction/`, `spike-03-search-acl/`) và **CHẠY THẬT** toàn bộ 3 spike trên PostgreSQL `16.15`, Redis `7.2.16`, Meilisearch `1.12.8`.
- `[QA/Architect/Tech Lead]` Lập báo cáo kết quả thực nghiệm [spike-report.md](../05-quality/spike-report.md) với số liệu p50/p95/p99 thật, bao gồm cả lần FAIL đầu tiên của `SPIKE-02` (kịch bản A, B `0/20`) trước khi sửa bug đồng bộ multi-GW và pass `20/20` ở lượt chạy 2, cùng đề xuất cập nhật `ADR-0004`, `ADR-0006`, `ADR-0010`, `ADR-0011`, `SRS.md`.
- `[Architect/Security]` Bổ sung 3 rủi ro mới phát hiện từ thực nghiệm vào [risk-register.md](./risk-register.md): `RSK-018` (row-lock `channel_sequences` ở 213 msg/s → ack `p95 = 383 ms`), `RSK-019` (race condition load room Yjs & mất update giữa 2 Gateway), `RSK-020` (phân trang Search trả rỗng sau post-check nếu không oversample).

> **Lưu ý quy trình:** Chưa chỉnh sửa các ADR và SRS trong bước này theo đúng nguyên tắc cô lập spike; chờ người dùng duyệt báo cáo trước khi cập nhật ADR hoặc bước vào GĐ2.

---

## [0.3.0] — Khắc phục 15 Phát hiện Review Độc lập GĐ0–GĐ1 (2026-11-27)
### Added
- `[All Roles]` Lập [review-response-GD1.md](./review-response-GD1.md) phản hồi đầy đủ `F-01`..`F-15` kèm xác minh bằng chứng, đếm lại số lượng `SRS.md` và quyết định kỹ thuật.
- `[Architect/Security]` Ban hành 2 ADR mới cho GĐ2: [ADR-0007](../03-architecture/adr/ADR-0007-auth-session-ws-ticket-and-db-tooling.md) (Pre-auth Workspace Picker, One-time WS Ticket, `Origin` check, `auth.refresh`, Drizzle ORM + `SET LOCAL` + Partition automation) và [ADR-0009](../03-architecture/adr/ADR-0009-observability-otel-pino-prometheus.md) (Distributed Tracing qua Outbox, Pino redaction, Prometheus).
- `[BA/Security]` Bổ sung `FR-BASE-02` (XSS sanitization & CSP) và `BASE-001` trong [SRS.md](../01-requirements/SRS.md) và [mvp-core-stories.md](../01-requirements/user-stories/mvp-core-stories.md).
- `[Tech Lead/Security]` Bổ sung `RSK-017` (Migration bảng partitioned & quên bật `FORCE RLS`) vào [risk-register.md](./risk-register.md) và `CI-RLS-CHECK` vào [definition-of-ready-done.md](./definition-of-ready-done.md).
- `[Tech Lead]` Bổ sung 3 kịch bản **GÂY LỖI** vào [spikes.md](./spikes.md) (kill GW ngay sau commit, 2 GW sửa đồng thời + compaction song song, thu hồi quyền khi đang search).

### Changed
- `[Architect]` Chuyển phát `chat.message` lên Redis Pub/Sub sang **Outbox Relay Worker** (`at-least-once`, `SKIP LOCKED`, client dedup theo `seq`), thêm `last_seq` vào heartbeat WS, và quy định `DUPLICATE` không phát lại Pub/Sub (`ADR-0001`, `ADR-0002`, `ADR-0006`, `realtime-protocol.md`).
- `[Architect]` Sửa `data-model.md` & `ADR-0005`: tách 2 DB roles (`app_rls_user` vs `worker_system_user`), xử lý composite FK trên `message_reactions` & bỏ FK vật lý `parent_message_id` trên bảng partitioned `messages`.
- `[Architect]` Chốt Yjs multi-GW sync, batching 400ms và compaction an toàn dùng **`pg_advisory_xact_lock`** + chỉ xoá đúng **`id = ANY($mergedIds)`** (cấm xoá khoảng theo `BIGSERIAL`) trong `ADR-0004` & `data-model.md`.
- `[Architect/Security]` Sửa `ADR-0010` & `ADR-0011`: tách **Joined Channels** vs **Browse Public Channels** (tối đa 50 active topic + polling 30s), bỏ Redis cache `scopes` để fail-closed 0ms, cấm trả `total_hits` thô chưa post-check, lọc ACL cho Backlinks & Member search, kiểm tra version khi index Meilisearch.
- `[PO/BA]` Tinh gọn MVP Lõi trong `PRD.md`, `roadmap.md`, `epics-mvp-core.md`: cắt Wiki Templates & Visual Diff sang Đợt 2; dời Mock OIDC sang GĐ6; chốt Wiki live-editing; gắn lịch Upload `complete` magic bytes ở cuối GĐ3; viết lại `NFR-01..08` tách bất biến độc lập máy.
- `[All]` Đồng bộ hằng số `LARGE_CHANNEL_THRESHOLD = 300`, đường dẫn WS duy nhất (`/ws/chat`, `/ws/docs/:docId`), tổng RAM/Docker Compose profiles trong `capacity-assumptions.md`, cập nhật `decision-briefs.md` và sửa số kiểm kê chính xác (`29 FR + 8 NFR`) trong [GD1-requirements-design-review.md](./gate-reviews/GD1-requirements-design-review.md).

---

## [0.2.0] — Hoàn tất GĐ1: Yêu cầu & Thiết kế (2026-11-27)
### Changed
- `[PO]` Cập nhật `PRD.md` v0.2.0 theo Phương án `b` (~5.000 thành viên/Workspace & Kênh).
- `[BA/UX/Architect/Tech Lead]` Lập bộ tài liệu GĐ1 ban đầu (`SRS.md`, User Stories, UX, C4, Data Model, Realtime Protocol, Capacity, ADRs, Decision Briefs, Spikes, DoR/DoD, Epics, Review GĐ1).

---

## [0.1.0] — Sửa lỗi GĐ0 (Bước 0.2–0.4) (2026-11-27)
### Changed
- Cắt phạm vi MVP Lõi vs Mở rộng, bổ sung `RSK-011..014`, đổi toàn bộ link sang đường dẫn tương đối.

---

## [0.0.1] — GĐ0: Khởi động (2026-11-27)
### Added
- Khởi tạo bộ tài liệu tầm nhìn, personas, roadmap, risk register, kiến trúc sơ bộ và danh sách ADR ban đầu.
