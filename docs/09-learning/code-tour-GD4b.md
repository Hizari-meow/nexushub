# Code Tour Giai đoạn 4b: Vá GĐ4a & Hệ thống Wiki Phân cấp Cộng tác — Hướng dẫn Tự Học

**Tài liệu liên quan:** [0017_wiki_gd4b.sql](../../packages/db/migrations/0017_wiki_gd4b.sql), [wiki.service.ts](../../apps/api/src/wiki/wiki.service.ts), [wiki.controller.ts](../../apps/api/src/wiki/wiki.controller.ts), [docs.service.ts](../../apps/api/src/docs/docs.service.ts), [wiki-stale.ts](../../apps/worker/src/wiki-stale.ts), [GD4b-wiki-review.md](../08-project/gate-reviews/GD4b-wiki-review.md)

---

## 1. Kiến trúc Tổng quan & Hai Luồng Trọng tâm

GĐ4b (phạm vi thu hẹp) tái sử dụng trực tiếp động cơ soạn thảo cộng tác Yjs CRDT của GĐ4a (`documents.type = 'WIKI_PAGE'`, `doc_yjs_updates`, `doc_snapshots`, `doc_named_versions`, `/ws/docs/:docId`) và bổ sung lớp tổ chức tri thức theo Space, Cây trang phân cấp, Vòng đời xác minh (`DRAFT -> PUBLISHED -> Stale / ARCHIVED`), Backlinks lọc theo ACL, và Chuyển giao chủ sở hữu nguyên tử (`RSK-009`).

```mermaid
flowchart LR
  D["DRAFT<br/>(Riêng tác giả / Admin)"] -->|"POST /publish<br/>(Yêu cầu Owner ACTIVE)"| P["PUBLISHED<br/>(Live-editing Yjs trực tiếp,<br/>không nhánh draft song song)"]
  P -->|"Worker markStaleWikiPages<br/>(verify_due_at <= now)"| S["PUBLISHED (is_stale = true)<br/>+ Hàng đợi 'Trang cần xác minh'"]
  S -->|"POST /verify<br/>(Gia hạn verify_interval_days)"| P
  P -->|"POST /archive<br/>+ ctrl:revoke (hạ VIEWER)"| A["ARCHIVED<br/>(Ẩn mặc định, chỉ đọc,<br/>giữ nguyên lịch sử)"]
  D -->|"POST /archive"| A
  A -->|"POST /unarchive<br/>(Kiểm tra Owner ACTIVE)"| P
```

```mermaid
sequenceDiagram
  autonumber
  participant Admin as Admin Workspace
  participant WS as WorkspaceService.revokeMember
  participant DB as PostgreSQL (withTenantTx + FORCE RLS)
  participant GW as Gateway (ctrl:revoke)

  Admin->>WS: POST /members/:userId/revoke (optional transferOwnerToUserId)
  WS->>DB: BEGIN + SET LOCAL app.workspace_id
  WS->>DB: UPDATE documents SET owner_id = $replacement WHERE owner_id = $target AND type = 'WIKI_PAGE'
  WS->>DB: INSERT INTO audit_logs ('WIKI_OWNERSHIP_AUTO_TRANSFERRED')
  WS->>DB: UPDATE workspace_memberships SET status = 'DISABLED'
  Note over DB: Trigger trg_prevent_orphan_published_wiki_owner<br/>chặn ở tầng SQL nếu còn sót trang PUBLISHED mồ côi
  DB-->>WS: COMMIT
  WS->>GW: Redis PUBLISH ctrl:revoke (USER_REVOKED <= 2s)
```

---

## 2. Sáu Hàm & Cơ chế Cốt lõi Cần Nắm

1. **Hợp nhất quyền Docs & Wiki Space ([docs.service.ts](../../apps/api/src/docs/docs.service.ts) — `computeEffectiveDocRoleFromRow` & `resolveEffectiveDocRoleTx`):**
   - `DRAFT` tách riêng ngay từ gốc: Guest và thành viên thông thường nhận `NONE` (API trả `404`), chỉ chủ sở hữu gốc (`owner_id`), người có `doc_acls` riêng, hoặc Space/Workspace Admin được mở.
   - Khi `status = 'PUBLISHED'`: trang `acl_mode = 'INHERIT_SPACE'` thừa kế ACL từ `wiki_spaces` (`WORKSPACE` hoặc `RESTRICTED`) và `wiki_space_members` (`ADMIN -> OWNER`, `EDITOR`, `VIEWER`).
   - Khi `status = 'ARCHIVED'`: mọi quyền ghi (`OWNER`/`EDITOR`) đều tự hạ về `VIEWER` trong `resolveEffectiveDocRoleTx` và phát `ctrl:revoke` (`DOC_ROLE_CHANGED`), giúp Gateway chặn frame ghi CRDT ngay lập tức dù socket vẫn đang mở.

2. **Tối ưu Tải Cây 10.000 Trang Dưới `FORCE RLS` ([wiki.service.ts](../../apps/api/src/wiki/wiki.service.ts) — `getSpaceTree` & `ensureSpaceVisibleTx`):**
   - Ban đầu `getSpaceTree` nối `LEFT JOIN` trực tiếp 5 bảng (`users` × 2, `doc_acls`, `guest_resource_grants` × 2) trên mỗi dòng `wiki_pages` — khiến PostgreSQL lặp Nested Loop kèm `FORCE RLS` mất **`7.208 ms`** cho `10.000` trang.
   - Sau khi tách lấy danh sách `doc_acls` theo `userId`, chỉ truy vấn `guest_resource_grants` khi `wsRole === 'GUEST'`, gom `display_name` theo lô `WHERE id = ANY($1::uuid[])` và short-circuit kiểm tra `EXISTS` trong `ensureSpaceVisibleTx`: độ trễ giảm **44,5×** xuống **`161,93 ms`** (`10.000` trang) và **`47,47 ms`** (`1.000` trang).

3. **Bảo vệ Chủ sở hữu `PUBLISHED` ở Cả DB lẫn API ([0017_wiki_gd4b.sql](../../packages/db/migrations/0017_wiki_gd4b.sql) & [workspace.service.ts](../../apps/api/src/workspace/workspace.service.ts) — `revokeMember`):**
   - Ba database triggers (`enforce_wiki_page_integrity`, `enforce_published_wiki_doc_owner`, `prevent_orphan_published_wiki_owner`) bảo đảm mọi trang `PUBLISHED` luôn gắn với một `workspace_memberships` đang `ACTIVE`. Nếu cố tình vô hiệu hoá user ở tầng SQL mà chưa chuyển giao quyền, PostgreSQL báo lỗi `CANNOT_REVOKE_OWNER_OF_PUBLISHED_WIKI_PAGES` (`23514`).
   - Khi quản trị viên gọi `POST /wiki/transfer-ownership` hoặc thu hồi thành viên qua `revokeMember`, hệ thống chuyển toàn bộ trang của user sang người nhận hợp lệ trong **cùng một transaction** và ghi `audit_logs`.

4. **Chống Vòng lặp Cây Cha-Con & Xoá An toàn ([0017_wiki_gd4b.sql](../../packages/db/migrations/0017_wiki_gd4b.sql) & [wiki.service.ts](../../apps/api/src/wiki/wiki.service.ts) — `movePage` & `deletePage`):**
   - `parent_document_id` dùng khoá ngoại `ON DELETE RESTRICT` để ngăn xoá cha làm đứt cây ngầm.
   - `movePage` dùng truy vấn `WITH RECURSIVE anc` kiểm tra trước khi cập nhật (kèm trigger DB cùng logic) để chặn mọi hành vi đưa nút cha xuống làm con của hậu duệ chính nó (`WIKI_PARENT_CYCLE_DETECTED`).
   - `deletePage(..., reparentChildren=true)` tự động nâng các trang con trực tiếp lên gắn vào ông (`grandParentId`) trước khi gỡ trang cha.

5. **Backlinks Hai chiều Không Rò rỉ Cả Tiêu đề Lẫn Số lượng ([docs.service.ts](../../apps/api/src/docs/docs.service.ts) & [wiki.service.ts](../../apps/api/src/wiki/wiki.service.ts) — `syncWikiLinksTx`, `getVisibleBacklinksTx`):**
   - `extractWikiLinkTargetsFromYDoc` quét cả mark link (`href` chứa `/wiki/<uuid>` hoặc `[[uuid]]`) lẫn plain text để đồng bộ bảng `wiki_page_links` khi lưu/khôi phục Yjs.
   - Khi đọc `GET /wiki/pages/:pageId/backlinks`, server kiểm tra người gọi đọc được trang đích (`404` nếu không), sau đó lọc từng trang nguồn bằng đúng `computeEffectiveDocRoleFromRow` và chỉ trả `backlinksCount` (đồng bộ cùng trường `backlinksCount` trên `GET /wiki/pages/:pageId`, giữ alias `visibleCount`) = `backlinks.length` — tuyệt đối không trả tổng thô chưa lọc cho Guest hoặc thành viên ngoài `RESTRICTED` space.

6. **Worker Stale Scanner Quyền Tối thiểu ([wiki-stale.ts](../../apps/worker/src/wiki-stale.ts) — `markStaleWikiPages` & [0017_wiki_gd4b.sql](../../packages/db/migrations/0017_wiki_gd4b.sql)):**
   - `worker_system_user` chỉ được cấp `SELECT (document_id, workspace_id, status, is_stale, verify_due_at)` và `UPDATE (is_stale, updated_at)` trên `wiki_pages` với chính sách RLS chỉ thấy dòng `PUBLISHED`. Bất kỳ lệnh `SELECT * FROM wiki_pages` hoặc đọc `wiki_spaces` đều bị từ chối `permission denied`.

---

## 3. Tự Kiểm tra Hiểu Bài (8 Câu Hỏi & Đáp Án)

1. **Vì sao trong `0016` các hàm `SECURITY DEFINER` quét compaction do `nexushub_schema_owner` sở hữu vẫn bị RLS chặn `0` dòng khi chạy ngoài `SET LOCAL app.workspace_id`?**
   - *Đáp án:* Vì `doc_yjs_updates` bật **`FORCE ROW LEVEL SECURITY`**, buộc cả chủ bảng `nexushub_schema_owner` (role không có `BYPASSRLS`) cũng phải đi qua RLS policy. Chỉ khi tạo policy `USING (current_setting('app.compaction_meta_scan', true) = '1')` kích hoạt cục bộ bên trong hàm PL/pgSQL tổng hợp metadata thì Worker mới lấy được danh sách tài liệu cần nén mà vẫn khoá chặt truy cập ngoài luồng.
2. **Tại sao chính sách RLS `worker_stale_select` trên `wiki_pages` không được viết `is_stale = FALSE` khi Worker chạy `UPDATE ... SET is_stale = TRUE ... RETURNING`?**
   - *Đáp án:* Trong PostgreSQL, mệnh đề `RETURNING` kiểm tra chính sách `SELECT` trên giá trị **sau khi cập nhật** (`is_stale = TRUE`). Nếu `worker_stale_select` yêu cầu `is_stale = FALSE`, câu `UPDATE ... RETURNING` sẽ thất bại. Giữ `worker_stale_select` là `status = 'PUBLISHED' AND verify_due_at IS NOT NULL` và siết `worker_stale_update` với `USING (... is_stale = FALSE) WITH CHECK (... is_stale = TRUE)` giúp Worker vừa đánh dấu vừa nhận về `document_id` an toàn.
3. **Nếu ai đó mở trình duyệt sửa trang `PUBLISHED` trong lúc quản trị viên bấm `Archive`, chuyện gì xảy ra với các gói Yjs tiếp theo?**
   - *Đáp án:* `archivePage` cập nhật `status = 'ARCHIVED'` và phát `ctrl:revoke` (`DOC_ROLE_CHANGED`, `newRole: 'VIEWER'`). Gateway hạ vai trò của kết nối mở xuống `VIEWER` trong `<= 2 s` và từ chối mọi `SyncUpdate`/`SyncStep2` ghi mới (`4003 FORBIDDEN_WRITE`). Nếu mất tin Redis, vòng rà soát định kỳ `30 s` qua `revalidateDocSubscriptionsInternal` vẫn bắt được vì `computeEffectiveDocRoleFromRow` trả `VIEWER` cho trang `ARCHIVED`.
4. **Một trang thuộc Space `WORKSPACE` ở trạng thái `DRAFT` có thể bị thành viên khác đọc qua API `/api/v1/workspaces/:wsId/docs` không?**
   - *Đáp án:* Không. Cả `WikiService.getSpaceTree`, `WikiService.getPage`, lẫn `DocsService.listDocs` / `resolveEffectiveDocRoleTx` đều dùng chung `computeEffectiveDocRoleFromRow`: với `DRAFT`, thành viên thông thường không phải tác giả và không có ACL riêng nhận `NONE` (`404` khi đọc trực tiếp, bị lọc khỏi danh sách).
5. **Nếu trang `A` (Public) được trang `B` (Restricted Space) liên kết tới, thành viên không thuộc Space B có thấy con số `Backlinks (1)` trên trang `A` không?**
   - *Đáp án:* Không. `getVisibleBacklinksTx` tính quyền từng `source_document_id` theo người gọi; với thành viên ngoài Space B (hoặc Guest), `B` bị loại khỏi mảng `backlinks` và `backlinksCount` trả về `0` — tránh rò rỉ kênh/tiêu đề lẫn sự tồn tại của liên kết mật.
6. **Vì sao GĐ4b không cho phép tắt trigger kiểm tra owner và chỉ xử lý ở API?**
   - *Đáp án:* Vì theo nguyên tắc defense-in-depth, nếu một script bảo trì hoặc lỗi ở luồng khác đổi `workspace_memberships.status = 'DISABLED'` mà quên chuyển trang, trigger DB `trg_prevent_orphan_published_wiki_owner` chặn ngay lập tức trong PostgreSQL thay vì để lại dữ liệu mồ côi `PUBLISHED`.
7. **Tại sao `getSpaceTree` nhanh hơn `44,5×` ở mốc `10.000` trang sau tối ưu benchmark?**
   - *Đáp án:* Vì tránh được việc PostgreSQL lặp `Nested Loop Left Join` qua 5 bảng bật `FORCE RLS` (`users` × 2, `doc_acls`, `guest_resource_grants` × 2) trên từng dòng trong 10.000 trang, chuyển sang tải riêng tập ACL nhỏ của đúng `userId`, giải tên người dùng theo lô `ANY($uuid[])` và short-circuit `CASE WHEN` trong `ensureSpaceVisibleTx`.
8. **Sự khác biệt giữa xoá trang với `reparentChildren = false` và `true`?**
   - *Đáp án:* Nhờ ràng buộc `ON DELETE RESTRICT` trên `parent_document_id`, DB luôn cấm xoá thẳng trang đang có con. Với `reparentChildren = true`, server dời toàn bộ con trực tiếp lên gắn với ông (`grandParentId`) rồi mới xoá `wiki_pages` & đặt `deleted_at`, bảo toàn cấu trúc cây không mồ côi và không tạo chu trình.
