# ADR-0004: Soạn thảo Cộng tác — CRDT (Yjs) vs OT, Multi-Gateway & Compaction An toàn

- **Trạng thái:** Accepted (Cập nhật v1.2 sau thực nghiệm `SPIKE-02`)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
NexusHub cần đồng soạn thảo cộng tác hoàn toàn bằng mã nguồn mở MIT (`@tiptap/core@2.27.3`, `@tiptap/starter-kit@2.27.3`, `@tiptap/extension-collaboration@2.27.3`, `@tiptap/pm@2.27.3`, `yjs@13.6.33` đã kiểm chứng `MIT` ở `SPIKE-02`), không dùng `@tiptap-pro/*`. Thực nghiệm `SPIKE-02` Lượt 1 cho thấy **nếu thiếu cơ chế đồng bộ phòng giữa nhiều Gateway**, 2 Gateway mở cùng `docId` sẽ mất hội tụ (`0/20` FAIL), và đã xác minh 3 cơ chế khắc phục ở Lượt 2 (`20/20` PASS).

## 2. Lựa chọn đã xem xét (Options Considered)
- **CRDT (Yjs) vs OT:** Chọn Yjs (MIT) để hỗ trợ offline tự hội tụ (`y-indexeddb`).
- **TipTap MIT vs `@tiptap-pro/*`:** Cấm `@tiptap-pro/*`; tự viết custom ProseMirror `Mark` (`commentThread`) + `doc_comments` PostgreSQL.
- **Wiki MVP Lõi:** Live-editing trên trang `PUBLISHED` (`DRAFT` chỉ là chưa công khai); xem snapshot cũ & khôi phục (cắt Templates & Visual Diff sang Đợt 2).

## 3. Quyết định (Decision)
1. **3 Cơ chế Bắt buộc cho Yjs Multi-Gateway (từ phát hiện `SPIKE-02`):**
   - **(a) Đệm frame WS đến sớm (`earlyQueue`):** Gắn listener nhận WS frame đồng bộ ngay tại sự kiện `connection` để đệm các `SyncStep1` đến sớm trong lúc chờ `await` kiểm tra ACL & nạp room.
   - **(b) Khử trùng khởi tạo phòng (`loadingRooms`):** Nhiều kết nối vào cùng `docId` trên một Gateway phải chờ chung một Promise khởi tạo room, cấm tạo đè nhiều `Y.Doc()`.
   - **(c) Subscribe Redis trước khi đọc DB + `gw_sync_step1` giữa các Gateway:** Gateway mở room phải `SUBSCRIBE doc:{docId}` trên Redis Pub/Sub **trước** khi gọi API đọc snapshot/updates từ PostgreSQL, sau đó phát ngay `gw_sync_step1` (chứa state vector hiện tại) lên Redis để bất kỳ Gateway nào khác đang giữ updates trong bộ đệm RAM 400ms đẩy bù phần chênh lệch! *(Kết hợp sticky routing theo `docId` tại reverse proxy để tối ưu.)*
2. **Ghi DB theo Lô / Debounce (`400 ms`):**
   - Gateway gom các updates hợp lệ bằng `Y.mergeUpdates` và flush qua API sau mỗi `400 ms` debounce (hoặc 50 updates / 256 KB / đóng room / `SIGTERM`).
   - **Đánh đổi độ bền (Durability):** **Tối đa ~400 ms chỉnh sửa có thể mất nếu gateway chết VÀ client không quay lại** (ví dụ người dùng gõ xong và tắt trình duyệt ngay trong cửa sổ 400ms trước khi Gateway kịp flush xuống PostgreSQL). Nếu client còn sống hoặc quay lại từ `y-indexeddb`, `SyncStep1/2` khôi phục 100% (đã kiểm chứng trong `SPIKE-02` Kịch bản D).
3. **Compaction An toàn Tuyệt đối:**
   - Cả ghi batch và Compaction đều lấy `pg_advisory_xact_lock(hashtext('doc:' || $docId::text))`.
   - Compactor chỉ `DELETE FROM doc_yjs_updates WHERE workspace_id = $wsId AND document_id = $docId AND id = ANY($mergedIds)` (tuyệt đối cấm xoá theo khoảng `BIGSERIAL id <= K`).
4. **Kế hoạch Kiểm thử Ngẫu nhiên Chạy kéo dài (Randomized Multi-Gateway Fuzz/Stress Test):**
   - Bổ sung vào `test-strategy.md` (GĐ4): bài test tự động chạy **hàng trăm lượt lặp (ví dụ 200–500 rounds)** với **thứ tự sự kiện ngẫu nhiên** (join/leave bất kỳ giữa 2 Gateway, random edits, random offline/online windows, random concurrent 200ms compactions, random role downgrades) và khẳng định 100% hội tụ + `0` mất update.

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Khắc phục lỗi thật phát hiện từ `SPIKE-02` Lượt 1; đảm bảo đồng bộ an toàn qua nhiều Gateway và compaction không mất chữ.
- **Đánh đổi:** Thêm một lượt `gw_sync_step1` qua Redis mỗi khi một Gateway mở mới room; cửa sổ ~400ms nếu cả Gateway lẫn client mất đồng thời.

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Nếu bài kiểm tra DOM trình duyệt thật (GĐ4) hoặc fuzz test phát hiện `commentThread` Mark mất neo khi sửa chéo đoạn → lưu thêm `Y.RelativePosition` trong `Y.Map`.
