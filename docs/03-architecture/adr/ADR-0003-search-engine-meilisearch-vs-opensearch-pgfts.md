# ADR-0003: Công cụ Tìm kiếm & Lọc Quyền — Meilisearch vs OpenSearch vs PostgreSQL FTS

- **Trạng thái:** Accepted
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Yêu cầu `FR-SRCH-01..03` và `NFR-05..06` đòi hỏi tìm kiếm toàn cục (tin nhắn, trang Wiki, tài liệu, người dùng) với:
1. Hỗ trợ tiếng Việt **không dấu** (accent-insensitive) và **chịu lỗi gõ nhẹ** (typo tolerance).
2. Highlight đoạn trích (snippet).
3. **Bắt buộc lọc theo quyền đọc** ở tầng truy vấn (kể cả `total_hits`, gợi ý nhanh và không rò rỉ trong khoảng trễ đồng bộ ACL).
4. Vận hành nhẹ nhàng trên Docker Compose bởi 1 lập trình viên.

## 2. Lựa chọn đã xem xét (Options Considered)

| Tiêu chí | Lựa chọn A: **PostgreSQL FTS + `pg_trgm` + `unaccent`** | Lựa chọn B: **OpenSearch** | Lựa chọn C: **Meilisearch** |
|---|---|---|---|
| **Tiếng Việt không dấu & Typo tolerance** | `unaccent` làm tốt không dấu, nhưng fuzzy/typo trên `pg_trgm` với câu dài và ranking BM25 + snippet highlight đa bảng tốn công ghép `UNION ALL` và dễ chậm khi bảng `messages` phình to. | Rất mạnh (BM25, ICU/Vietnamese analyzer, fuzzy, complex nested ACL filter). | **Xuất sắc out-of-the-box:** mặc định bật typo-tolerance, hỗ trợ chuẩn hoá dấu Unicode/tiếng Việt, snippet highlight rất nhanh và API 1-index-hoặc-multi-index gọn. |
| **Lọc quyền (ACL Filter)** | Chung DB với RLS — **không có độ trễ đồng bộ ACL** (ưu điểm lớn nhất!). | Tách index → có độ trễ đồng bộ khi đổi ACL (phải xử lý như `ADR-0010`). | Tách index → hỗ trợ `filter` mạnh trên `workspace_id`, `acl_tokens`, `is_archived`, nhưng vẫn có độ trễ cập nhật bất đồng bộ (giải quyết bằng chiến lược 2 lớp ở `ADR-0010`). |
| **Tài nguyên & Vận hành (1 dev)** | 0 container thêm. | **Rất nặng** (JVM heap 1–2 GB RAM tối thiểu, cấu hình analyzer/mapping phức tạp). | **Nhẹ** (Rust binary ~150–300 MB RAM ở tập dữ liệu vừa, 1 container Docker khởi động trong vài giây). |

## 3. Quyết định (Decision)
Chọn **Meilisearch** làm Search Engine chính cho MVP Lõi, kết hợp với **lớp kiểm tra ACL trực tiếp tại Search API (Hybrid Post-filter / Live Permission Guard theo `ADR-0010`)** để triệt tiêu rủi ro rò rỉ trong khoảng trễ đồng bộ index.

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Đạt ngay trải nghiệm tìm kiếm không dấu, chịu lỗi gõ và highlight mượt mà trên 1 container nhẹ; giảm tải truy vấn `LIKE`/`FTS` nặng lên PostgreSQL chính (đặc biệt trên bảng `messages` có hàng triệu dòng).
- **Đánh đổi:**
  1. Dữ liệu tìm kiếm tách khỏi PostgreSQL nên có độ trễ eventual consistency (mục tiêu < 2s) khi tạo/sửa/xoá hoặc đổi quyền.
  2. Giới hạn độ dài biểu thức `filter` khi user thuộc quá nhiều kênh private (nếu > 1.000 kênh private, cần chiến lược gộp hoặc kiểm chứng giới hạn filter trong Spike 3 — xem `ADR-0010`).
  3. Cần cấu hình `distinct` / ranking / `searchableAttributes` và kiểm tra kỹ hành vi tiếng Việt không dấu của Meilisearch ngay ở giai đoạn đầu (GĐ5).

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Quay về **PostgreSQL FTS (`unaccent` + `pg_trgm`)** nếu trong quá trình triển khai phát hiện Meilisearch tiêu thụ quá nhiều RAM/disk trên môi trường hạn hẹp hoặc giới hạn biểu thức filter ACL của Meilisearch gây nghẽn ở user thuộc nhiều kênh.
- Chuyển lên **OpenSearch** nếu quy mô vượt hàng chục triệu tài liệu/workspace hoặc cần phân tích aggregation phức tạp (compliance e-discovery toàn doanh nghiệp).
