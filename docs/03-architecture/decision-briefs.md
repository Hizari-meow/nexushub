# Bản Tóm tắt Quyết định Kiến trúc (Decision Briefs) — Hướng dẫn Tự bảo vệ Thiết kế

**Phiên bản:** 1.1.0 (Đồng bộ sau Review độc lập GĐ1 — bổ sung `ADR-0007`, `ADR-0009` và các sửa đổi an toàn)  
**Người lập:** `[VAI: Solution Architect]` & `[VAI: Tech Lead]`  
**Mục đích:** Giải thích từng quyết định lớn (ADR) bằng ngôn ngữ đơn giản, **giải thích mọi thuật ngữ trước khi dùng**, giúp bạn tự bảo vệ thiết kế khi phỏng vấn.

---

## 1. Kiến trúc Backend & Cách Gateway nói chuyện với Database (`ADR-0001`)
- **Giải thích thuật ngữ:**
  - *Modular Monolith:* Gộp toàn bộ API nghiệp vụ vào 1 ứng dụng duy nhất nhưng chia thư mục thành các khối độc lập, cấm khối này chọc thẳng vào bảng dữ liệu khối khác.
  - *Realtime Gateway:* Tiến trình riêng giữ các ống kết nối liên tục (WebSocket) với trình duyệt để đẩy tin tức thời.
- **Vấn đề là gì:** Nếu gộp WebSocket chung vào API HTTP, mỗi lần cập nhật code HTTP sẽ làm rớt toàn bộ người đang chat. Nếu tách 9 microservices ngay từ đầu, 1 người làm sẽ vỡ trận. Và khi Gateway nhận tin nhắn, làm sao lưu DB mà không mất tin nếu Gateway sập giữa chừng?
- **Đã chọn gì & Loại gì:** Chọn **1 API Modular Monolith + 1 Realtime Gateway tách riêng**, Gateway gọi **API nội bộ** để lưu DB. Loại Microservices (quá nặng); loại cho Gateway chọc thẳng DB (vỡ ranh giới & nhân đôi số kết nối DB); và **sửa lỗi cũ**: Gateway KHÔNG tự phát tin lên loa chung (Redis Pub/Sub) mà để **Outbox Relay Worker** phát sau khi DB đã lưu thành công!
- **Rủi ro còn lại:** Mất thêm ~1–2 ms gọi HTTP nội bộ + độ trễ của Outbox Relay; cần đo trong `SPIKE-01`.
- **Câu hỏi tự kiểm tra:** *"Nếu API vừa lưu tin nhắn `seq=105` vào PostgreSQL xong thì Gateway bị sập đúng lúc chưa kịp báo lại người gửi, các người dùng khác trong kênh có nhận được tin `105` không?"* (Có! Vì Outbox Relay đọc bảng `outbox_events` và tự phát lên Redis Pub/Sub cho các Gateway còn sống.)

---

## 2. Hàng đợi Sự kiện & Outbox Relay (`ADR-0002`)
- **Giải thích thuật ngữ:**
  - *Outbox Relay (`SKIP LOCKED`):* Một người đưa thư chạy nền, cứ vài chục mili-giây lại mở sổ "những việc cần báo" (`outbox_events`) bằng lệnh khoá dòng không chờ (`SKIP LOCKED`), lấy việc chưa gửi để đẩy sang hàng đợi mà không giẫm chân lên nhau nếu chạy nhiều worker.
  - *Out-of-order (Lệch thứ tự):* Tin nhắn `A` vừa bị sửa xong rồi bị xoá ngay sau đó, nhưng vì lý do mạng, công việc "xoá khỏi bộ máy tìm kiếm" lại chạy xong *trước* công việc "cập nhật nội dung sửa".
- **Vấn đề là gì:** Cần băng chuyền sự kiện tin cậy nhưng nhẹ RAM (không như Kafka), lại không bị lỗi tin đã xoá bỗng nhiên hiện lại trên thanh tìm kiếm do đến lệch thứ tự.
- **Đã chọn gì & Loại gì:** Chọn **PostgreSQL Outbox + Outbox Relay + Redis Streams & Pub/Sub**. Khi Search Worker nhận việc, nó **hỏi lại trạng thái mới nhất của bản ghi trong PostgreSQL (hoặc so sánh số phiên bản)** trước khi ghi vào Meilisearch. Loại Kafka (tốn 1–2 GB RAM JVM, thừa cho ~100 tin/giây) và NATS (thêm container mới khi đã có Redis).
- **Rủi ro còn lại:** Redis giữ dữ liệu trên RAM nên phải cắt gọn stream định kỳ (`MAXLEN`), dựa vào PostgreSQL nếu cần xem lịch sử lâu dài.
- **Câu hỏi tự kiểm tra:** *"Tại sao dù tin `MessageUpdated` chạy sau `MessageDeleted` ở Search Worker thì tin nhắn đã xoá vẫn không bị hiện lại trên kết quả tìm kiếm?"*

---

## 3. Công cụ Tìm kiếm: Meilisearch vs OpenSearch vs PostgreSQL FTS (`ADR-0003`)
- **Giải thích thuật ngữ:** *Full-Text Search (FTS)* là tìm kiếm theo từ khoá trong văn bản dài hỗ trợ không dấu và gõ sai chính tả nhẹ; *Index* là cuốn mục lục riêng để tìm nhanh.
- **Vấn đề là gì:** Tìm tiếng Việt không dấu ("dieu phoi" khớp "điều phối") mượt mà trên 1 container nhẹ.
- **Đã chọn gì & Loại gì:** Chọn **Meilisearch**. Loại OpenSearch (quá nặng RAM cho 1 dev) và PG FTS (xếp hạng/typo tolerance yếu hơn khi bảng `messages` phình to).
- **Rủi ro còn lại:** Có thể xử lý chưa chuẩn chữ `"đ/Đ"` tiếng Việt hoặc chậm nếu user thuộc > 500 nhóm quyền → kiểm chứng ở `SPIKE-03`.
- **Câu hỏi tự kiểm tra:** *"Nếu Meilisearch không tự chuyển chữ `đ` thành `d`, bạn sửa bằng cách nào?"* (Tạo thêm trường `search_text_folded` đã chuyển `đ→d` và bỏ dấu khi index.)

---

## 4. Soạn thảo Cộng tác & Compaction An toàn (`ADR-0004`)
- **Giải thích thuật ngữ:**
  - *CRDT (Yjs):* Thuật toán toán học giúp nhiều người gõ cùng lúc hoặc sửa offline ở nhà rồi ghép lại tự ra 1 kết quả giống nhau 100%, không cần trọng tài trung tâm như *OT*.
  - *Advisory Lock (`pg_advisory_xact_lock`):* Một "ổ khoá logic tạm thời" trong PostgreSQL gắn với mã tài liệu — giúp người ghi mới và người dọn nén (Compactor) phải xếp hàng lần lượt theo từng tài liệu, không đụng nhau.
  - *`loadingRooms` & `gw_sync_step1`:* Khoá chống tạo đè phòng khi nhiều người vào cùng lúc trên 1 Gateway, và bước Gateway mới mở phòng chủ động hỏi Gateway khác gửi phần chữ còn nằm trong bộ đệm RAM 400ms chưa kịp xuống ổ đĩa.
- **Vấn đề là gì:** Tránh gói trả phí `@tiptap-pro/*`, tránh gọi DB cho từng phím gõ, đồng bộ qua nhiều Gateway không bị rớt chữ (bài học từ `SPIKE-02` Lượt 1) và nén lịch sử Yjs không làm mất chữ đang ghi song song.
- **Đã chọn gì & Loại gì:** Chọn **TipTap MIT + Yjs**, custom ProseMirror `Mark` cho bình luận; Gateway đệm frame sớm (`earlyQueue`), dùng `loadingRooms`, subscribe Redis trước khi đọc DB + `gw_sync_step1`; gom nhóm 400 ms/lần rồi ghi DB; dùng `pg_advisory_xact_lock` và chỉ `DELETE` đúng `id = ANY($mergedIds)`. Cắt Templates & Visual Diff sang Đợt 2; Wiki dùng live-editing.
- **Rủi ro còn lại:** **Tối đa ~400 ms chỉnh sửa có thể mất nếu gateway chết VÀ client không quay lại** (nếu client còn sống hoặc quay lại với `y-indexeddb` thì khôi phục 100%); cần chạy thêm bài test ngẫu nhiên hàng trăm lượt ở GĐ4.
- **Câu hỏi tự kiểm tra:** *"Tại sao lần chạy thử đầu tiên với 2 Gateway lại không hội tụ, và bạn đã thêm 3 cơ chế gì để sửa?"*

---

## 5. Cô lập Multi-tenant, 2 DB Roles & Phân vùng (`ADR-0005`)
- **Giải thích thuật ngữ:**
  - *RLS (`FORCE ROW LEVEL SECURITY`):* Khoá bảo vệ trong PostgreSQL buộc mọi câu truy vấn chỉ thấy đúng dữ liệu của công ty (`workspace_id`) đang đăng nhập.
  - *Hai DB Roles:* `app_rls_user` là tài khoản DB cho API (bị RLS khoá chặt theo từng công ty); `worker_system_user` là tài khoản DB quyền tối thiểu cho chương trình chạy nền (`NOBYPASSRLS`, chỉ được mở khoá đúng bảng `outbox_events` và hàm tạo partition, không đọc được bảng tin nhắn hay kênh của khách hàng).
- **Vấn đề là gì:** Nếu bật `FORCE RLS` cho tất cả mọi người, Outbox Relay chạy nền sẽ bị khoá không đọc được `outbox_events` đa công ty! Ngoài ra PostgreSQL không cho tạo khoá ngoại (FK) trỏ vào bảng `messages` đã chia ngăn theo tháng nếu thiếu ngày tạo `created_at`.
- **Đã chọn gì & Loại gì:** Tách **2 DB roles**; sửa DDL bảng `message_reactions` mang thêm `message_created_at` (còn `parent_message_id` tự kiểm tra trong transaction ứng dụng); thêm **test CI tự động kiểm tra `pg_class`** đảm bảo mọi bảng có `workspace_id` đều phải bật `FORCE RLS`.
- **Rủi ro còn lại:** Quên `SET LOCAL` trên connection pool sẽ gây rò rỉ dữ liệu → bắt buộc bọc qua hàm `withTenantTx` duy nhất.
- **Câu hỏi tự kiểm tra:** *"Vì sao phải tạo tới 2 tài khoản PostgreSQL (`app_rls_user` và `worker_system_user`), và làm sao ngăn một migration mới quên bật RLS?"*

---

## 6. Giao thức Tin cậy Chat, Mode 1 Outbox Relay & Heartbeat `last_seq` (`ADR-0006`)
- **Giải thích thuật ngữ:** *Heartbeat `last_seq`* là nhịp tim kiểm tra mỗi 25 giây giữa trình duyệt và Gateway, đính kèm số thứ tự tin mới nhất của phòng chat — nghĩa là một tin bị mất âm thầm trên kênh im ắng có thể được phát hiện chậm tới 25 giây; còn khi Gateway sập hẳn, trình duyệt kết nối lại và gọi bù ngay lập tức.
- **Vấn đề là gì:** Chọn phát 1 đường (chỉ Outbox Relay — Mode 1) hay phát 2 đường (API phát ngay + Outbox Relay lưới an toàn — Mode 2)?
- **Đã chọn gì & Loại gì:** Chọn **Mode 1 (Outbox Relay + `outbox:wakeup` + polling dự phòng)** làm mặc định vì **ĐƠN GIẢN HƠN (một đường phát, không bắn trùng 2x Pub/Sub)** — không phải vì nhanh hơn (Mode 2 đo được `p95 = 22 ms` vs Mode 1 `40 ms`, nhưng `40 ms` đã dư rất nhiều so với `300 ms`). Gateway khử trùng theo `seq` trước khi đẩy client; client bắt buộc có bộ đệm sắp xếp theo `seq` + tự gọi bù khi thiếu.
- **Rủi ro còn lại:** Nếu tín hiệu đánh thức Redis rơi mất, polling dự phòng sẽ gánh (tăng nhẹ độ trễ cho tin đó); số đo `p95 = 40 ms` ở spike chưa tính chi phí `FORCE RLS` & kiểm tra thành viên.
- **Câu hỏi tự kiểm tra:** *"Vì sao bạn chọn Mode 1 dù Mode 2 có p95 thấp hơn trong spike? Và điều gì xảy ra nếu chỉ tin vào thứ tự gói tin tới mà không làm bộ đệm sắp xếp theo `seq` ở client?"*

---

## 7. Xác thực, WS Ticket & Công cụ Database Drizzle (`ADR-0007`)
- **Giải thích thuật ngữ:**
  - *One-time WS Ticket:* Trình duyệt không được phép nhét thẻ chứng minh (`Authorization` header) vào lệnh mở WebSocket chuẩn, mà nếu nhét thẳng thẻ 15 phút lên đường link URL sẽ lộ trong nhật ký máy chủ. Vì vậy trình duyệt xin một **"vé vào cửa dùng 1 lần, hết hạn sau 30 giây"** (`GETDEL` trong Redis) để qua cửa WebSocket!
  - *Origin Check:* Kiểm tra xem kết nối WebSocket có đúng xuất phát từ trang web NexusHub của mình hay từ một trang web lạ lừa đảo (*chống tấn công CSWSH*).
  - *Drizzle ORM:* Thư viện TypeScript nhẹ giúp viết truy vấn SQL an toàn kiểu dữ liệu mà không che giấu cơ chế transaction hay làm khó việc chia ngăn bảng (`PARTITION BY RANGE`) như Prisma.
- **Vấn đề là gì:** Cần chọn workspace sau khi đăng nhập, giữ bảo mật WebSocket dài hạn (làm mới thẻ 15 phút qua `auth.refresh`), và chọn công cụ viết SQL tương thích tốt với `SET LOCAL` RLS & Partition.
- **Đã chọn gì & Loại gì:** Chọn **Pre-auth → `select-workspace` → JWT 15m + Refresh Rotation**, **WS Ticket 30s (`GETDEL`) + Origin check + `auth.refresh`**, và **Drizzle ORM + `pg` + SQL Migrations** (tạo partition tự động 3 tháng tới). Loại đưa JWT lên URL và loại Prisma (vì khó thao tác partition/RLS/advisory lock thuần thục).
- **Rủi ro còn lại:** Cần viết SQL thuần trong các file migration cho phần partition và RLS policy → kiểm soát bằng CI schema assertion test.
- **Câu hỏi tự kiểm tra:** *"Tại sao trình duyệt không gửi luôn JWT qua header `Authorization` khi mở WebSocket, và giải pháp WS Ticket của bạn hoạt động ra sao?"*

---

## 8. Observability Xuyên Tiến Trình (`ADR-0009`)
- **Giải thích thuật ngữ:** *Distributed Tracing (`traceId`)* giống như gắn một "mã vận đơn" chung cho một yêu cầu: khi bấm gửi tin nhắn, mã đó đi từ trình duyệt → Gateway → Internal API → dòng `outbox_events` → Worker → Gateway nhận, giúp xem chính xác khâu nào tốn bao nhiêu mili-giây.
- **Vấn đề là gì:** Lỗi chậm hoặc rớt tin đi qua 4–5 tiến trình khác nhau rất khó tìm thủ phạm nếu chỉ `console.log` rời rạc.
- **Đã chọn gì & Loại gì:** Chọn **OpenTelemetry + Pino JSON (che token/mật khẩu) + Prometheus `/metrics`** (đặt trong profile Docker `obs` để không tốn RAM khi không cần đo).
- **Rủi ro còn lại:** Bật trace 100% ở tải cao có thể tốn CPU → áp dụng sampling khi cần.
- **Câu hỏi tự kiểm tra:** *"Làm thế nào một `traceId` không bị đứt đoạn khi tin nhắn đi qua bảng `outbox_events` trong PostgreSQL sang Worker?"* (Lưu `trace_id` thành một cột trong `outbox_events`!)

---

## 9. Mô hình Phân quyền Thống nhất, Phân trang Cursor & Search ACL (`ADR-0010`)
- **Giải thích thuật ngữ:**
  - *Fail-closed:* Hỏi thẳng PostgreSQL thay vì dùng cache Redis cũ khi search để đạt 0ms bảo vệ.
  - *Phân trang theo cursor trên thứ hạng gốc:* Đánh dấu vị trí đã đọc tới đâu trên danh sách kết quả thô của Meilisearch, lặp tối đa vài vòng lấy thêm cho tới khi gom đủ `limit` kết quả hợp lệ sau lọc quyền (thay vì lấy dư cố định 4x hoặc dùng offset sau lọc).
- **Vấn đề là gì:** Nếu chỉ lọc quyền sau khi Meilisearch trả về 10 kết quả, trang 1 có thể bị rỗng (`0` items dù trang sau vẫn có kết quả hợp lệ — như đã gặp ở `SPIKE-03` Kịch bản C); còn nếu chỉ lấy dư cố định `4x` vẫn có thể thiếu nếu > 75% kết quả bị lọc!
- **Đã chọn gì & Loại gì:** Query quyền trực tiếp PG; không trả `total_hits` thô khi có item bị loại; lặp lấy theo cursor thứ hạng gốc (có trần `MAX_FETCH_ROUNDS = 3`); lọc ACL cả Backlinks & Member search.
- **Rủi ro còn lại:** Nếu user thuộc hàng trăm kênh private trên tập hàng chục nghìn tài liệu, bộ lọc `acl_tokens` có thể chậm → đo trước ở mini-spike đầu GĐ5 (`RSK-021`); tiếng Việt `đ/Đ` mới thử trên 5 mẫu.
- **Câu hỏi tự kiểm tra:** *"Vì sao không dùng `offset` sau khi đã lọc quyền để phân trang, và tại sao lấy dư cố định `4x` vẫn chưa đủ?"*

---

## 10. Chuỗi `seq`, Joined vs Browse Channels & Unread (`ADR-0011`)
- **Giải thích thuật ngữ:** *Joined Channels vs Browse Public Channels*: Người dùng mới chỉ mặc định "vào" kênh `#general` (hiện ở thanh bên và đếm số tin chưa đọc); các kênh công khai khác vẫn xem được ở mục "Duyệt kênh", khi nào bấm "Tham gia" mới có mặt trong bảng `channel_members` và `read_cursors`.
- **Vấn đề là gì:** Giải quyết mâu thuẫn trước đây giữa `ADR-0010` (mọi nhân viên xem được kênh công khai) và `ADR-0011` (`INNER JOIN channel_members` để tính chưa đọc), đồng thời xử lý cập nhật badge thanh bên cho kênh chưa mở mà vẫn giữ O(1) khi gửi tin.
- **Đã chọn gì & Loại gì:** Giữ `channel_sequences` atomic `UPDATE ... RETURNING`; tách Joined Channels (tối đa 50 kênh active nhận push badge trên Gateway, còn lại poll 30s `unread-summary`) vs Browse Public Channels; giữ tombstone `seq` cho tin xoá; tách Thread khỏi unread kênh chính.
- **Rủi ro còn lại:** Kênh đơn lẻ spam > 500 tin/s liên tục sẽ chờ nhau ở dòng `channel_sequences` của riêng kênh đó.
- **Câu hỏi tự kiểm tra:** *"Tại sao một kênh Public có 5.000 nhân viên trong công ty lại khớp được với truy vấn `INNER JOIN channel_members` của bảng unread mà không bị lỗi?"*
