# Gate Review Giai đoạn 3b: Chat Cộng tác & Hoàn thiện GĐ3a

**Nhánh thực hiện:** `feat/GD3b-chat-collab` *(không tự ý merge vào `main`; chờ người dùng mở PR & xác nhận CI)*  
**Ngày kiểm tra:** 2026-11-29  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`

---

## 1. Review Độc lập (Lỗi Thật Đã Phát hiện & Sửa trong Quá trình Xây dựng)

1. **`[Bug #1 — DB/SQL Schema]` Sai tên bảng `workspace_members` trong `revalidateSubscriptionsInternal` (Bước 0.2):**
   - *Phát hiện:* Integration test thu hồi bền vững phát hiện truy vấn revalidation trả lỗi im lặng (`!res.ok -> continue`) do bảng trong schema [0007_identity_and_workspace.sql](../../../packages/db/migrations/0007_identity_and_workspace.sql) là `workspace_memberships`, không phải `workspace_members`.
   - *Cách xử lý:* Sửa đúng tên bảng `workspace_memberships` trong [chat.service.ts](../../../apps/api/src/chat/chat.service.ts); test `revokes removed member durably within revalidate interval and on Redis reconnect even if ctrl:revoke Pub/Sub is lost` pass 100%.

2. **`[Bug #2 — PostgreSQL Composite FK Precision]` Lỗi `23503` khi dùng JS `Date` đối chiếu cột `TIMESTAMPTZ` phân vùng (GĐ3b):**
   - *Phát hiện:* Trong [tenant-isolation.test.ts](../../../tests/integration/tenant-isolation.test.ts), khi lấy `returning({ createdAt })` (mất phần microsecond khi `node-pg` chuyển sang JS `Date`) rồi chèn vào `message_reactions(message_id, message_created_at)`, PostgreSQL từ chối vi phạm FK kép `messages(id, created_at)`.
   - *Cách xử lý:* Lớp nghiệp vụ [chat.service.ts](../../../apps/api/src/chat/chat.service.ts) dùng truy vấn SQL `INSERT INTO ... SELECT ... m.created_at FROM messages m` (và CTE `CROSS JOIN msg_insert`) để giữ nguyên giá trị `TIMESTAMPTZ` chính xác tới microsecond trực tiếp trong DB.

3. **`[Bug #3 — SQL Parameter Index]` Lệch chỉ số tham số `$10` vs `$9` trong CTE động (GĐ3b):**
   - *Phát hiện:* Khi `sendMessage` nhận `mentionedUserIds` mà không có `parentMessageId`, `extraMentionCte` từng gán cứng `$10::uuid[]` trong khi `cteParams` mới có 8 phần tử + 1 phần tử mảng = `$9`. Integration test `chat-collab.test.ts` bắt được ngay sự cố khiến `unreadCount` hụt 1.
   - *Cách xử lý:* Tính chỉ số tham số động `const mentionsIdx = cteParams.length + 1` trước khi `push` vào `cteParams`, loại bỏ hoàn toàn nguy cơ lệch chỉ số.

4. **`[Bug #4 — NestJS Route Shadowing]` Route `:channelId` nuốt `/unread-summary` (GĐ3b):**
   - *Phát hiện:* [workspace.controller.ts](../../../apps/api/src/workspace/workspace.controller.ts) đăng ký `@Get("workspaces/:wsId/channels/:channelId")` trước `ChatController`, làm request `unread-summary` rơi vào `UuidSchema` của `:channelId` và thất bại.
   - *Cách xử lý:* Đặt endpoint tại `GET /api/v1/workspaces/:wsId/unread-summary` trong [chat.controller.ts](../../../apps/api/src/chat/chat.controller.ts).

5. **`[Security #5 — Stale Cache & Permission Boundary]` Vô hiệu hoá cache 5s & kiểm tra quyền `@channel`/`GUEST`:**
   - *Kiểm tra:* Gateway đã chủ động `DEL cache:msg:{wsId}:{chId}:{seq}` trước khi hydrate/broadcast sự kiện `chat.message_updated`, `chat.message_deleted`, `chat.reaction_*`; [proxy-guard.ts](../../../apps/web/src/lib/proxy-guard.ts) chặn `404` bất kỳ phân đoạn `/internal` nào đi qua Web Proxy; `cleanup_expired_idempotency_keys` chạy dưới `nexushub_schema_owner` với chính sách RLS chặt (`created_at < now() - interval '1 day'`) và chỉ `worker_system_user` có quyền `EXECUTE`.

---

## 2. Kết quả Kiểm chứng Tổng hợp (Sau Lần Chỉnh sửa Cuối)

> Toàn bộ test/benchmark chạy cục bộ trên nhánh `feat/GD3b-chat-collab` (**CHƯA** chạy trên GitHub Actions CI cho tới khi mở PR).

| Hạng mục | Lệnh Đã Chạy | Kết quả |
|---|---|---|
| **DB Migrations (`0001..0011`)** | `pnpm db:migrate` (chạy 2 lần liên tiếp) | Lần 1 áp dụng tới `0011_chat_collab_gd3b.sql` dưới `nexushub_schema_owner` (`rolsuper=false, rolbypassrls=false`); Lần 2 `up to date`. |
| **Unit Tests** | `pnpm test:unit` | **ĐÃ CHẠY** — `4` files, `18/18` passed (`ChannelReorderBuffer` out-of-order, `WsHeartbeatWatchdog`, `/internal/*` Web proxy guard, Auth/Shared). |
| **Integration Tests (Testcontainers)** | `pnpm test:integration` | **ĐÃ CHẠY** — `6` files, `35/35` passed (`ci-rls-check` 5/5 với 14 bảng `workspace_id`, `tenant-isolation` 11/11, `auth-workspace` 5/5, `chat-core` 10/10, `chat-collab` 3/3, `otel-outbox-trace` 1/1). |
| **Demo Seed** | `pnpm seed:demo` (chạy 2 lần) | **ĐÃ CHẠY** — idempotent (`nexushub-demo`, 2 tài khoản `alice.demo@nexushub.local` & `bob.demo@nexushub.local`, `#general` + `#engineering`). |
| **Playwright E2E (2 Users)** | `pnpm test:e2e` | **ĐÃ CHẠY** — `3/3` passed (`17.3s`): register/reload silent-refresh, 2-user offline catch-up, 2-user edit/delete/thread/reaction/unread-badge. |
| **Benchmark `O(1)` Đa Cỡ Kênh (GĐ3b)** | `node --experimental-strip-types scripts/run-benchmark-gd3b.ts` | `o1Invariant = true` qua `50 / 500 / 5.000` thành viên (`sendMessage` `6` SQL, `edit` `10` SQL, `react` `7` SQL, `delete` `8` SQL, `unread` `4` SQL). |
| **Benchmark Kênh Nóng (Bước 0.4)** | `node --experimental-strip-types scripts/run-benchmark-hot-channel.ts` | BEFORE `157.17 msg/s` (ACK `p95=328.74ms`) -> **AFTER single-CTE `205.09 msg/s` (+30.5%, ACK `p95=253.61ms`)** trên `2.000` tin. |
| **Benchmark Hydrate Đa Gateway (Bước 0.1)** | `node --experimental-strip-types scripts/run-benchmark-gateway-hydrate.ts` | `2 GW`: `100 -> 36` lần (`0.72/msg`, `-64%`); `4 GW`: `200 -> 60` lần (`1.2/msg`, `-70%`). |
