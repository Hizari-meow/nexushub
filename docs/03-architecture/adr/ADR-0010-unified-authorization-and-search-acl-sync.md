# ADR-0010: Mô hình Phân quyền Thống nhất & Đồng bộ ACL vào Search Index

- **Trạng thái:** Accepted (Cập nhật v1.3 — bổ sung tách 3 khóa Meilisearch & quyết định dùng Tenant Token nội bộ GĐ5)
- **Ngày:** 2026-11-27 (Cập nhật GĐ5: 2026-12-03)
- **Người đề xuất:** `[VAI: Solution Architect]` & `[VAI: Security Engineer]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
NexusHub cần mô hình phân quyền thống nhất qua `AuthorizationFacade`, chống rò rỉ `0ms` khi thu hồi quyền tìm kiếm, lọc quyền cho Backlinks & Danh bạ thành viên với Guest, và phân trang đúng ngay cả khi post-check loại bỏ nhiều kết quả chưa kịp sync index (`SPIKE-03` Kịch bản C phát hiện naive `limit` trả `0` item trang 1 khi 75% hit đầu bị lọc!).

## 2. Quyết định (Decision)

### 2.1 Mô hình Quyền Thống nhất (`AuthorizationFacade`)
- **Workspace RBAC:** `OWNER > ADMIN > MEMBER > GUEST` (Least Privilege).
- **Kênh Public (`Joined` vs `Browse`):** `MEMBER+` được xem/duyệt toàn bộ kênh Public (`ws:{wsId}:public_channels`), Guest bị chặn; kênh đã tham gia có bản ghi `channel_members` + `read_cursors`.
- **Danh bạ & Backlinks:** Thành viên index kèm `acl_tokens: ["ws:{wsId}:members_directory"]` (ẩn khỏi Guest); truy vấn `wiki_links` lọc quyền tài nguyên nguồn qua `AuthorizationFacade`.

### 2.2 Search ACL 0ms Fail-Closed & Phân trang bằng Cursor trên Thứ hạng Gốc
1. **Fail-Closed 0ms:** Query `getEffectiveReadScopes` trực tiếp từ PostgreSQL (không dùng Redis cache cho ACL search); chạy **batch post-check** trước khi trả kết quả; nếu `removedCount > 0` **tuyệt đối không trả `totalHits` thô của Meilisearch**.
2. **Quy ước Phân trang sau Post-check (`SPIKE-03` Kịch bản C):**
   - **Không dùng offset sau lọc** (vì dễ sót/trùng khi ACL thay đổi giữa các trang) và **không dùng một hệ số lấy dư cố định đơn lẻ** (vì `4x` vẫn không bảo đảm đủ `limit` kết quả nếu > 75% hit đầu bị loại).
   - **Áp dụng vòng lặp lấy theo Cursor trên thứ hạng gốc:**
     - Client truyền `cursor` (mã hoá `rawOffset` trên luồng thứ hạng gốc Meilisearch, mặc định `0`) và `limit` (mặc định `20`).
     - Search API chạy vòng lặp: mỗi vòng fetch một lô `batchSize = limit * 3` từ `rawOffset`, chạy post-check PG, gom các item hợp lệ vào danh sách kết quả và tăng `rawOffset += fetchedRawHits.length`.
     - Vòng lặp dừng ngay khi: **(a) gom đủ `limit` item hợp lệ**, hoặc **(b) Meilisearch hết kết quả (`fetchedRawHits.length < batchSize`)**, hoặc **(c) chạm trần an toàn `MAX_FETCH_ROUNDS = 3`** (tránh vòng lặp vô hạn nếu toàn bộ index bị khoá quyền).
     - API cắt đúng `limit` item, trả về `nextCursor` trỏ tới vị trí `rawOffset` tương ứng ngay sau item hợp lệ thứ `limit` (nếu còn dữ liệu phía sau).
3. **Hỗ trợ Tiếng Việt & Giới hạn Bộ lọc ACL:**
   - Index thêm trường `title_folded` / `content_folded` (`đ→d`, `Đ→D`, bỏ dấu Unicode) bên cạnh `title` / `content` gốc; đã kiểm chứng trên `50.000` tài liệu × `100/300/500` scopes ở [spike-03b-report.md](../../05-quality/spike-03b-report.md).

### 2.3 Phân tách 3 Khóa Meilisearch & Đánh giá Tenant Token (Cập nhật GĐ5)
1. **Tách khóa nguyên tắc quyền tối thiểu:**
   - `MEILI_MASTER_KEY`: chỉ dùng duy nhất ở bước khởi tạo (`meili-init` / `bootstrap-meili-keys.ts`); `prod-env.ts` cấm truyền vào `api` hoặc `worker`.
   - `MEILI_INDEXER_KEY`: cấp riêng cho `apps/worker` và CLI `reindex` (`documents.*`, `indexes.*`, `settings.*`, `tasks.get`, `stats.get` trên `nexushub_search*`; không có quyền quản trị `/keys`).
   - `MEILI_SEARCH_KEY`: cấp riêng cho `apps/api` với duy nhất `actions: ["search"]` trên `nexushub_search*`; cổng Meilisearch không mở ra ngoài mạng nội bộ.
2. **Đánh giá Meilisearch Tenant Token như lớp bảo vệ bổ sung:**
   - *Phương án bị loại — Cấp Tenant Token cho trình duyệt gọi thẳng Meilisearch:* **Loại bỏ**, vì (a) phải mở cổng Meilisearch ra ngoài, (b) bỏ qua bước **PostgreSQL `postCheck` fail-closed** khiến tài liệu vừa thu hồi quyền bị lộ trong khoảng trễ đồng bộ chỉ mục và lộ `estimatedTotalHits`, (c) nhồi `500` `acl_tokens` (`~21,7 KB`) vào JWT `Authorization` vượt trần header `8 KB` của reverse proxy.
   - *Phương án được chọn — Ký Tenant Token ngắn hạn (`60 s`) khoá `workspace_id` cho kết nối nội bộ `API -> Meilisearch`:* **Áp dụng làm lớp phòng thủ chiều sâu bổ sung** khi cấu hình `MEILI_SEARCH_KEY_UID`. Hàm `createMeiliWorkspaceTenantToken` ký HS256 cục bộ bằng `MEILI_SEARCH_KEY` (`< 0,05 ms`, không gọi mạng) với `searchRules: { nexushub_search: { filter: 'workspace_id = "<wsId>"' } }` (`< 300 B`). Nhờ đó bản thân động cơ Rust của Meilisearch tự giao (`AND`) điều kiện `workspace_id` đã ký với biểu thức `filter` của truy vấn — ngăn chặn rò rỉ chéo tenant ngay cả khi phát sinh lỗi ghép chuỗi bộ lọc ở tầng ứng dụng, trong khi vẫn giữ nguyên toàn bộ hậu kiểm PostgreSQL `FORCE RLS`.

## 3. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Đã chứng minh `0` rò rỉ trong 1.5s index lag; giải quyết triệt để lỗi trang rỗng/lệch offset khi post-check loại bỏ nhiều kết quả.
- **Đánh đổi:** Trường hợp cực hiếm (> 85–90% kết quả đầu đều vừa bị thu hồi quyền và chưa kịp sync index) có thể tốn tối đa 3 lượt query Meilisearch + PG post-check trong 1 lần search hoặc trả trang ít hơn `limit` kèm `nextCursor`.

## 4. Điều kiện xem xét lại (Revisit Triggers)
- Nếu mini-spike đầu GĐ5 (`RSK-021`) cho thấy bộ lọc `acl_tokens IN [...]` với 300–500 tokens trên 50.000 tài liệu vượt ngưỡng `p95 > 100 ms` hoặc lỗi parser Meilisearch → chuyển sang gộp nhóm quyền hoặc chuyển Search sang PostgreSQL FTS (`ADR-0003` §5).
