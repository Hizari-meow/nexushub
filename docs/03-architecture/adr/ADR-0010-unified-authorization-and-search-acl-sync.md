# ADR-0010: Mô hình Phân quyền Thống nhất & Đồng bộ ACL vào Search Index

- **Trạng thái:** Accepted (Cập nhật v1.2 sau thực nghiệm `SPIKE-03`)
- **Ngày:** 2026-11-27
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
   - Index thêm trường `content_folded` (`đ→d`, `Đ→D`, bỏ dấu Unicode) để hỗ trợ tìm kiếm không dấu, bên cạnh `content` gốc.
   - *Lưu ý trung thực:* Trong `SPIKE-03`, 5 mẫu câu thử tiếng Việt đều khớp trên cả raw Meilisearch `1.12.8` lẫn `content_folded`, nhưng kết quả này **mới chỉ kiểm tra trên 5 mẫu**; đồng thời hiệu năng khi user có hàng trăm `acl_tokens` trên tập hàng chục nghìn tài liệu sẽ được kiểm chứng ở mini-spike đầu GĐ5 (`RSK-021`).

## 3. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Đã chứng minh `0` rò rỉ trong 1.5s index lag; giải quyết triệt để lỗi trang rỗng/lệch offset khi post-check loại bỏ nhiều kết quả.
- **Đánh đổi:** Trường hợp cực hiếm (> 85–90% kết quả đầu đều vừa bị thu hồi quyền và chưa kịp sync index) có thể tốn tối đa 3 lượt query Meilisearch + PG post-check trong 1 lần search hoặc trả trang ít hơn `limit` kèm `nextCursor`.

## 4. Điều kiện xem xét lại (Revisit Triggers)
- Nếu mini-spike đầu GĐ5 (`RSK-021`) cho thấy bộ lọc `acl_tokens IN [...]` với 300–500 tokens trên 50.000 tài liệu vượt ngưỡng `p95 > 100 ms` hoặc lỗi parser Meilisearch → chuyển sang gộp nhóm quyền hoặc chuyển Search sang PostgreSQL FTS (`ADR-0003` §5).
