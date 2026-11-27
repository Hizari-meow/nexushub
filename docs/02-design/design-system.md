# Design System & Quy chuẩn Trải nghiệm — NexusHub

**Người lập:** `[VAI: UX/UI Designer]`  
**Stack UI:** Next.js App Router + Tailwind CSS + shadcn/ui (Radix UI primitives)  
**Liên kết:** [user-flows-and-wireframes.md](./ux/user-flows-and-wireframes.md), [SRS.md](../01-requirements/SRS.md)

---

## 1. Design Tokens (Tailwind CSS Variables)

| Nhóm Token | Tên biến CSS | Giá trị Light Mode | Giá trị Dark Mode | Mục đích sử dụng |
|---|---|---|---|---|
| **Surface** | `--bg-canvas` | `#FFFFFF` | `#0B0F17` | Nền vùng nội dung chính |
| | `--bg-subtle` | `#F8FAFC` | `#111827` | Sidebar, Rail, Card phụ |
| | `--bg-elevated` | `#FFFFFF` | `#1E293B` | Modal, Popover, Command Palette |
| **Text** | `--text-primary` | `#0F172A` | `#F8FAFC` | Tiêu đề, nội dung chính (tương phản ≥ 12:1) |
| | `--text-secondary` | `#475569` | `#94A3B8` | Timestamp, metadata, nhãn phụ (≥ 4.5:1) |
| **Brand / Accent** | `--accent-primary` | `#2563EB` | `#3B82F6` | Nút hành động chính, focus ring |
| **Semantic Status** | `--status-success` | `#15803D` | `#22C55E` | Đã xác minh Wiki, Online, ACK |
| | `--status-warning` | `#B45309` | `#F59E0B` | Trang Wiki quá hạn (`Stale`), Offline cache |
| | `--status-danger` | `#B91C1C` | `#EF4444` | Gửi lỗi, thu hồi quyền, lỗi server |
| | `--status-muted` | `#64748B` | `#64748B` | Trang `ARCHIVED`, người dùng Offline |
| **Typography** | `--font-sans` | `Inter, system-ui, sans-serif` | — | Hỗ trợ đầy đủ dấu tiếng Việt |
| | `--font-mono` | `JetBrains Mono, monospace` | — | Code block, ID kỹ thuật, phím tắt |
| **Spacing & Radius** | `--radius-md` / `--radius-lg` | `6px` / `10px` | — | Input, Button, Card, Modal |

---

## 2. Thư viện Component Lõi (shadcn/ui + Custom Domain Components)

| Component | Nguồn | Trách nhiệm |
|---|---|---|
| `AppShell`, `WorkspaceSwitcher` | Custom + shadcn `DropdownMenu` | Khung 3 cột (Rail + Sidebar + Main + Right Drawer), chuyển workspace rõ ngữ cảnh |
| `CommandSearchDialog` | shadcn `Command` (`cmdk`) | Tìm kiếm toàn cục `Ctrl/Cmd + K`, bộ lọc loại & trạng thái Archive |
| `MessageList`, `MessageComposer` | Custom + Virtualized list (`@tanstack/react-virtual`) | Cuộn vô hạn tin nhắn tới hàng nghìn/triệu dòng không lag DOM, optimistic queue |
| `CollaborativeEditor` | TipTap MIT (`@tiptap/react`, `extension-collaboration`, `collaboration-cursor`, custom `CommentMark`) | Soạn thảo Yjs + con trỏ + inline comment |
| `WikiVerificationBanner` | Custom + shadcn `Alert` / `Badge` | Hiển thị trạng thái `Verified`, `Stale`, `Archived` + nút hành động cho Owner |
| `PermissionGuard` | Custom wrapper | Ẩn/vô hiệu hoá action không có quyền (chỉ là lớp hỗ trợ UX; quyền thật bắt buộc check ở server) |

---

## 3. Quy chuẩn 4 Trạng thái Bắt buộc cho Mọi Màn hình

Mỗi màn hình/component dữ liệu (Danh sách kênh, Lịch sử chat, Cây Wiki, Tài liệu, Kết quả tìm kiếm) **bắt buộc** thiết kế đủ 4 trạng thái:

| Trạng thái | Quy chuẩn hiển thị | Ví dụ cụ thể |
|---|---|---|
| **1. Loading** | Dùng Skeleton đúng kích thước bố cục thật (tránh nhảy layout CLS); chỉ hiện spinner cho thao tác nút đang submit. | Chat list: 6 dòng skeleton avatar + 2 dòng text; Wiki tree: 5 thanh indent skeleton. |
| **2. Empty** | Minh hoạ tối giản + giải thích ngắn + 1 CTA chính phù hợp quyền người dùng. | Kênh mới tạo: *"Chưa có tin nhắn nào trong #project-x. Hãy gửi lời chào đầu tiên!"*; Search không khớp: *"Không tìm thấy kết quả phù hợp"* (không lộ lý do quyền). |
| **3. Error** | Thông báo rõ nguyên nhân thân thiện + nút hành động khôi phục (`Thử lại` / `Tải lại`), tuyệt đối không lộ stack trace. | Mất quyền truy cập trang: *"Bạn không có quyền xem tài liệu này hoặc tài liệu không tồn tại."* (`403/404` nhất quán). |
| **4. Offline / Reconnecting** | Banner không che mất nội dung đang đọc; hiển thị trạng thái đồng bộ rõ ràng (`Đang ngoại tuyến`, `Đang kết nối lại sau Xs...`, `Đã đồng bộ`). | Chat: lưu hàng đợi local + cho phép bấm `Gửi lại`; Collab Doc: badge `Lưu cục bộ (IndexedDB)` và khoá nút xuất bản/đổi quyền khi offline. |

---

## 4. Accessibility (WCAG 2.1 AA)

1. **Điều hướng bàn phím đầy đủ:**
   - `Ctrl/Cmd + K`: Mở Search Command Palette.
   - `Esc`: Đóng Modal / Right Drawer / thoát focus composer.
   - `Tab` / `Shift+Tab` + `ArrowUp/Down`: Di chuyển trong cây Wiki (`role="tree"`), danh sách kênh (`role="listbox"`), menu.
   - Mọi nút icon-only (Gửi, Reaction, Mở Thread, Archive) bắt buộc có `aria-label` rõ ràng bằng tiếng Việt.
2. **Screen Reader & Vùng động (`aria-live`):**
   - Khung tin nhắn mới đến dùng `aria-live="polite"` (chỉ đọc tin ở kênh đang mở, không spam khi chuyển kênh).
   - Banner lỗi mạng / thu hồi quyền dùng `role="alert"` (`aria-live="assertive"`).
3. **Focus Management & Độ tương phản:**
   - Focus ring hiển thị rõ (`ring-2 ring-offset-2`), không dùng `outline: none` mà không thay thế.
   - Tỷ lệ tương phản văn bản tối thiểu `4.5:1` cho text thường và `3:1` cho UI icons/borders; màu con trỏ Yjs của người dùng đi kèm **nhãn tên chữ trắng/đen có nền tương phản cao**, không chỉ dựa vào màu sắc.
