# ADR-0003: Công cụ Tìm kiếm & Lọc Quyền — Meilisearch vs OpenSearch vs PostgreSQL FTS

- **Trạng thái:** Accepted — Đã duyệt sau thực nghiệm `SPIKE-03B` (2026-12-03: Meilisearch + hậu kiểm PostgreSQL fail-closed)
- **Ngày:** 2026-11-27 (Cập nhật số đo & quyết định duyệt `SPIKE-03B`: 2026-12-03)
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

## 5. Kết quả Kiểm chứng Thực nghiệm `SPIKE-03B` (`50.000` Tài liệu Tiếng Việt, `100/300/500` ACL Scopes, `3` Vòng lặp)

Chi tiết đầy đủ và dữ liệu thô xem tại [spike-03b-report.md](../../05-quality/spike-03b-report.md) (mã kiểm chứng: `spikes/spike-03-search-acl/run-spike-03b.ts`, tiêu chí khoá cứng trước khi chạy `SHA-256: fb1fcfdb93cce16a9b33b0d9df1836af24fa46f225d18ccd0832ab0f3b55fbda`):

| Hạng mục Đo (`i9-9880H`, Docker Desktop) | **Meilisearch `1.12.8` (`acl_tokens` + `*_folded`)** | **PostgreSQL 16 (`FORCE RLS` + SQL ACL thật)** |
|---|---|---|
| **Độ trễ `100 / 300 / 500` ACL scopes (`360` queries/mốc)** | **Riêng Meilisearch (`MeiliOnly`):** `p95 = 9,17 / 11,38 / 11,86 ms`, `p99 = 11,88 / 15,07 / 18,27 ms`, **`0` lỗi parser/độ dài** (`21,7 KB` ở `500` UUID tokens). **Trọn vòng Hybrid E2E (`PG scopes + Meili + PG post-check`):** gộp 3 vòng `p95 = 72,63 / 80,08 / 78,64 ms`, `p99 = 89,50 / 86,98 / 93,63 ms` *(Vòng 3 đơn lẻ: `85,18 / 89,57 ms` do 2 giao dịch PG RLS)*. | **`PG-FTS` (`tsvector` + `unaccent`/`vn_fold`):** `p95 = 99,65 / 140,01 / 134,83 ms`, `p99 = 158,17 / 170,06 / 166,97 ms`. **`PG-Hybrid` (thêm fallback `pg_trgm` khi lỗi gõ):** `p50 = 74,75–76,20 ms` nhưng **`p95 = 2.772,23–2.843,72 ms`** (`~2,8 s`), `p99 = 2.936,15–3.334,16 ms`. |
| **Chất lượng `56` truy vấn tiếng Việt (`4` nhóm × `14`)** | **`56 / 56` (`100%` Top-1)** — Không dấu `14/14`, chữ `đ/Đ` `14/14`, sai chính tả nhẹ `14/14`, từ ghép `14/14`; **`0` rò rỉ** `TRAP_DOCS`. | `PG-FTS`: **`42 / 56` (`75%`)** — **sai chính tả nhẹ `0/14` (`0%`)**. `PG-Hybrid` (`pg_trgm`): **`56 / 56` (`100%`)** nhưng đánh đổi `p95 ~ 2,8 giây` trên DB chính. |
| **Thời gian Index `50.000` docs & RAM Container** | Index ban đầu: **`5,42–6,77 s`** (TB `5,92 s`); cập nhật 1 doc: `p50 = 150,5–178,9 ms`; RAM sau tải: **`256,0–309,1 MiB`** (LMDB `~164–170 MiB`). | Nạp + tạo 2 GIN index: **`10,03–11,06 s`** (TB `10,57 s`); cập nhật 1 doc đồng bộ: `p50 = 80,0–98,7 ms` (`0 ms` lag); RAM container: **`141,4–145,7 MiB`**. |

**Kết luận & Lưu ý Phương pháp luận sau `SPIKE-03B` (Đã duyệt 2026-12-03):**
1. Duyệt phương án **Meilisearch `v1.12` + trường chuẩn hoá tiếng Việt (`đ→d` + bỏ dấu NFD) + lớp Live PostgreSQL Post-Check Fail-Closed theo [ADR-0010](ADR-0010-unified-authorization-and-search-acl-sync.md)** (chưa cần gộp nhóm quyền ở quy mô `<= 500` phạm vi quyền).
2. **Ghi chú trung thực về số liệu:** Kết luận đạt ngưỡng của `MeiliHybridE2E` (`p95 = 80,08 ms`) tính trên phân phối gộp 3 vòng, còn xét riêng Vòng 3 có mốc chạm `85,18 / 89,57 ms` (`>=` ngưỡng cảnh báo sát trần `85 ms`) kèm hiện tượng độ trễ tăng dần từ Vòng 1 → Vòng 3 ở cả hai động cơ do trôi môi trường (nhiệt CPU laptop `i9-9880H`, tăng dung lượng mmap và I/O nền Docker Desktop). Trong GĐ5 sẽ gộp câu SQL đọc phạm vi quyền thành **một truy vấn duy nhất**, tái sử dụng kết nối DB an toàn và đo lại trực tiếp trong mạng nội bộ Docker Compose.
3. **Giới hạn đối chứng:** Bộ 56 câu của `SPIKE-03B` cùng nguồn sinh với corpus mẫu (đã bổ sung thêm `24` câu tiếng Việt độc lập ngoài mẫu vào bộ test GĐ5), và kết quả PostgreSQL phản ánh cách triển khai chuẩn `postgres:16-alpine` (`simple` + `unaccent` + `pg_trgm` `word_similarity` trên đoạn văn), không phải giới hạn tuyệt đối của hệ sinh thái PostgreSQL.

## 6. Điều kiện xem xét lại (Revisit Triggers)
- Cân nhắc gộp nhóm token quyền (group/role token compaction) nếu trong tương lai xuất hiện người dùng thuộc **`> 2.000` phạm vi quyền riêng lẻ** làm tăng kích thước payload filter và thời gian đọc quyền từ PostgreSQL.
- Chuyển lên **OpenSearch** nếu quy mô vượt hàng chục triệu tài liệu/workspace hoặc cần phân tích aggregation phức tạp (compliance e-discovery toàn doanh nghiệp).
