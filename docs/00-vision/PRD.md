# Product Requirements Document (PRD) — NexusHub

**Phiên bản:** 0.3.0 (Đồng bộ sau Review độc lập GĐ1)  
**Người phụ trách:** `[VAI: Product Owner]`  
**Trạng thái:** Updated after Independent Review  
**Cập nhật lần cuối:** 2026-11-27

---

## 1. Tóm tắt điều hành (Executive Summary)

**NexusHub** là nền tảng cộng tác nội bộ hợp nhất dành cho doanh nghiệp quy mô **50–5.000 nhân sự**, kết hợp bốn trụ cột trong một không gian làm việc thống nhất:
1. **Chat thời gian thực** (Real-time Messaging)
2. **Soạn thảo cộng tác** (Collaborative Editing)
3. **Wiki & Quản lý tri thức đáng tin cậy** (Knowledge Management)
4. **Quản lý công việc** (Task & Issue Tracking — thuộc Giai đoạn Mở rộng Đợt 2)

Thay vì phân mảnh ngữ cảnh giữa công cụ chat rời rạc, trình soạn thảo độc lập, wiki lỗi thời và bảng công việc tách biệt, NexusHub liên kết thực thể (`Chat ↔ Tài liệu/Wiki` trong MVP Lõi; mở rộng sang `Task` ở Đợt 2) với phân quyền thống nhất và cô lập tuyệt đối theo từng tenant (`workspace_id`).

---

## 2. Vấn đề cần giải quyết (Problem Statement)

Các công ty quy mô **50–5.000 nhân sự** thường gặp 4 nút thắt lớn:
- **Mất mát và phân mảnh ngữ cảnh:** Quyết định quan trọng trôi mất trong chat; tài liệu đặc tả không gắn với cuộc thảo luận gốc.
- **Khủng hoảng niềm tin tri thức ("Wiki nghĩa địa"):** Tài liệu lỗi thời không ai chịu trách nhiệm, nhân sự mới không biết trang nào còn hiệu lực hay đã lỗi thời.
- **Rủi ro tin cậy khi cộng tác đồng thời & chuyển mạng:** Kênh chung toàn công ty (tới ~5.000 thành viên) dễ trôi/lặp tin khi rớt mạng hoặc nghẽn kết nối; nhiều người sửa cùng một tài liệu dễ xung đột nếu thiếu CRDT.
- **Rò rỉ quyền truy cập khi tìm kiếm:** Công cụ tìm kiếm rời rạc không đồng bộ phân quyền kịp thời, dễ lộ tên kênh, tổng số kết quả hoặc đoạn trích (snippet) tài liệu mật cho người không có quyền (đặc biệt là Guest).

---

## 3. Tầm nhìn & Giá trị cốt lõi (Core Values)

| # | Giá trị cốt lõi | Ý nghĩa sản phẩm | Mục tiêu kiểm chứng (chi tiết trong SRS) |
|---|---|---|---|
| 1 | **Giao tiếp tức thời tin cậy** | Tin nhắn đi nhanh, chịu lỗi mất mạng/restart 1 gateway, đồng bộ con trỏ chính xác | Độ trễ p95 < 300 ms cùng khu vực; **0 tin mất và 0 tin trùng** trong bài test 1.000 tin (khi client đã xếp hàng cục bộ & PostgreSQL còn sống) |
| 2 | **Cùng chỉnh sửa không xung đột** | Nhiều người đồng thời sửa tài liệu (kể cả offline rồi online) và hội tụ nhất quán | 5 client sửa đồng thời + offline → hội tụ 100% cùng trạng thái trong test tự động |
| 3 | **Tri thức luôn đáng tin** | Mọi trang wiki đều có chủ sở hữu (owner), chu kỳ xác minh, cảnh báo trang cũ và lưu trữ sạch | 100% trang xuất bản có owner; tự động gắn cờ & nhắc owner khi quá hạn xác minh |
| 4 | **Tri thức & giao tiếp liên kết theo quyền** | Liên kết hai chiều Chat ↔ Wiki/Tài liệu, tìm kiếm toàn cục lọc chặt theo quyền đọc | 0 ca rò rỉ dữ liệu chéo tenant hoặc vượt quyền qua search (kết quả, snippet, count, suggest) trong bộ test ACL |

---

## 4. Quy mô Thiết kế (Đã chốt Phương án `b` ở Bước 0.1)

- **Khách hàng mục tiêu:** Doanh nghiệp từ **50–5.000 nhân sự**.
- **Quy mô Workspace & Kênh (đồng bộ 1-1 theo Phương án `b`):**
  - Tối đa **5.000 thành viên thường trực / Workspace** (bao gồm cả Guest).
  - Tối đa **~5.000 thành viên / Kênh** (ví dụ kênh `#general` toàn công ty).
  - Mọi thành viên kênh bắt buộc thuộc cùng `workspace_id` với kênh đó (không có cơ chế kênh liên-workspace).
  - *Ghi chú kiến trúc:* Dù mục tiêu quy mô là ~5.000 thành viên, hệ thống vẫn dùng **topic-level fan-out**, **lazy unread counter** và **bảng tin nhắn phân vùng theo thời gian** để giữ thiết kế sạch và dễ mở rộng.
- **Mục tiêu sẵn sàng (SLO thiết kế Production):** **99.9%** *(là mục tiêu thiết kế cho hạ tầng production dự phòng ≥ 2 node, không thể đo lường trong phạm vi test ngắn cục bộ; xem thêm `capacity-assumptions.md` và Game Day ở GĐ6)*.

---

## 5. Phạm vi Sản phẩm: MVP Lõi (Đợt 1) vs Giai đoạn Mở rộng (Đợt 2)

Chi tiết phân chia giai đoạn xem thêm trong [roadmap.md](./roadmap.md).

### 5.1 Trong phạm vi MVP Lõi (Đợt 1 — GĐ0 → GĐ6)
1. **Identity & Workspace:** Đăng ký/đăng nhập (Email/Password), Workspace, mời thành viên bằng link mời có hạn (tuỳ chọn gửi Mailpit ở dev), RBAC chi tiết, Guest có giới hạn; thiết kế sẵn OIDC Adapter interface (OIDC mock thực thi ở cuối MVP Lõi hoặc sau khi Chat/Wiki/Search xanh).
2. **Chat thời gian thực:** Kênh công khai (phân tách *đã tham gia* vs *duyệt kênh công khai*), kênh riêng tư, DM, Thread, Mention (`@user`, `@channel` có giới hạn quyền ở kênh vượt `LARGE_CHANNEL_THRESHOLD`), Reaction, Sửa/Xoá, Đính kèm tệp cơ bản (Pre-signed POST + xác thực magic bytes ở endpoint `complete` qua MinIO), Typing indicator, Presence (TTL + debounce; pull ở kênh vượt `LARGE_CHANNEL_THRESHOLD`), Unread/Read cursor, Cuộn lịch sử vô hạn, Idempotent send (`client_message_id`) + bù tin theo `seq` + Outbox Relay.
3. **Soạn thảo cộng tác:** TipTap (gói MIT core + collaboration) + Yjs (CRDT) qua WebSocket, Awareness con trỏ, Bình luận theo đoạn (tự xây bằng ProseMirror Mark + PostgreSQL để 100% MIT, không dùng `@tiptap-pro/*`), Lưu snapshot + cập nhật tăng dần + compaction an toàn (advisory lock), Phiên bản có tên (xem bản snapshot cũ & khôi phục), Offline & đồng bộ lại, Kiểm soát quyền ở server.
4. **Wiki & Tri thức:** Space + cây trang phân cấp, **live-editing** trên trang `PUBLISHED` (`DRAFT` chỉ là chưa công khai), **Owner bắt buộc**, **Xác minh trang (có hạn)**, **Tự đánh dấu trang cũ** theo ngưỡng cấu hình Space + job nhắc owner (in-app), Lưu trữ (Archive) loại khỏi tìm kiếm mặc định, Bình luận theo luồng, Liên kết hai chiều (backlinks lọc theo quyền đọc), Quy trình chuyển owner khi rời tổ chức.
5. **Tìm kiếm cơ bản:** Tìm toàn cục (tin nhắn, tài liệu, wiki, thành viên trừ Guest bị ẩn), tìm không dấu (tiếng Việt/Unicode) + chịu lỗi gõ, highlight từ khoá, **bắt buộc lọc theo quyền đọc ở server** và không trả tổng thô khi chưa post-check.
6. **Nền tảng tối thiểu đi kèm Lõi:** Audit log bất biến tối thiểu cho thao tác quản trị/chia sẻ quyền nhạy cảm; upload tệp cơ bản an toàn + sanitize chống XSS Markdown/TipTap.

### 5.2 Chuyển sang Giai đoạn Mở rộng (Đợt 2 — GĐ7, chỉ làm khi MVP Lõi có test xanh)
- **Wiki nâng cao:** Mẫu trang (**Templates**), **Diff trực quan 2 phiên bản** (trình so sánh từng đoạn thay đổi giữa hai snapshot).
- **Tasks (Module 6):** Dự án, Bảng Kanban, Task/Issue, liên kết hai chiều Task ↔ Wiki ↔ Chat.
- **Notifications nâng cao (Module 7):** Email digest, Web Push, Incoming/Outgoing Webhook, Bot API token có scope + rate limit.
- **Files nâng cao (Module 8):** Xem trước đa định dạng, quét virus qua adapter ngoài, hạn mức dung lượng chi tiết theo workspace.
- **Governance đầy đủ (Module 9):** Chính sách retention + job xoá định kỳ, Data Export, Usage Dashboard, Bulk member management, Security settings nâng cao.

### 5.3 Ngoài phạm vi v1.0 (Post-v1.0)
- Gọi thoại/video WebRTC tích hợp.
- Ứng dụng di động native (iOS/Android).
- Trợ lý AI tạo sinh / RAG.
- Multi-region active-active.

---

## 6. Giả định ban đầu & Ràng buộc (Assumptions & Constraints)

- **A-01 (Tech Stack cố định):** TypeScript strict; Next.js App Router + Tailwind + shadcn/ui + TipTap (MIT) + Yjs; NestJS Modular Monolith + Realtime Gateway tiến trình riêng; PostgreSQL + Redis + MinIO + Meilisearch.
- **A-02 (Độc lập môi trường local):** `docker compose up` chạy hoàn toàn local (MinIO cho S3, profile phụ cho Observability/Mailpit/k6).
- **A-03 (Đính kèm tệp tối giản trong MVP Lõi):** Giữ luồng upload cơ bản bằng Pre-signed POST Policy tới MinIO + endpoint xác nhận đọc magic bytes & kích thước thật trước khi set `READY`; cấm SVG/HTML inline; tải xuống ép `Content-Disposition: attachment`.
- **A-04 (Chính sách trung thực):** Mọi chỉ số hiệu năng trước khi chạy k6 trên phần cứng thực tế chỉ là *mục tiêu thiết kế / giả định công suất* và phải ghi rõ điều kiện biên kiểm chứng.
