# Biên bản Review PR & Cổng Giai đoạn 2b Hoàn thiện + GĐ3a Chat Lõi — NexusHub

**Nhánh PR:** `main` (chuỗi 6 commit Bước 0 từ `8169743` → `98c12e6` + cụm commit GĐ3a Chat Lõi)  
**Ngày review:** 2026-11-28  
**Vai trò tham gia:** `[VAI: Reviewer]`, `[VAI: Security Engineer]`, `[VAI: QA Engineer]`, `[VAI: Tech Lead]`  
**Kết luận cổng:** **ĐẠT CỔNG GĐ3a CỤC BỘ (Chờ người dùng review và xác nhận CI GitHub trước khi sang GĐ3b)**

---

## 1. Báo cáo Kiểm chứng Trung thực (`ĐÃ CHẠY` / `CHƯA CHẠY`)

> **Ghi nhận trung thực:** Toàn bộ kết quả dưới đây **ĐÃ CHẠY THẬT CỤC BỘ** trên máy phát triển macOS (`Darwin 24.6.0`, `Intel Core i9-9880H`, `16 GiB RAM`, Node `v24.16.0`, Docker `postgres:16-alpine` & `redis:7.2-alpine`, Chromium Playwright `1.65.1`). Lượt chạy **GitHub Actions CI mới trên remote** cho chuỗi commit Bước 0 + GĐ3a **CHƯA CHẠY** vì chưa push lên GitHub.

### 1.1 Tổng hợp các cổng kiểm tra đã chạy
| Hạng mục | Lệnh thực thi | Kết quả quan sát được |
|---|---|---|
| Kiểm tra thư viện cấm & link tài liệu | `pnpm --config.verifyDepsBeforeRun=false audit:deps && pnpm --config.verifyDepsBeforeRun=false audit:docs` | `Checked 8 package manifests: 0 forbidden dependencies.`; `Checked 46 markdown files: 0 broken links.` |
| Quét lỗ hổng npm | `pnpm audit --audit-level=high` | Exit `0` (`4 moderate` dev-only đã ghi nhận trong `RSK-023`, `0` high/critical) |
| Lint, Prettier & Typecheck | `pnpm --config.verifyDepsBeforeRun=false lint && pnpm --config.verifyDepsBeforeRun=false format:check && pnpm --config.verifyDepsBeforeRun=false typecheck` | Exit `0` trên toàn bộ 8 workspace projects |
| Build toàn monorepo | `pnpm --config.verifyDepsBeforeRun=false build` | Exit `0` (`packages/*`, `api`, `gateway`, `worker`, `web` via `next build --webpack`) |
| Unit Tests | `pnpm --config.verifyDepsBeforeRun=false test:unit` | Exit `0`, **3 files / 15 passed (15)** |
| Integration Tests + `CI-RLS-CHECK` | `pnpm --config.verifyDepsBeforeRun=false test:integration` | Exit `0`, **5 files / 26 passed (26)** (`auth-workspace`, `chat-core`, `ci-rls-check`, `otel-outbox-trace`, `tenant-isolation`) |
| Playwright E2E (Chromium) | `pnpm --config.verifyDepsBeforeRun=false test:e2e` | Exit `0`, **2 passed (5.3s)**: (1) Auth + reload giữ phiên + 0 token trong Web Storage; (2) 2 user chat realtime + giả lập mất mạng + gửi lại + tự bù tin |
| DB Migration (x2 idempotency) | `pnpm --config.verifyDepsBeforeRun=false db:migrate` (2 lần liên tiếp) | `0008` & `0009` áp dụng dưới `nexushub_schema_owner (rolsuper=false, rolbypassrls=false)`; lần 2 `none (up to date)` |

### 1.2 Số đo thực nghiệm trọng tâm
1. **Đo 20 lần thu hồi thành viên → đóng WS live (`tests/integration/auth-workspace.test.ts`):**
   - `[BENCH-REVOKE-20] p50=11.80ms p95=16.98ms max=19.03ms (all <= 2000ms)`
2. **Đo lại chi phí RLS + Gửi→Nhận GĐ3a đa cỡ kênh (`scripts/run-benchmark-gd3a.ts`, 20 warmup + 300 vòng/cỡ, `app_rls_user` + `FORCE RLS` + `SET LOCAL` + kiểm tra `channel_members` + idempotency + Mode 1 Outbox Relay + Gateway):**
   - **So với baseline GĐ2a (`7` SQL chỉ ghi DB):** GĐ3a giữ đúng hằng số **`9` SQL mỗi tin** (thêm đúng 2 câu kiểm tra/ghi `message_idempotency_keys`) ở cả **3 cỡ kênh `50`, `500`, `5.000`** (`o1StatementInvariant: true`), đạt bất biến `O(1)` của `NFR-03`.
   - **`50` thành viên (`300` vòng):** `p50 = 16.873 ms`, `p95 = 20.748 ms`, `p99 = 26.763 ms` (`min 13.188`, `max 70.44`)
   - **`500` thành viên (`300` vòng):** `p50 = 16.247 ms`, `p95 = 24.276 ms`, `p99 = 36.758 ms` (`min 10.658`, `max 91.368`)
   - **`5.000` thành viên (`300` vòng):** `p50 = 14.059 ms`, `p95 = 18.255 ms`, `p99 = 19.942 ms` (`min 10.329`, `max 21.876`)
   - Toàn bộ p95 (`18.255–24.276 ms`) thấp hơn rất nhiều so với ngưỡng `300 ms` (`NFR-01`).

---

## 2. Đánh Giá Theo Vai Trò & Lỗi Thật Phát Hiện Trong Bước 0 + GĐ3a

### 2.1 `[VAI: Security Engineer]` — Các vấn đề thật đã phát hiện & xử lý
1. **`[High - Fixed]` `AuthService.login` vẫn cập nhật cột `locked_until` sau khi siết `GRANT UPDATE` theo cột ở `0008`:**
   - *Phát hiện:* Ngay sau khi chạy migration `0008` thu hồi quyền `SELECT password_hash` và giữ quyền `UPDATE` hẹp trên `users (failed_login_attempts, status)`, test integration `auth-workspace.test.ts` nổ `error: permission denied for table users` tại `auth.service.ts` dòng 229 (`SET failed_login_attempts = 0, locked_until = NULL`).
   - *Khắc phục:* Bỏ `locked_until` khỏi câu lệnh SQL (khớp với việc chuyển hẳn sang cơ chế cooldown tăng dần theo cặp `(emailHash, ip)` trên Redis để chống DoS khoá tài khoản người khác). Xác nhận lại bằng test `pg_catalog` column-privilege audit (`users` không cấp `SELECT` trên `password_hash`).
2. **`[Medium - Fixed]` Thiếu ghim `aud` (`audience`) trên JWT `TokenService` & `Gateway`:**
   - *Phát hiện:* Khi rà soát bước 0.4 phát hiện `TokenService` và `Gateway` đã ghim `algorithms: ["HS256"]` và `issuer: "nexushub-api"` nhưng chưa đặt và kiểm tra `audience`.
   - *Khắc phục:* Bổ sung `.setAudience("nexushub-api")` và `audience: "nexushub-api"` ở cả API lẫn Gateway `auth.refresh`, kèm unit test từ chối JWT `alg: none`, JWT hết hạn, sai `iss`, sai `aud`.
3. **`[Medium - Documented]` Giao tiếp nội bộ Gateway ↔ API dùng chung secret tĩnh `x-internal-secret`:**
   - *Đánh giá:* Chấp nhận trong kiến trúc Docker/internal network ở GĐ3a vì dùng `crypto.timingSafeEqual` và không phơi port nội bộ ra ngoài, nhưng ở GĐ6 Production Hardening nên cân nhắc thêm mTLS hoặc short-lived internal service token nếu Gateway và API chạy khác cluster.

### 2.2 `[VAI: Reviewer]` — Lỗi Runtime & UI/E2E thật đã bắt được và vá
1. **`[Bug - Fixed]` Chromium `setOffline(true)` không tự ngắt kết nối WS localhost đang mở:**
   - *Phát hiện:* Ở lần chạy E2E đầu tiên (`task-1649`), kịch bản mất mạng giả lập bị timeout 15s ở `expect(bobPage.getByText("WS: disconnected"))` vì Chromium giữ nguyên socket TCP loopback đã bắt tay trước khi gọi `setOffline(true)`.
   - *Khắc phục:* Bổ sung lắng nghe sự kiện `window.addEventListener("offline", ...)` tại [`apps/web/src/app/workspaces/[workspaceId]/page.tsx`](../../../apps/web/src/app/workspaces/[workspaceId]/page.tsx) để đóng WS ngay lập tức khi trình duyệt chuyển offline, dừng hẹn giờ reconnect cho tới khi nhận sự kiện `online` (khi đó reconnect ngay và gọi `afterSeq` bù đủ `#2`, `#3`).
2. **`[QA Catch - Fixed]` Benchmark thu hồi WS 20 lần vấp `401` do dùng lại cùng `sessionId`:**
   - *Phát hiện:* Lần chạy benchmark đầu bị `401` ở vòng lặp thứ 2 khi xin `ws-ticket`, vì `revokeMember` thu hồi đồng thời cả `revoked:user:*` lẫn `revoked:session:*`. Điều này vô tình khẳng định thu hồi phiên làm việc hoạt động thật ở cả HTTP lẫn WS; vòng test đã được cập nhật cấp `sessionId` mới cho mỗi lần kết nối lại.
3. **`[E2E Locator Bug - Fixed]` Selector `#general` bị trùng strict mode sau khi thêm Chat Sidebar + Header:**
   - *Khắc phục:* Chuyển assertion ở `auth-workspace.spec.ts` sang `getByRole("heading", { name: "#general" })`.

### 2.3 Phạm vi cố ý để lại cho GĐ3b–GĐ3c (Không làm sớm)
- Chưa làm **Thread (`parent_message_id`)**, **Reaction**, **Mention**, **Presence / Typing Indicator**, **Unread Cursor nâng cao (`read_cursors`)**, **Tối ưu kênh lớn > 300 thành viên**, và **Upload đính kèm MinIO (`BASE-001`)** — sẽ triển khai ở GĐ3b/GĐ3c.
- Bộ đệm `ChannelReorderBuffer` trên trình duyệt chưa cắt cửa sổ DOM cho phiên chat hàng chục nghìn tin nhắn liên tiếp không tải lại trang (đã ghi `RSK-026` trong [risk-register.md](../risk-register.md)).
