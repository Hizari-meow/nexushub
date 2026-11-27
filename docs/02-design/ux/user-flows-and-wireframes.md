# Luồng Người dùng & Wireframe — NexusHub (MVP Lõi)

**Phiên bản:** 1.1.0 (Cập nhật sau Review độc lập GĐ1: Joined vs Browse Channels & Workspace Picker)  
**Người lập:** `[VAI: UX/UI Designer]`  
**Liên kết:** [SRS.md](../../01-requirements/SRS.md), [design-system.md](../design-system.md)

---

## 1. Kiến trúc Thông tin & Bố cục Khung chính (App Shell)

```text
+----------------------------------------------------------------------------------+
| [Workspace v]  [ Search Ctrl+K ...                                ] [Offline] [U] |
+------------+-------------------------------+-------------------------------------+
| RAIL (56px)| SIDEBAR (260px)               | MAIN STAGE (flex-1)                 |
|            |                               |                                     |
| [Chat]     | Joined Channels               | # engineering-core   [1,240 members]|
| [Wiki]     |  # general             (3)    |-------------------------------------|
| [Docs]     |  # engineering-core           | [Banner: Mất kết nối - Đang thử lại]|
| [Search]   |  🔒 leadership                |                                     |
|            |  [+ Duyệt kênh công khai]     |  [Lan Phương] 09:41                 |
|            |                               |  Đã cập nhật [[ADR-0006]]!          |
|            | Direct Messages               |   └─ 4 replies · Xem thread ->      |
|            |  ● Hoàng Nam                  |                                     |
|            |  ○ Thu Hà (Guest)             |-------------------------------------|
|            |                               | [+] Nhập tin nhắn... [@] [Emoji] [>]|
|            | Wiki Spaces                   |   [2 tin đang chờ gửi khi có mạng]  |
| [Admin*]   |  ▸ Engineering Handbook       |                                     |
+------------+-------------------------------+-------------------------------------+
                                             | RIGHT DRAWER (360px - tuỳ ngữ cảnh) |
                                             | Thread / Doc Comments / Backlinks   |
                                             +-------------------------------------+
```
- `*[Admin]` chỉ hiển thị trên UI khi role là `OWNER`/`ADMIN` (Guest & Member không thấy; API chặn hoàn toàn).
- **Joined Channels vs Duyệt kênh công khai (`F-04`):** Sidebar chỉ liệt kê các kênh người dùng đã tham gia (`channel_members` + `read_cursors`, mặc định auto-join `#general`). Nút `[+ Duyệt kênh công khai]` bị ẩn với `GUEST`. Badge `(3)` cập nhật realtime qua Gateway cho tối đa `50` kênh active gần nhất, và đồng bộ định kỳ 30s qua `GET /unread-summary` cho các kênh khác.

---

## 2. Luồng 1: Đăng nhập, Chọn Workspace (Pre-auth → Scoped) & Phiên Guest

```mermaid
flowchart TD
  Start["Truy cập /login"] --> Method{"Chọn phương thức"}
  Method -->|"Email + Password"| Submit["POST /auth/login (cấp Pre-auth Session)"]
  Method -->|"SSO / OIDC (GĐ6)"| OIDC["Redirect IdP (PKCE state+nonce)"] --> Callback["GET /auth/oidc/callback"]
  Submit --> Check{"Hợp lệ?"}
  Callback --> Check
  Check -->|"Sai >= 5 lần"| Lock["Hiện cảnh báo khoá tạm + đếm ngược"]
  Check -->|"Thành công"| WSCheck{"Số Workspace của user?"}
  WSCheck -->|"0"| CreateWS["Màn hình tạo Workspace đầu tiên"]
  WSCheck -->|"1"| AutoSelect["Tự gọi POST /auth/select-workspace -> JWT có workspace_id"]
  WSCheck -->|"2+"| Picker["Màn hình Workspace Picker (/select-workspace)\nChọn workspace -> POST /auth/select-workspace"]
  AutoSelect --> App["Vào /w/:slug (lấy WS Ticket mở WSS)"]
  Picker --> App
  App --> Role{"Vai trò = GUEST?"}
  Role -->|"Có"| GuestUI["Ẩn 'Duyệt kênh công khai', ẩn danh bạ thành viên & [Admin];\nChỉ render kênh/space được gán"]
  Role -->|"Không"| FullUI["Render Joined Channels + nút Duyệt kênh + Space được phép"]
```

---

## 3. Luồng 2: Chat Thời gian thực (WS Ticket, Outbox Relay, Heartbeat `last_seq` & Thread)

```mermaid
sequenceDiagram
  actor U as Người dùng
  participant UI as Chat Composer (Next.js)
  participant LQ as Local Outbox (IndexedDB)
  participant WS as Realtime Gateway (/ws/chat)
  participant API as NestJS API & Outbox Relay

  UI->>API: POST /api/v1/ws-ticket (Bearer JWT)
  API-->>UI: 1-time Ticket (TTL 30s)
  UI->>WS: Upgrade /ws/chat?ticket=... (Check Origin)
  U->>UI: Gõ tin & bấm Enter
  UI->>LQ: Lưu bản nháp với client_message_id (SENDING)
  UI-->>U: Hiển thị mờ nhẹ (Optimistic UI)
  alt Đang Online
    LQ->>WS: Gửi chat.send(client_message_id, content)
    WS->>API: POST /internal/v1/chat/messages
    API-->>WS: Trả ack (seq=105)
    WS-->>LQ: chat.ack(client_message_id, seq=105)
    Note over API,WS: Outbox Relay phát Redis Pub/Sub -> các GW đẩy chat.message (seq=105)
    LQ->>UI: Khử trùng theo seq=105, đánh dấu SENT
  else Mất kết nối WS hoặc lộ gap qua heartbeat.last_seq
    UI-->>U: Hiện chip "Đang chờ mạng (1)" + nút "Thử lại"
    WS-->>UI: Reconnect (WS Ticket mới)
    UI->>API: GET /channels/:id/messages?after_seq=last_received_seq
    API-->>UI: Trả các tin thiếu
    LQ->>WS: Gửi lại chat.send(client_message_id)
    WS-->>LQ: Trả chat.ack (status=DUPLICATE, seq=105 — không phát Pub/Sub lại)
  end
```

### Wireframe: Băng rôn trạng thái tin nhắn & Thread Drawer
- Tin chưa ACK: hiển thị chữ hơi mờ (`opacity-70`) + icon đồng hồ nhỏ.
- Tin gửi lỗi sau số lần thử tối đa: viền đỏ nhạt + nút `[Gửi lại]` / `[Xoá nháp]`.
- Bấm `"4 replies"` → mở **Right Drawer** bên phải giữ nguyên luồng chat chính bên trái (trên mobile `< 768px` chuyển thành full-screen drawer).

---

## 4. Luồng 3: Soạn thảo Cộng tác (TipTap + Yjs + Custom Comment Mark + Offline)

```text
+-----------------------------------------------------------------------------+
| Engineering Handbook / [[RFC-012 Kiến trúc Gateway]]   [Đã xác minh ✓]      |
| [Đang sửa: ● Lan Phương, ● Hoàng Nam]   [Offline Cache: Đã lưu]  [Lịch sử]  |
+---------------------------------------------------+-------------------------+
| [B] [I] [H1] [H2] [Code] [Table] [[Link Wiki]]    | INLINE COMMENTS (MIT)   |
|---------------------------------------------------|-------------------------|
| ## 2. Luồng lưu tin nhắn                          | [Thread #42 - Open]     |
|                                                   | "Gateway nên gọi API    |
| Gateway xác thực token trước khi ==lưu vào        |  nội bộ hay DB trực     |
| PostgreSQL với seq tăng dần== |Hoàng Nam          |  tiếp?"                 |
| (vùng bôi vàng gắn Mark commentId="t-42")         |  - Hoàng Nam (10:02)    |
|                                                   |  - Lan Phương: Xem      |
| [Khi offline]: Banner vàng:                       |    ADR-0001 mục 3.2!    |
| "Bạn đang ngoại tuyến. Thay đổi được lưu cục bộ   |  [Trả lời...] [Resolve] |
|  và sẽ tự đồng bộ khi có mạng (nếu còn quyền)."   +-------------------------+
+-----------------------------------------------------------------------------+
```
- **Lưu ý Lịch sử phiên bản (MVP Lõi):** Bấm `[Lịch sử]` mở danh sách Named/Auto Snapshots cho phép **xem nội dung bản cũ (chỉ đọc)** và **Khôi phục** *(Diff trực quan 2 phiên bản thuộc Đợt 2)*.

---

## 5. Luồng 4: Wiki & Độ tin cậy Tri thức (Live-editing, Owner, Xác minh, Trang cũ, Archive)

```mermaid
stateDiagram-v2
  [*] --> DRAFT: Tạo trang (chỉ editor/tác giả xem)
  DRAFT --> PUBLISHED: Xuất bản (bắt buộc Owner + verify_expires_at)
  PUBLISHED --> PUBLISHED: Live-editing (lưu trực tiếp) hoặc Owner bấm "Xác minh còn đúng"
  PUBLISHED --> STALE_FLAGGED: Job nền phát hiện quá hạn verify_expires_at / stale_days
  STALE_FLAGGED --> PUBLISHED: Owner cập nhật & xác minh lại
  PUBLISHED --> ARCHIVED: Owner/Admin lưu trữ (chỉ đọc, ẩn khỏi tìm kiếm mặc định)
  STALE_FLAGGED --> ARCHIVED: Owner/Admin lưu trữ
  ARCHIVED --> PUBLISHED: Khôi phục + yêu cầu xác minh lại
```

### Wireframe Banner Cảnh báo Trang Wiki
- **Trang đã xác minh:** Chip xanh lá `✓ Đã xác minh bởi Quốc Bảo · Hết hạn 27/02/2027` + nút `[Xác minh lại]`.
- **Trang quá hạn (`is_stale = true`):** Banner hổ phách: `⚠ Nội dung này đã quá hạn xác minh 14 ngày (Chủ sở hữu: @Quốc Bảo). Thông tin có thể đã cũ.` + nút `[Đánh dấu đã kiểm tra]`.
- **Trang đã lưu trữ (`ARCHIVED`):** Banner xám toàn chiều ngang: `📦 Trang này đã được lưu trữ (chỉ đọc) và bị ẩn khỏi tìm kiếm mặc định.`

---

## 6. Luồng 5: Tìm kiếm Toàn cục (`Ctrl/Cmd + K`)

```text
+-------------------------------------------------------------------+
| 🔍 [ quy trinh trien khai                              ] [Esc]    |
| Lọc: [Tất cả v] [Space/Kênh v] [ ] Bao gồm trang đã lưu trữ       |
+-------------------------------------------------------------------+
| KẾT QUẢ — Chỉ hiển thị nội dung bạn có quyền đọc                  |
|                                                                   |
| 📄 [Wiki] Quy trình triển khai sản phẩm   [⚠ Quá hạn xác minh]    |
|    "...các bước **quy trình triển khai** lên staging..."          |
|    Engineering Handbook · Owner: @Quốc Bảo · 2 tuần trước         |
|                                                                   |
| 💬 [Chat #devops] Hoàng Nam · Hôm qua 14:20                       |
|    "...nhớ kiểm tra **quy trình** rollback trước khi merge..."    |
+-------------------------------------------------------------------+
```
- **Bảo mật UX:** Không hiển thị số tổng kết quả thô nếu có item bị post-check loại bỏ; khi Guest không có kết quả hợp lệ, luôn hiển thị `"Không tìm thấy kết quả phù hợp"`.
