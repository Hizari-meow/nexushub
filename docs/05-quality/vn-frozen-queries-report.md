# Báo cáo Đánh giá Độc lập Bộ 36 Truy vấn Tiếng Việt Đóng Băng (Frozen Eval — GĐ5 Hardening)

**Ngày thực hiện:** 2026-12-04  
**Nguồn dữ liệu đóng băng:** [tests/fixtures/vn-frozen-queries.json](../../tests/fixtures/vn-frozen-queries.json) (`36` truy vấn + `18` tài liệu mới hoàn toàn trên `MESSAGE`, `WIKI_PAGE`, `DOC`)  
**SHA-256 khoá trước khi chạy:** `6e821a63045bbf8b15490363dd6da47748a171bec4530391f869f2716bd9fb5a`  
**Kiểm chứng tự động:** `tests/integration/search.test.ts` — test `"verifies SHA-256 lock and evaluates the separate 36-query frozen Vietnamese dataset (without tuning)"` (kiểm tra khớp đúng `SHA-256` trước khi thực thi).

---

## 1. Tuyên bố Phương pháp & Tính Khách quan (Methodological Disclosure)

> [!IMPORTANT]
> **Ghi nhận bắt buộc về tập `IND-01..21` và bộ 56 câu cơ sở (`LABELED_VN_QUERIES`):**
> - Bộ 56 câu cơ sở (`spikes/spike-03-search-acl/queries-vn-56.ts`) và bộ `IND-01..24` (`packages/shared/src/search-vn-corpus.ts`, đặc biệt nhóm `IND-01..21`) **đã được dùng trong quá trình phát triển và tinh chỉnh GĐ5** (ví dụ tinh chỉnh chuẩn hoá `đ -> d, Đ -> D`, thứ tự trường tìm kiếm, ngưỡng fuzzy). Vì vậy, kết quả `56/56` hay `21/21` trên `IND-01..21` **CHỈ là regression test (kiểm thử hồi quy), KHÔNG phải bằng chứng khách quan** về độ chính xác tổng quát của công cụ tìm kiếm.
> - Bộ **36 truy vấn `FRZ-01..FRZ-36`** dưới đây được viết mới hoàn toàn trên miền chủ đề khác (hoá đơn VAT, Kubernetes OOMKilled, SAML 2.0 XML, Playwright trace, Autovacuum B-tree, NDA, bảo hiểm thiết bị, khấu trừ TNCN...), được **tính và đóng băng SHA-256 TRƯỚC khi chạy**, và **tuyệt đối không dùng để chỉnh bất kỳ dòng code hay cấu hình Meilisearch nào** sau khi quan sát kết quả.

---

## 2. Kết quả Pass / Fail Theo Từng Nhóm (`Top-10` & `Top-1`, Không Tinh chỉnh)

| Nhóm truy vấn (`6` nhóm × `6` câu = `36`) | Mô tả | Số lượng | Đạt `Top-10` | Đạt `Top-1` | Tỷ lệ Đạt | Ghi chú |
|---|---|---|---|---|---|---|
| `accented_exact` (`FRZ-01..06`) | Có dấu đầy đủ + số liệu (`VAT 8%`, `ban đêm`) | `6` | **`6 / 6`** | **`6 / 6`** | **`100%`** | Đạt hoàn hảo |
| `unaccented_natural` (`FRZ-07..12`) | 100% không dấu tự nhiên, câu dài & vừa | `6` | **`6 / 6`** | **`6 / 6`** | **`100%`** | `foldVietnameseSearchText` + `*_folded` khớp tốt |
| `d_stroke_mixed` (`FRZ-13..18`) | Chữ `đ`/`Đ` đầu & giữa âm tiết gõ thành `d`/`D` | `6` | **`6 / 6`** | **`6 / 6`** | **`100%`** | `qForMeili` (`đ→d, Đ→D`) xử lý chuẩn |
| `typo_medium_long` (`FRZ-19..24`) | Lỗi gõ đảo ký tự / ghép từ (`>= 5` chars & cụm nhiều từ) | `6` | **`5 / 6`** | **`5 / 6`** | **`83,3%`** | Sót `1` ca (`FRZ-23`) do có từ thừa `"danh gia"` + typo ngắn `"xaa"` |
| `technical_codes_mixed` (`FRZ-25..30`) | Pha Anh-Việt, mã hiệu (`SAML 2.0`, `SHA-256`, `HTTP 429`) | `6` | **`6 / 6`** | **`6 / 6`** | **`100%`** | Đạt hoàn hảo |
| `adversarial_colloquial` (`FRZ-31..36`) | Tiếng lóng/viết tắt (`k`, `bh`, `tncn`), kẹt Telex, typo 3 ký tự | `6` | **`2 / 6`** | **`2 / 6`** | **`33,3%`** | Chỉ qua `FRZ-34`, `FRZ-36`; trượt `4` ca ngoài năng lực từ điển |
| **TỔNG CỘNG** | **Toàn bộ `36` truy vấn đóng băng** | **`36`** | **`31 / 36`** | **`31 / 36`** | **`86,1%`** | **`5` ca thất bại được liệt kê nguyên trạng bên dưới** |

---

## 3. Chi tiết Toàn bộ 5 Ca Thất bại (Failure Analysis — Không Chỉnh Sửa Để Chạy Lại)

| ID | Nhóm | Truy vấn thử nghiệm | Tài liệu đích kỳ vọng | Đầu ra thật (`returnedCount`) | Nguyên nhân kỹ thuật thực tế |
|---|---|---|---|---|---|
| **`FRZ-23`** | `typo_medium_long` | `"danh gia bao hiem xaa hoi giam tru"` | `frz-wiki-02` *(Quy trình khấu trừ thuế TNCN và bảo hiểm bắt buộc)* | `3` kết quả khác *(top: Báo cáo NPS)* | Truy vấn chứa cụm thừa `"danh gia"` không có trong `frz-wiki-02` + typo từ 3 ký tự `"xaa"` (`< 5` ký tự ngưỡng 1 typo mặc định của Meilisearch); chiến lược giao mặc định (tất cả từ phải khớp hoặc mở rộng khi ít kết quả) không chọn `frz-wiki-02`. |
| **`FRZ-31`** | `adversarial_colloquial` | `"k co hoa don vat 8%"` | `frz-msg-01` *(...xuất hóa đơn điện tử thuế suất VAT 8%...)* | **`0` kết quả** | Chứa tiếng lóng `"k"` (`không`) và `"co"` không xuất hiện trong văn bản gốc và không có bảng đồng nghĩa viết tắt. |
| **`FRZ-32`** | `adversarial_colloquial` | `"bh thiết bị làm việc từ xa"` | `frz-wiki-05` *(Định mức bồi thường bảo hiểm thiết bị làm việc từ xa)* | **`0` kết quả** | Chữ viết tắt `"bh"` (`bảo hiểm`) không tồn tại trong văn bản gốc; Meilisearch không tự bung viết tắt tiếng Việt. |
| **`FRZ-33`** | `adversarial_colloquial` | `"xao du lieu ca nhan gdpr"` | `frz-msg-08` *(Yêu cầu xóa dữ liệu cá nhân theo quy định bảo mật châu Âu...)* | **`0` kết quả** | Kết hợp đồng thời 2 giới hạn: typo từ ngắn `3` ký tự (`"xao"` -> `"xóa"`, dưới ngưỡng typo) và từ khoá suy diễn ngữ nghĩa Anh-Việt `"gdpr"` (không có trong văn bản). |
| **`FRZ-35`** | `adversarial_colloquial` | `"baor hieemr xã hội thuế tncn"` | `frz-wiki-02` *(...thuế thu nhập cá nhân và bảo hiểm...)* | **`0` kết quả** | Dính phím bộ gõ Telex thô (`"baor hieemr"` cho `"bảo hiểm"`) + viết tắt `"tncn"` (`thu nhập cá nhân`) không có trong từ điển đồng nghĩa. |

---

## 4. Kết luận Trung thực

1. Trên truy vấn chuẩn văn phòng/kỹ thuật bằng tiếng Việt (có dấu, hoàn toàn không dấu, lẫn chữ `đ`/`Đ`, pha mã kỹ thuật Anh-Việt và phần lớn lỗi chính tả từ dài), kiến trúc GĐ5 đạt **`29 / 30`** (`96,7%`, chỉ hụt `1` ca có từ không xuất hiện `"danh gia"` + typo ngắn 3 ký tự `"xaa"`).
2. Khi đưa thêm ca đối kháng ngôn ngữ chat (`k`, `bh`, `tncn`), từ khoá ngữ nghĩa không có trong văn bản (`gdpr`) và kẹt phím Telex (`baor hieemr`) trong nhóm `adversarial_colloquial`, độ phủ toàn tập là **`31 / 36` (`86,1%`)** — xác nhận giới hạn vốn có của tìm kiếm từ khoá thuần BM25 (chưa có từ điển đồng nghĩa viết tắt tiếng Việt hay nhúng vector ngữ nghĩa).
