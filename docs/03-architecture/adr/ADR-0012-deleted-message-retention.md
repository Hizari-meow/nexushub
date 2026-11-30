# ADR-0012: Chính sách Xoá Mềm Tin Nhắn & Không Rò Rỉ Nội Dung

- **Trạng thái:** Accepted (GĐ3c Bước 0 — vá GĐ3b)
- **Ngày:** 2026-11-30
- **Người đề xuất:** `[VAI: Security Engineer & Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead]`

## 1. Bối cảnh (Context)
Khi người dùng xoá một tin nhắn trong kênh hoặc thread, hệ thống cần bảo đảm hai yêu cầu song song:
1. **Tính toàn vẹn chuỗi `seq` & bối cảnh hội thoại:** Không tạo khoảng trống `seq` gây hiểu nhầm cho cơ chế bù tin `afterSeq` và giữ được vị trí tombstone trong thread (để người đọc biết tin gốc đã bị gỡ).
2. **Bảo mật & quyền riêng tư:** Nội dung văn bản gốc, danh sách `@mention` và reaction của tin đã xoá không được lộ ra ở bất kỳ đường đọc nào (lịch sử kênh, `afterSeq`, preview/replies thread, Gateway cache 5 s, Internal hydrate, unread/mention badge, hay danh sách kênh).

## 2. Các Phương Án Cân Nhắc
| Phương án | Mô tả | Ưu điểm | Nhược điểm |
|---|---|---|---|
| **A. Xoá cứng (`DELETE FROM messages`)** | Xoá bản ghi khỏi bảng `messages`. | Không còn dấu vết nội dung trong DB. | Phá vỡ tính liên tục `seq` (tạo gap vĩnh viễn khiến client/bộ đệm hiểu nhầm là mất gói), làm mồ côi thread replies. |
| **B. Giữ nội dung gốc trong DB, chỉ gán `deleted_at` và lọc ở tầng ứng dụng** | Lưu nguyên `content` để phục vụ eDiscovery nếu sau này cần, chỉ ẩn ở `hydrateMessages`. | Có thể khôi phục hoặc tra cứu tuân thủ khi có yêu cầu pháp lý. | Dữ liệu nhạy cảm/xoá nhầm vẫn nằm dưới dạng plaintext trong DB backup/dump/analytics; một truy vấn SQL quên `WHERE`/`deleted_at` sẽ rò rỉ ngay lập tức. |
| **C. Tombstone xoá sạch nội dung ngay + Lọc phòng thủ chiều sâu (ĐƯỢC CHỌN)** | Đặt `deleted_at = now()`, ghi đè `content = ''`, `mention_channel = false`, xoá `message_mentions`; giữ lại khung tombstone (`id`, `seq`, `parent_message_id`, `deleted_at`). Tầng hydrate vẫn kiểm tra `deleted_at` và che toàn bộ `content`, `mentionChannel`, `mentionedUserIds`, `reactions`; Gateway không cache tin đã xoá. | Bảo vệ dữ liệu riêng tư ngay tại DB và bản sao lưu; giữ nguyên mạch `seq` liên tục không gap; vẫn chặn rò rỉ nếu tồn tại dữ liệu di sản chưa xoá sạch `content`. | Không thể un-delete sau khi xoá (phù hợp kỳ vọng người dùng với sản phẩm nhóm SaaS mặc định; nếu sau này cần eDiscovery cho gói Enterprise thì bổ sung bảng archive mã hoá tách riêng với quyền hạn chế). |

## 3. Quyết định (Decision)
Áp dụng **Phương án C — Tombstone xoá sạch nội dung + Phòng thủ chiều sâu**:
1. **Khi `deleteMessage` chạy trong DB:**
   - Cập nhật nguyên tử `SET deleted_at = now(), content = '', mention_channel = false` trên `messages`.
   - Xoá ngay các bản ghi liên quan trong `message_mentions`.
   - Giữ lại khung tombstone (`seq`, `parent_message_id`, `reply_count`, `deleted_at`) để thread và bộ bù tin `afterSeq` không đứt gãy.
2. **Trên mọi đường đọc (`ChatService.hydrateMessages`):**
   - Với mọi bản ghi có `deleted_at IS NOT NULL`, luôn trả về `content = ""`, `mentionChannel = false`, `mentionedUserIds = []`, `reactions = []` (che được cả trường hợp dữ liệu cũ còn sót plaintext).
3. **Trên Gateway & Unread:**
   - Gateway huỷ cache 5 s local + Redis khi nhận `chat.message_deleted` và từ chối ghi cache cho bản ghi có `deletedAt != null`.
   - `getUnreadSummary` lọc `m.deleted_at IS NULL` cho cả `unread_count` lẫn `mention_count`.

## 4. Kiểm chứng
- Đã kiểm tra từng đường đọc bằng test tích hợp thường trực trong `tests/integration/chat-collab.test.ts`: lịch sử kênh, bù tin `afterSeq`, thread preview + replies, `/internal/chat/...` (đơn lẻ và batch-range), Redis cache trên Gateway, `unread-summary`, và `GET /channels`, bao gồm cả kịch bản giả lập dòng DB di sản còn `content` khi `deleted_at IS NOT NULL`.
