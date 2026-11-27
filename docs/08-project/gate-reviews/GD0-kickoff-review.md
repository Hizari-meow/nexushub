# Biên bản Review Cổng Giai đoạn 0 (GĐ0: Khởi động) — NexusHub

**Ngày:** 2026-11-27  
**Điều phối:** `[VAI: Tech Lead / Scrum Master]`  
**Các vai tham gia:** `[VAI: Product Owner]`, `[VAI: Business Analyst]`, `[VAI: Solution Architect]`, `[VAI: Tech Lead / Scrum Master]`

---

## 1. Review chéo theo quy trình (Vai sau review Vai trước)

### 1.1 `[VAI: Business Analyst]` review sản phẩm của `[VAI: Product Owner]`
Đối tượng review: [PRD.md](../../00-vision/PRD.md), [personas.md](../../00-vision/personas.md), [roadmap.md](../../00-vision/roadmap.md).

| Tiêu chí checklist | Kết quả | Nhận xét / Ghi chú thực tế |
|---|---|---|
| Tầm nhìn & 4 giá trị cốt lõi khớp với bài toán doanh nghiệp | Đạt (có ghi chú) | Rõ ràng, bám sát liên kết Chat ↔ Wiki ↔ Task. |
| **Mâu thuẫn quy mô Workspace (5.000) vs Kênh (≥ 50.000)** | **Đã chốt Phương án `b` (cùng ~5.000 thành viên)** | Người dùng đã chọn Phương án `b`. [PRD.md](../../00-vision/PRD.md) v0.2.0 và [proposed-architecture.md](../../03-architecture/proposed-architecture.md) đã đồng bộ về quy mô Workspace & Kênh tối đa ~5.000 thành viên, giữ nguyên cô lập đơn-tenant `workspace_id`. |
| Phạm vi MVP phù hợp nguồn lực 1 người + AI | Đã sửa ở `roadmap.md` v0.2.0 | Đã cắt thành **MVP Lõi (5 phần)** và **Giai đoạn Mở rộng**; chờ đồng bộ lại vào `PRD.md` sau khi chốt Bước 0.1. |
| Chỉ số tuyệt đối ("0% mất tin") có phạm vi kiểm chứng | Cần sửa trong `PRD.md` & `SRS.md` | Đã ghi nhận vào `RSK-014`; sẽ chuẩn hoá điều kiện biên ở `PRD.md` (sau Bước 0.1) và `SRS.md` (GĐ1). |

---

### 1.2 `[VAI: Solution Architect]` review sản phẩm của `[VAI: Business Analyst]`
Đối tượng review: [risk-register.md](../risk-register.md) (v0.2.0).

| Tiêu chí checklist | Kết quả | Nhận xét / Ghi chú |
|---|---|---|
| Rủi ro phân tán, realtime, CRDT, tìm kiếm ACL, multi-tenant | Đã nhận diện (`RSK-001`..`010`) | Các luồng khó đều có rủi ro và hướng giảm thiểu tương ứng. |
| Rủi ro 1 người + AI, giấy phép thư viện, phạm vi chỉ số | Đã bổ sung (`RSK-011`..`014`) | Đã kiểm chứng thực tế giấy phép TipTap (MIT core vs `@tiptap-pro/*` trả phí) và nêu phương án thay thế MIT cho comments/snapshot. |
| Điểm cần xử lý tiếp ở GĐ1 | Mở | Chốt cách Gateway giao tiếp DB/API (`ADR-0001`/`0006`), mô hình ACL đồng nhất (`ADR-0010`), cơ chế cấp `seq` & unread (`ADR-0011`). |

---

### 1.3 `[VAI: Tech Lead / Scrum Master]` review sản phẩm của `[VAI: Solution Architect]`
Đối tượng review: [proposed-architecture.md](../../03-architecture/proposed-architecture.md), [adr/README.md](../../03-architecture/adr/README.md).

| Tiêu chí checklist | Kết quả | Nhận xét / Ghi chú |
|---|---|---|
| Tuân thủ Tech Stack cố định | Đạt | Đúng stack yêu cầu; cần thay các lựa chọn mở (Broker, Search Engine, TipTap Comment MIT) bằng quyết định cụ thể trong ADR ở GĐ1. |
| Thiết kế kênh ~5.000 thành viên (Phương án `b`) | Đã chốt Phương án `b` | `PRD.md` v0.2.0+, `proposed-architecture.md` và danh sách ADR đã đồng bộ về quy mô tối đa ~5.000 thành viên và loại bỏ mâu thuẫn 50.000. |
| Tính khả thi cho 1 dev + AI | Cần kế hoạch spike | Bắt buộc có kế hoạch spike kiểm chứng các phần rủi ro cao (`spikes.md`) ở GĐ1 trước khi vào GĐ2. |

---

## 2. Kiểm tra Tiêu chí qua cổng GĐ0 (Exit Gate Check)

| Hạng mục bàn giao GĐ0 | Đường dẫn | Trạng thái |
|---|---|---|
| PRD & Phạm vi MVP | [PRD.md](../../00-vision/PRD.md) | **Hoàn tất (v0.2.0)** — Đã chốt Phương án `b` & cắt phạm vi MVP Lõi |
| Personas | [personas.md](../../00-vision/personas.md) | Hoàn tất |
| Roadmap & Stage Gates | [roadmap.md](../../00-vision/roadmap.md) | Hoàn tất (MVP Lõi vs Mở rộng + ước lượng giả định 1 dev + AI) |
| Risk Register | [risk-register.md](../risk-register.md) | Hoàn tất (`RSK-001`..`RSK-014`) |
| Đề xuất kiến trúc sơ bộ | [proposed-architecture.md](../../03-architecture/proposed-architecture.md) | Hoàn tất (đồng bộ Phương án `b`) |
| Danh sách ADR cần ra | [adr/README.md](../../03-architecture/adr/README.md) | Hoàn tất (bao gồm `ADR-0010`, `ADR-0011`) |
| Changelog | [CHANGELOG.md](../CHANGELOG.md) | Đã cập nhật |

**Trạng thái kiểm thử / chạy mã:**  
- **CHƯA CHẠY:** GĐ0 là giai đoạn tài liệu khởi động; chưa có mã nguồn, Docker Compose hay test tự động để thực thi.

**Quyết định cổng GĐ0:** **ĐÃ MỞ CỔNG SANG GĐ1** sau khi người dùng xác nhận chọn **Phương án `b`** tại Bước 0.1.
