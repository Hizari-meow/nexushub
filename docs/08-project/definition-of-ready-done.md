# Definition of Ready (DoR) & Definition of Done (DoD) — NexusHub

**Người lập:** `[VAI: Tech Lead / Scrum Master]`  
**Bối cảnh áp dụng:** Quy trình cho **1 lập trình viên + AI** mô phỏng đội ngũ IT chuyên nghiệp.  
**Liên kết:** [roadmap.md](../00-vision/roadmap.md), [risk-register.md](./risk-register.md)

---

## 1. Definition of Ready (DoR) — Tiêu chuẩn trước khi bắt đầu code một Story

Một User Story chỉ được đưa vào Sprint để code khi đạt đủ:
1. **Rõ ràng yêu cầu:** Có liên kết tới `FR-*` / `NFR-*` trong [SRS.md](../01-requirements/SRS.md) và có ít nhất 2 Acceptance Criteria viết theo mẫu `Given / When / Then`.
2. **Rõ ràng thiết kế & giao diện:**
   - API / WebSocket contract đã được định nghĩa (hoặc cập nhật trước vào `docs/04-api/` ở GĐ2+).
   - Luồng UX và 4 trạng thái UI (`Loading`, `Empty`, `Error`, `Offline`) đã rõ theo [design-system.md](../02-design/design-system.md).
3. **Phụ thuộc & Rủi ro:** Các Spike liên quan (nếu có trong [spikes.md](./spikes.md)) đã chạy xong; không bị chặn bởi story khác chưa xong.
4. **Quy mô vừa sức:** Ước lượng ≤ 8 SP (nếu lớn hơn phải tách nhỏ trước khi code).

---

## 2. Definition of Done (DoD) — Tiêu chuẩn hoàn tất một Story

1. **Mã nguồn & Kiến trúc:**
   - TypeScript `strict: true`, **0 sử dụng `any`**, `tsc --noEmit` và ESLint/Prettier xanh.
   - Tuân thủ ranh giới Modular Monolith (không import chéo tầng nội bộ giữa các module); dùng relative path trong docs; không cài gói trả phí/cấm (`@tiptap-pro/*`).
   - Có comment tiếng Việt giải thích *tại sao* cho các đoạn logic khó (concurrency `seq`, Yjs compaction, RLS `SET LOCAL`, ACL post-check).
2. **Làm chủ code AI sinh ra (`RSK-012`):**
   - Người phát triển đã tự đọc lại diff, hiểu rõ từng luồng dữ liệu, xử lý lỗi và các trường hợp biên (không merge mù).
3. **Kiểm thử tự động (Đã chạy thật và thấy kết quả xanh):**
   - Viết đủ Unit test (logic domain) + Integration test (với PostgreSQL/Redis thật qua Testcontainers cho các luồng dữ liệu/RLS/ACL).
   - Không làm giảm độ phủ test; mọi test liên quan đến quyền (`RBAC`, `Guest`, `Cross-tenant`) đều phải có test âm tính (negative test chứng minh bị chặn).
   - **CI RLS Schema Assertion (`F-02`):** Test tự động trên Testcontainers PostgreSQL kiểm tra mọi bảng trong `public` có cột `workspace_id` đều phải bật `relrowsecurity = true AND relforcerowsecurity = true`.
4. **Bảo mật & Quan sát:**
   - Input validate bằng Zod ở biên API và WS; kiểm tra quyền ở server (không chỉ ẩn trên UI).
   - Có structured logging (Pino, không log token/password/PII) và metrics/trace cơ bản cho thao tác trọng yếu.
5. **Tài liệu & Truy vết:**
   - Cập nhật OpenAPI / WS events (nếu có thay đổi hợp đồng), cập nhật [traceability-matrix.md](../01-requirements/traceability-matrix.md) và [CHANGELOG.md](./CHANGELOG.md).
   - Điền **PR Review Checklist** (tự đóng vai Reviewer kỹ thuật + Security + QA kiểm tra trước khi merge vào `main`).

---

## 3. Mẫu Pull Request (PR Template)

```markdown
## Mô tả thay đổi
- Story ID: ...
- SRS liên kết: FR-..., NFR-...

## Cách kiểm chứng đã chạy (Ghi đúng thực tế: ĐÃ CHẠY / CHƯA CHẠY)
- [ ] Typecheck & Lint: ...
- [ ] Unit tests: ...
- [ ] Integration tests (Testcontainers): ...
- [ ] E2E / Manual verification: ...

## Kiểm tra An toàn & Kiến trúc (Checklist Reviewer)
- [ ] Mọi bảng mới/query mới có `workspace_id` + RLS?
- [ ] Quyền truy cập được kiểm tra ở Server (API & WS)?
- [ ] Không dùng `any`, không cài package vi phạm license (`@tiptap-pro/*`)?
- [ ] Không log bí mật / token / PII?
- [ ] Đã cập nhật CHANGELOG & Traceability Matrix?
```
