# User Stories & Acceptance Criteria — MVP Lõi NexusHub

**Phiên bản:** 1.1.0 (Đồng bộ sau Review độc lập GĐ1)  
**Người lập:** `[VAI: Business Analyst]`  
**Liên kết:** [SRS.md](../SRS.md), [traceability-matrix.md](../traceability-matrix.md)

---

## Epic 1: Identity & Workspace (`EPIC-AUTH`)

### `AUTH-001` — Đăng ký, đăng nhập, Chọn Workspace & Xoay vòng Refresh Token
- **Vai phụ trách:** Backend, Frontend, Security | **Ước lượng:** 5 SP | **SRS:** `FR-AUTH-01`, `FR-AUTH-06`
- **Acceptance Criteria:**
  - **Given** người dùng thuộc 2 Workspace đăng nhập hợp lệ tại `POST /auth/login`, **When** login thành công, **Then** server cấp pre-auth session + danh sách Workspace của user; sau khi chọn `workspaceId` qua `POST /auth/select-workspace`, client nhận Access Token (15 phút) có claim `workspace_id` và Refresh Token xoay vòng gắn `workspace_id` + `token_family_id`.
  - **Given** một Refresh Token cũ bị gửi lại (reuse attack), **When** gọi `POST /auth/refresh`, **Then** toàn bộ `token_family_id` bị thu hồi, trả `401 Unauthorized` và ghi `audit_logs`.
  - **Given** sai mật khẩu 5 lần trong 15 phút, **When** thử lần 6, **Then** khoá tạm và trả `429`/`423`.

### `AUTH-002` — Quản lý Workspace, Link mời, RBAC, Guest & Thu hồi tức thì
- **Vai phụ trách:** Backend, Frontend, Security | **Ước lượng:** 8 SP | **SRS:** `FR-AUTH-03`, `FR-AUTH-04`, `FR-AUTH-05`, `FR-AUTH-06`
- **Acceptance Criteria:**
  - **Given** Admin tạo lời mời cho `GUEST` chỉ định kênh `#vendor-project` và space `Vendor Docs`, **When** Guest dùng link mời tham gia và gọi API liệt kê kênh hoặc truy cập ID kênh khác, **Then** Guest chỉ thấy `#vendor-project` & `Vendor Docs`, nhận `404`/`403` nhất quán cho tài nguyên ngoài scope.
  - **Given** Admin vô hiệu hoá thành viên đang mở kết nối WS, **When** thao tác hoàn tất, **Then** refresh tokens bị thu hồi, event `USER_REVOKED` đẩy qua `ctrl:revoke` ngắt WS trong ≤ 2 giây, và ghi `audit_logs`.

### `AUTH-003` — Thiết kế OIDC Adapter & SSO mẫu (Hoàn thiện ở GĐ6)
- **Vai phụ trách:** Backend, Security | **Ước lượng:** 3 SP | **SRS:** `FR-AUTH-02`
- **Acceptance Criteria:**
  - **Given** GĐ2 đã cài đặt `OidcAuthAdapter` interface, **When** bật cấu hình Mock OIDC ở GĐ6 và hoàn tất callback kiểm tra PKCE `state` + `nonce`, **Then** người dùng được ánh xạ vào Workspace và cấp phiên chuẩn như `AUTH-001`.

---

## Epic 2: Chat Thời gian thực & Upload Cơ bản (`EPIC-CHAT`)

### `CHAT-001` — Kênh đã tham gia, Duyệt kênh công khai, Private & DM
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 5 SP | **SRS:** `FR-CHAT-01`
- **Acceptance Criteria:**
  - **Given** một `MEMBER` mới vào workspace, **When** tải App Shell, **Then** user tự động là thành viên của `#general` (có trong `channel_members` + `read_cursors`), và có thể mở mục "Duyệt kênh công khai" để xem và bấm "Tham gia" các kênh Public khác.
  - **Given** `MEMBER` chưa được mời vào kênh `PRIVATE`, **When** truy vấn lịch sử hoặc gửi tin vào kênh đó, **Then** API trả `404`/`403` nhất quán không lộ tồn tại kênh.

### `CHAT-002` — Store-First, Outbox Relay Pub/Sub, Idempotency & Heartbeat `last_seq`
- **Vai phụ trách:** Backend, Frontend, QA | **Ước lượng:** 8 SP | **SRS:** `FR-CHAT-02`, `FR-CHAT-03`
- **Acceptance Criteria:**
  - **Given** client gửi `chat.send` kèm `client_message_id = X`, **When** API lưu PostgreSQL thành công (`seq = 105`) nhưng Gateway crash trước khi client nhận `chat.ack`, **Then** Outbox Relay vẫn đẩy `seq = 105` lên Pub/Sub; khi client reconnect và gửi lại `client_message_id = X`, API trả `chat.ack` (`status = DUPLICATE, seq = 105`) và **không** phát lại lên Pub/Sub.
  - **Given** client đang mở kênh (không có tin mới trên WS) nhưng trước đó lỡ mất tin `105`, **When** client nhận heartbeat kèm `last_seq = 105 > local_last_seq (104)`, **Then** client tự kích hoạt `GET /channels/:id/messages?after_seq=104` để bù đủ tin thiếu.

### `CHAT-003` — Thread, Mention, Reaction, Sửa/Xoá
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 5 SP | **SRS:** `FR-CHAT-04`
- **Acceptance Criteria:**
  - **Given** `MEMBER` thường gửi `@channel` trong kênh có > `LARGE_CHANNEL_THRESHOLD` (300) thành viên, **When** gửi tin, **Then** server từ chối broadcast `@channel` và ghi nhận cảnh báo quyền.
  - **Given** tác giả xoá mềm tin nhắn `seq = 42`, **When** cập nhật DB thành công, **Then** giữ nguyên tombstone `seq = 42`, phát `chat.message.deleted` qua Outbox Relay và cập nhật Search index.

### `CHAT-004` — Presence, Typing Indicator & Unread Cursor (Joined Channels)
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 5 SP | **SRS:** `FR-CHAT-05`, `FR-CHAT-06`
- **Acceptance Criteria:**
  - **Given** kênh có 5.000 `channel_members` nhận 1 tin nhắn mới, **When** xử lý giao dịch lưu tin, **Then** số SQL queries là `O(1)` (0 truy vấn quét `channel_members`, 0 ghi hàng loạt `read_cursors`).
  - **Given** user đánh dấu đã đọc tới `seq = 500`, **When** gửi `chat.mark_read`, **Then** `read_cursors.last_read_seq` cập nhật bằng `GREATEST(last_read_seq, 500)`.

### `BASE-001` — Upload Tệp Đính kèm An toàn & Chống XSS (Nửa sau GĐ3, tái dùng GĐ4)
- **Vai phụ trách:** Backend, Frontend, Security | **Ước lượng:** 5 SP | **SRS:** `FR-BASE-01`, `FR-BASE-02`
- **Acceptance Criteria:**
  - **Given** user xin pre-signed upload cho file `image/png` ≤ 25 MB, **When** cố tình upload file thực chất chứa mã HTML/SVG hoặc vượt 25 MB lên MinIO rồi gọi `POST /files/:id/complete`, **Then** backend kiểm tra magic bytes / kích thước thật thất bại, đánh dấu file `DELETED` và không cho gắn vào tin nhắn/trang Wiki.
  - **Given** user nhập `<script>alert(1)</script>` hoặc link `[x](javascript:alert(1))` vào Chat hoặc Wiki, **When** render lên giao diện, **Then** nội dung bị sanitize/chặn thực thi script hoàn toàn.

---

## Epic 3: Soạn thảo Cộng tác (`EPIC-DOC`)

### `DOC-001` — Đồng soạn thảo TipTap + Yjs Multi-Gateway & Server ACL
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 8 SP | **SRS:** `FR-DOC-01`, `FR-DOC-02`
- **Acceptance Criteria:**
  - **Given** 2 `EDITOR` nối vào 2 Gateway khác nhau cùng sửa một tài liệu, **When** gõ đồng thời, **Then** Gateway định tuyến/đồng bộ Yjs sync + awareness qua nhau và gom batch ghi DB (300–500ms) không mất chữ.
  - **Given** một `EDITOR` đang mở `/ws/docs/:docId` bị Admin hạ xuống `VIEWER`, **When** API commit đổi quyền, **Then** `ctrl:revoke` (`DOC_ROLE_CHANGED`) thông báo về Gateway để chặn mọi frame `Yjs Update` tiếp theo với mã `4003`.

### `DOC-002` — Bình luận MIT, Compaction An toàn, Named Version & Offline Sync
- **Vai phụ trách:** Backend, Frontend, QA | **Ước lượng:** 8 SP | **SRS:** `FR-DOC-03`, `FR-DOC-04`, `FR-DOC-05`
- **Acceptance Criteria:**
  - **Given** user tạo inline comment, **When** lưu, **Then** dùng custom ProseMirror `Mark` (`threadId`, 100% MIT) + bảng `doc_comments`, không dùng bất kỳ gói `@tiptap-pro/*` nào.
  - **Given** Compaction Worker chạy song song trong lúc 4 client online và 1 client offline vừa đồng bộ lại, **When** hoàn tất, **Then** worker dùng `pg_advisory_xact_lock` và chỉ xoá đúng các `id = ANY($mergedIds)` đã gộp; 5/5 client hội tụ cùng 1 nội dung.

---

## Epic 4: Wiki & Độ tin cậy Tri thức (`EPIC-WIKI`)

### `WIKI-001` — Space, Cây trang, Xem/Khôi phục Snapshot & Backlinks Lọc Quyền
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 5 SP | **SRS:** `FR-WIKI-01`, `FR-WIKI-02`, `FR-WIKI-06`
- **Acceptance Criteria:**
  - **Given** trang có ≥ 2 phiên bản snapshot, **When** Owner mở xem nội dung snapshot #1 (chỉ đọc) và chọn "Khôi phục", **Then** nội dung hiện tại quay về snapshot #1 và lưu mốc lịch sử mới.
  - **Given** `Trang-A` (Public Space) có backlink từ `Trang-Mật` (Restricted Space) và `Guest1` chỉ có quyền xem `Trang-A`, **When** `Guest1` mở `Trang-A`, **Then** mục Backlinks **ẩn hoàn toàn** `Trang-Mật`.

### `WIKI-002` — Live-editing, Owner bắt buộc, Xác minh, Trang cũ & Archive
- **Vai phụ trách:** Backend, Frontend, QA | **Ước lượng:** 5 SP | **SRS:** `FR-WIKI-03`, `FR-WIKI-04`, `FR-WIKI-05`
- **Acceptance Criteria:**
  - **Given** trang `PUBLISHED` bị sửa trực tiếp bởi người có quyền `EDITOR`, **When** đồng bộ Yjs xong, **Then** thay đổi cập nhật trực tiếp (live-editing), trang giữ nguyên Owner và trạng thái xác minh (hoặc tuỳ chọn nhắc xác minh lại).
  - **Given** trang vượt quá `verify_expires_at`, **When** job nền Stale Checker chạy, **Then** `is_stale = true`, Owner nhận thông báo in-app và banner cảnh báo hiện trên trang & tìm kiếm; nếu chuyển sang `ARCHIVED`, trang bị ẩn khỏi tìm kiếm mặc định.

### `WIKI-003` — Chuyển giao Quyền sở hữu Wiki khi Owner rời Tổ chức
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 3 SP | **SRS:** `FR-WIKI-03`, `FR-AUTH-06`
- **Acceptance Criteria:**
  - **Given** thành viên A sở hữu 12 trang `PUBLISHED`, **When** Admin vô hiệu hoá A, **Then** API/UI yêu cầu chọn người tiếp nhận, cập nhật `owner_user_id` của cả 12 trang và ghi `audit_logs`.

---

## Epic 5: Tìm kiếm Toàn cục theo Quyền (`EPIC-SRCH`)

### `SRCH-001` — Tìm kiếm Không dấu (`đ→d`), Chịu lỗi gõ & Highlight
- **Vai phụ trách:** Backend, Frontend | **Ước lượng:** 5 SP | **SRS:** `FR-SRCH-01`, `FR-SRCH-02`
- **Acceptance Criteria:**
  - **Given** trang Wiki có tiêu đề `"Quy trình điều phối đường dài"`, **When** tìm `"quy trinh dieu phoi duong dai"` hoặc `"dieu pho"`, **Then** kết quả trả về đúng trang kèm snippet highlight.

### `SRCH-002` — Lọc Quyền 0ms Fail-Closed & Chống rò rỉ `total_hits`
- **Vai phụ trách:** Backend, Security, QA | **Ước lượng:** 8 SP | **SRS:** `FR-SRCH-03`
- **Acceptance Criteria:**
  - **Given** kênh vừa chuyển từ `PUBLIC` sang `PRIVATE` tại `T0` (trước khi Meilisearch index kịp cập nhật) và có từ khoá `"ProjectApollo"`, **When** user không còn quyền gọi `GET /search?q=ProjectApollo` tại `T0 + 50ms`, **Then** post-check loại bỏ mọi item không còn quyền và **trả về `hits = []` cùng `total_hits` đã điều chỉnh = `0`** (không trả tổng thô = 1).
  - **Given** `Guest1` tìm tên một nhân viên không cùng kênh/space được gán, **When** gọi search hoặc typeahead, **Then** `hits = []`, không lộ danh bạ nhân sự nội bộ.
