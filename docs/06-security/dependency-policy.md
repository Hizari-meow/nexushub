# Chính sách Phụ thuộc, Giấy phép & Ranh giới Bảo mật Soạn thảo Cộng tác (NexusHub)

**Phiên bản:** 1.0.0 (Cập nhật GĐ4a)  
**Kiểm tra tự động trong CI:** `pnpm audit:deps` ([scripts/check-deps.mjs](../../scripts/check-deps.mjs)) — cấm tuyệt đối `@tiptap-pro/*` trong toàn bộ `package.json` (`workspace + apps + packages`).

---

## 1. Bảng Kiểm toán Giấy phép Thư viện Rich-Text & CRDT (GĐ4a)

Toàn bộ các gói soạn thảo cộng tác được cài đặt và xác minh trực tiếp từ `node_modules/**/package.json` đều dùng giấy phép **MIT** — không sử dụng bất kỳ gói thương mại `@tiptap-pro/*`, GPL hoặc LGPL nào (`RSK-013`):

| Nhóm / Tên gói (`package.json`) | Phiên bản Đã cài | Giấy phép | Phạm vi sử dụng |
|---|---|---|---|
| `yjs` | `13.6.24` | **MIT** | Lõi CRDT (`apps/api`, `apps/gateway`, `apps/worker`, `apps/web`) |
| `y-protocols` | `1.0.6` | **MIT** | Giao thức SyncStep1/2 & Awareness con trỏ |
| `y-indexeddb` | `9.0.12` | **MIT** | Lưu cục bộ offline trong trình duyệt (`apps/web`) |
| `y-prosemirror` *(transitive của `@tiptap/extension-collaboration*`)* | `1.3.7` | **MIT** | Liên kết `Y.XmlFragment` với ProseMirror |
| `lib0` | `0.2.99` | **MIT** | Mã hoá/giải mã nhị phân `encoder`/`decoder` |
| `@tiptap/core` | `2.27.3` | **MIT** | Lõi trình soạn thảo (`apps/web`) |
| `@tiptap/react` | `2.27.3` | **MIT** | React binding (`useEditor`, `EditorContent`) |
| `@tiptap/starter-kit` | `2.27.3` | **MIT** | Khối soạn thảo chuẩn (tắt `history` dùng Yjs) |
| `@tiptap/extension-collaboration` | `2.27.3` | **MIT** | Gắn Yjs `XmlFragment("default")` vào TipTap |
| `@tiptap/extension-collaboration-cursor` | `2.26.2` | **MIT** | Hiển thị con trỏ Awareness đồng thời |
| `@tiptap/extension-link` | `2.27.3` | **MIT** | Liên kết an toàn cấu hình `isAllowedUri` chặt |
| `@tiptap/pm` | `2.27.3` | **MIT** | Wrapper các module ProseMirror chính thức |
| `@tiptap/extension-*` phụ trợ *(blockquote, bold, code, document, heading, italic, list, paragraph, strike, text, ...)* | `2.27.3` | **MIT** | Các node/mark cơ bản đi kèm `StarterKit` |
| `prosemirror-model` / `view` / `state` / `transform` / `commands` / `keymap` / `collab` / `history` / `schema-*` / `tables` / `markdown` / `inputrules` / `dropcursor` / `gapcursor` / `menu` / `changeset` / `trailing-node` | `1.2.3` – `3.0.0` | **MIT** | Toàn bộ lõi ProseMirror dưới `@tiptap/pm` |

---

## 2. Ranh giới Bảo mật Offline (`y-indexeddb`) & Thu hồi Quyền

1. **Giới hạn vật lý trên thiết bị offline:**
   - Để người dùng giữ được bản sửa khi rớt mạng (`apps/web/src/components/collab-doc-editor.tsx`), trạng thái Yjs được lưu cục bộ trong IndexedDB (`nexushub-doc-<docId>`).
   - **Hệ quả bảo mật được thừa nhận có chủ đích:** Bất kỳ nội dung tài liệu nào đã từng đồng bộ xuống thiết bị trước thời điểm Admin thu hồi quyền sẽ **vẫn nằm cục bộ trong bộ nhớ trình duyệt khi máy đó ở trạng thái offline** cho tới khi trình duyệt kết nối lại Gateway. Không hệ thống web thuần trình duyệt nào có thể xoá từ xa dữ liệu khi thiết bị hoàn toàn mất mạng (chủ thiết bị có quyền truy cập vật lý ổ đĩa).
2. **Cơ chế thu hồi khi kết nối lại & chặn phía server:**
   - Ngay khi Gateway phát `DOC_ACCESS_REVOKED` (qua Redis `ctrl:revoke` trong `<= 2 s` hoặc rà soát định kỳ `revalidateAllPeers`), client gọi `persistence.clearData()` xoá sạch dữ liệu tài liệu trong IndexedDB và khoá UI.
   - Ở phía server, REST API kiểm tra ACL trong `withTenant`, Gateway kiểm tra ACL lúc handshake **và trên từng frame ghi** (`SyncStep2`/`Update`) nên client offline cũ **không thể** đọc cập nhật mới hoặc đẩy ngược thay đổi sau khi bị hạ/thu hồi quyền.

---

## 3. Phòng thủ XSS cho Rich-Text & Content-Security-Policy (CSP)

- **Schema cố định & không render HTML thô:** Giao diện chỉ render qua TipTap/ProseMirror schema đã ghim (không dùng `dangerouslySetInnerHTML`, không dùng raw HTML extension).
- **Allowlist URI nghiêm ngặt (`isAllowedDocLinkUrl`):** Chỉ cho phép `http:`, `https:`, `mailto:` và đường dẫn tương đối `/` (chặn `/` kép `//`, `javascript:`, `data:`, `vbscript:`, ký tự xuống dòng/control lẩn tránh) tại cả TipTap `Link.configure` lẫn thanh chèn link trong [doc-sanitize.ts](../../packages/shared/src/doc-sanitize.ts).
- **Làm sạch HTML khi dán (`sanitizePastedDocHtml`):** Loại bỏ toàn bộ `<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<svg>`, `<math>`, `<img>`, thuộc tính sự kiện `on*` (`onerror`, `onload`, `onclick`...) và URI không hợp lệ trước khi ProseMirror xử lý dữ liệu paste.
- **CSP chặt (`apps/web/next.config.ts`):** Thiết lập `default-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`, chỉ cho phép `connect-src 'self' ws: wss:`, không tải script bên ngoài và tắt `'unsafe-eval'` ở production.
