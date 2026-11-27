# Hồ sơ Người dùng (Personas) — NexusHub

**Phiên bản:** 0.1.0 (GĐ0 Khởi động)  
**Người phụ trách:** `[VAI: Product Owner]`  
**Liên kết:** [PRD.md](./PRD.md)

---

## Tổng quan nhóm người dùng

Các persona dưới đây đại diện cho doanh nghiệp **50–5.000 nhân sự** sử dụng NexusHub làm trung tâm giao tiếp, tri thức và thực thi công việc hằng ngày.

| ID | Tên & Vai trò | Quy mô/Nhóm | Mục tiêu chính | Module trọng tâm |
|---|---|---|---|---|
| **P1** | **Minh Anh** — IT & Security Admin | Công ty 1.500 người | Kiểm soát truy cập chặt, audit đầy đủ, dễ quản trị số lượng lớn | Module 1, 9 |
| **P2** | **Hoàng Nam** — Engineering Manager / PM | Team 40 người (nhiều squad) | Theo dõi tiến độ từ thảo luận → đặc tả → task mà không mất dấu | Module 2, 3, 6, 7 |
| **P3** | **Lan Phương** — Senior Software Engineer | Nhóm Sản phẩm | Trao đổi nhanh, cùng viết RFC/Design Doc không xung đột, tìm lại quyết định cũ | Module 2, 3, 4, 5 |
| **P4** | **Quốc Bảo** — Knowledge & Ops Lead | Phòng Vận hành / HR | Đảm bảo quy trình nội bộ luôn mới, có người chịu trách nhiệm, không đọc nhầm bản cũ | Module 4, 5, 8 |
| **P5** | **Thu Hà** — External Vendor / Guest | Đối tác bên ngoài | Chỉ trao đổi và xem đúng kênh/tài liệu được cấp phép, không thấy dữ liệu nội bộ khác | Module 1, 2, 3, 6 |

---

## Chi tiết từng Persona

### P1. Minh Anh — IT & Security Admin
- **Bối cảnh:** Quản trị hệ thống cho 1.500 nhân sự (nhiều phòng ban, thường xuyên có nhân viên mới/nghỉ việc và đối tác).
- **Nỗi đau (Pain points):**
  - Khó thu hồi quyền đồng bộ trên nhiều công cụ chat, docs, task khi nhân sự nghỉ việc.
  - Khi kiểm toán bảo mật (SOC2/ISO), không xuất được lịch sử truy cập/chia sẻ tài liệu hoặc tin nhắn theo chính sách lưu giữ.
  - Nhân viên phàn nàn trang wiki của người đã nghỉ việc vẫn trôi nổi không ai cập nhật.
- **Kỳ vọng với NexusHub:**
  - Quản trị tập trung: mời/vô hiệu hoá hàng loạt, RBAC rõ ràng, thiết kế sẵn sàng cho OIDC SSO.
  - Audit log bất biến cho mọi thay đổi quyền, cấu hình bảo mật, chia sẻ tài liệu.
  - Quy trình chuyển quyền sở hữu trang wiki khi owner rời tổ chức.

### P2. Hoàng Nam — Engineering Manager / Product Manager
- **Bối cảnh:** Điều phối 4 nhóm kỹ sư, hàng ngày họp, review đặc tả và theo dõi sprint.
- **Nỗi đau (Pain points):**
  - Thảo luận chốt phương án trên chat xong vài ngày sau không ai nhớ, phải hỏi lại.
  - Task trên bảng Kanban thiếu ngữ cảnh dẫn tới việc tạo task từ đầu mất thời gian.
  - Kênh thông báo toàn bộ phận bị trôi tin hoặc gửi `@channel` bừa bãi gây nhiễu.
- **Kỳ vọng với NexusHub:**
  - Biến một tin nhắn hoặc đoạn bình luận tài liệu thành Task chỉ với một thao tác, tự giữ liên kết ngược.
  - Bảng Kanban đơn giản, lọc theo người nhận/hạn/nhãn, thông báo thay đổi đúng người cần biết.
  - Kênh lớn kiểm soát được quyền `@channel`, tránh spam thông báo.

### P3. Lan Phương — Senior Software Engineer
- **Bối cảnh:** Làm việc hybrid, hay di chuyển (mạng Wi-Fi chập chờn), thường xuyên viết tài liệu kỹ thuật cùng 3–5 đồng nghiệp và tham gia kênh kỹ thuật toàn công ty.
- **Nỗi đau (Pain points):**
  - Đang gửi tin nhắn gấp lúc rớt mạng thì mất tin hoặc bấm gửi lại bị trùng 2 lần.
  - Cùng đồng nghiệp sửa một tài liệu kiến trúc bị ghi đè lẫn nhau hoặc mất thay đổi khi rớt mạng.
  - Tìm kiếm tài liệu cũ bằng tiếng Việt không dấu hoặc gõ sai chính tả nhẹ không ra kết quả.
- **Kỳ vọng với NexusHub:**
  - Gửi tin nhắn có hàng đợi local/idempotent, rớt mạng kết nối lại tự bù đúng thứ tự.
  - Soạn thảo đồng thời mượt mà, thấy con trỏ đồng nghiệp, offline vẫn gõ được và tự hợp nhất.
  - Tìm kiếm nhanh toàn hệ thống (tin nhắn, tài liệu, wiki, task), hỗ trợ không dấu và chỉ trả kết quả mình được phép xem.

### P4. Quốc Bảo — Knowledge & Ops Lead
- **Bối cảnh:** Chịu trách nhiệm chuẩn hoá quy trình onboarding, chính sách nghỉ phép, sổ tay vận hành cho toàn công ty.
- **Nỗi đau (Pain points):**
  - Nhân viên làm theo quy trình từ năm trước vì trang wiki cũ vẫn đứng top tìm kiếm.
  - Không có cơ chế nhắc chủ trang kiểm tra định kỳ xem nội dung còn đúng không.
- **Kỳ vọng với NexusHub:**
  - Mọi trang wiki xuất bản bắt buộc có **Owner** và **Ngày hết hạn xác minh**.
  - Trang quá hạn tự động gắn cờ cảnh báo trên giao diện và kết quả tìm kiếm; hệ thống tự nhắc Owner.
  - Trang lỗi thời hẳn có thể đưa vào **Archive** (ẩn khỏi tìm kiếm mặc định nhưng vẫn giữ lịch sử).

### P5. Thu Hà — External Guest (Đối tác / Cộng tác viên giới hạn)
- **Bối cảnh:** Nhà thầu thiết kế/kiểm thử tham gia dự án trong 3 tháng.
- **Nỗi đau (Pain points):**
  - Phải tạo nhiều tài khoản rời rạc hoặc được cấp quyền quá rộng gây rủi ro cho khách hàng.
- **Kỳ vọng với NexusHub:**
  - Đăng nhập vào đúng workspace với vai trò **Guest**, chỉ nhìn thấy các kênh, trang và task được gán tường minh.
  - Khi gõ tìm kiếm, hoàn toàn không thấy gợi ý, số lượng hay snippet của kênh/tài liệu nội bộ khác.
