# Code Tour Giai đoạn 3b: Chat Cộng tác & Độ tin cậy Nâng cao

**Mục tiêu:** Giải thích luồng chạy thật từ Client ↔ Gateway ↔ API ↔ Worker ↔ PostgreSQL cho các tính năng GĐ3b (**Edit/Soft-delete**, **Thread**, **Reactions**, **Mentions**, **Read Cursors & Unread**) cùng các nâng cấp độ bền Bước 0 (**Batch Hydrate**, **Durable Revoke**, **Watchdog TCP**, **Single-CTE Lock Narrowing**, **TTL Cleanup**).

---

## 1. Kiến trúc Luồng Dữ liệu GĐ3b

```mermaid
sequenceDiagram
  autonumber
  participant C1 as Web Client (Alice)
  participant GW as Realtime Gateway
  participant API as NestJS ChatService
  participant PG as Postgres (FORCE RLS)
  participant W as Worker Outbox Relay
  participant R as Redis Pub/Sub & Cache
  participant C2 as Web Client (Bob)

  C1->>API: PATCH /messages/:id (hoặc POST /reactions)
  API->>PG: withTenantTx -> UPDATE messages / INSERT message_reactions + INSERT outbox_events (payload mỏng)
  API->>R: PUBLISH outbox:wakeup
  W->>PG: worker_system_user FOR UPDATE SKIP LOCKED
  W->>R: PUBLISH ws:{wsId}:events (chat.message_updated / chat.reaction_added)
  GW->>R: DEL cache:msg:{wsId}:{chId}:{seq} (vô hiệu hoá cache 5s)
  GW->>API: GET /internal/v1/chat/messages/:id (nếu chat.message_updated)
  GW-->>C2: WS frame (chat.message_updated / chat.reaction_added)
  C2->>C2: ChannelReorderBuffer.applyEdit/Reaction (đệm cả khi đến trước tin gốc)
```

---

## 2. Bản đồ Mã nguồn Trọng tâm

- **Database & Schema (`FORCE RLS` 14 bảng `workspace_id`):**
  - [0010_idempotency_ttl_cleanup.sql](../../packages/db/migrations/0010_idempotency_ttl_cleanup.sql): Chỉ mục `created_at` và hàm `SECURITY DEFINER cleanup_expired_idempotency_keys(30, 5000)` chỉ cấp `EXECUTE` cho `worker_system_user`.
  - [0011_chat_collab_gd3b.sql](../../packages/db/migrations/0011_chat_collab_gd3b.sql): Thêm cột thread/edit/soft-delete lên partitioned `messages`; tạo `message_reactions`, `message_mentions` (FK kép `(message_id, message_created_at)`), và `read_cursors`, toàn bộ bật `ENABLE + FORCE ROW LEVEL SECURITY`.
  - [schema.ts](../../packages/db/src/schema.ts): Khai báo Drizzle ORM đồng bộ với migration `0011`.
- **Shared Client Buffer & Heartbeat Watchdog:**
  - [chat-buffer.ts](../../packages/shared/src/chat-buffer.ts): `ChannelReorderBuffer` bổ sung `pendingMutations` (đệm `applyEdit`, `applyDelete`, `applyReaction` đến sớm trước `chat.message` cùng `seq`) và `incrementReplyCount`.
  - [ws-watchdog.ts](../../packages/shared/src/ws-watchdog.ts): Phát hiện rớt TCP âm thầm sau 2 chu kỳ heartbeat (`50s` thực tế, cấu hình được) để client chủ động đóng socket treo và bù tin `afterSeq`.
- **Backend API & Single-CTE Optimization:**
  - [chat.service.ts](../../apps/api/src/chat/chat.service.ts): `sendMessage` cài rate limit Redis theo `(workspaceId, channelId, senderId)` và gộp `seq_update`, `idem_insert`, `msg_insert`, `outbox_insert` (+ `parent_update`, `mentions_insert`) vào **1 CTE duy nhất** ở cuối transaction (`O(1)` = `6` SQL statements); cài `editMessage`, `deleteMessage`, `addReaction`/`removeReaction`, `getThreadReplies`, `markChannelRead`, `setChannelMute`, `getUnreadSummary`.
  - [chat.controller.ts](../../apps/api/src/chat/chat.controller.ts): Các route REST tương ứng và `GET workspaces/:wsId/unread-summary` (tránh đụng route wildcard `:channelId` ở [workspace.controller.ts](../../apps/api/src/workspace/workspace.controller.ts)).
- **Gateway & Worker:**
  - [gateway-server.ts](../../apps/gateway/src/gateway-server.ts): `hydrateRangeCoalesced` (`batch-range` + Redis single-flight lock + cache `5s`), vô hiệu hoá cache khi tin bị sửa/xoá/reaction, rà soát định kỳ `channelRevalidateIntervalMs` + lúc Redis Sub reconnect (`revalidateSubscriptionsInternal`).
  - [idempotency-cleanup.ts](../../apps/worker/src/idempotency-cleanup.ts): Job dọn khoá idempotency quá hạn theo lô hằng ngày.
- **Frontend UI & Proxy Guard:**
  - [page.tsx](../../apps/web/src/app/workspaces/[workspaceId]/page.tsx): Nút Sửa/Xoá, Thread Drawer + *Cũng gửi lên kênh*, Reaction chips, `@mention` picker, nút *Tắt tiếng* và badge unread/mention/muted-dot ở Sidebar.
  - [route.ts](../../apps/web/src/app/api/v1/[...path]/route.ts) & [proxy-guard.ts](../../apps/web/src/lib/proxy-guard.ts): Chặn `404` đường dẫn chứa phân đoạn `internal`.

---

## 3. 8 Câu hỏi Tự kiểm tra (Kèm Đáp án Đối chiếu)

1. **Vì sao khi chèn vào `message_reactions` / `message_mentions` có khoá ngoại kép `(message_id, message_created_at)` tới `messages(id, created_at)` không nên truyền lại JS `Date` lấy từ `SELECT`?**  
   *Trả lời:* PostgreSQL lưu `TIMESTAMPTZ` ở độ chính xác microsecond (`6` chữ số thập phân), còn `Date` trong JavaScript bị cắt về millisecond (`3` chữ số). Truyền `Date` ngược lại gây lỗi FK `23503`. Khắc phục bằng cách copy trực tiếp `m.created_at` trong SQL `INSERT INTO ... SELECT ... FROM messages m`.
2. **Tại sao `ChannelReorderBuffer` cần `pendingMutations` cho `edit`/`delete`/`reaction`?**  
   *Trả lời:* Nếu `chat.message_deleted` đến client trước tin gốc `chat.message` (do bù lệch pha giữa WS và REST), tin gốc khi tới sau nếu không áp dụng tombstone đã đệm sẽ làm tin đã xoá "hiện lại" trên UI.
3. **Gateway cần làm gì với cache `5s` Redis/in-memory khi nhận sự kiện `chat.message_updated` hoặc `chat.message_deleted`?**  
   *Trả lời:* Phải xoá ngay `cache:msg:{wsId}:{chId}:{seq}` trên cả `localMsgCache` lẫn Redis trước khi hydrate lại, nếu không các client/Gateway khác sẽ nhận nội dung cũ chưa sửa/chưa xoá.
4. **Cơ chế thu hồi quyền trong GĐ3b đảm bảo bền vững ra sao khi Redis Pub/Sub rớt đúng lúc phát `ctrl:revoke`?**  
   *Trả lời:* Gateway chạy timer `channelRevalidateIntervalMs` (mặc định `30s`) gọi `POST /internal/v1/chat/subscriptions/revalidate` kiểm tra cả `workspace_memberships`, `channel_members` lẫn `guest_resource_grants`, đồng thời chạy lại ngay trong `redisSub.on("ready")` khi Redis Sub kết nối lại.
5. **Nếu trình duyệt/client bị cắt luồng TCP âm thầm (proxy/firewall drop packet không gửi `FIN`/`RST`), vì sao `ws.onclose` thông thường không kích hoạt kịp?**  
   *Trả lời:* Vì TCP chưa đóng, socket vẫn ở trạng thái `OPEN`. `createWsHeartbeatWatchdog` gửi `ws.ping` mỗi chu kỳ và nếu quá 2 chu kỳ không có frame/ack trả về sẽ chủ động detach + đóng socket treo và reconnect kèm bù `afterSeq`.
6. **Vì sao route `unread-summary` đặt tại `workspaces/:wsId/unread-summary` thay vì `workspaces/:wsId/channels/unread-summary`?**  
   *Trả lời:* Trong `WorkspaceController` đã đăng ký route `workspaces/:wsId/channels/:channelId` trước `ChatController`; đặt dưới `channels/unread-summary` khiến Express ghép `:channelId = "unread-summary"` và lỗi validation UUID.
7. **Quy tắc tính `unreadCount` theo `ADR-0011` xử lý thread reply và tin xoá mềm như thế nào?**  
   *Trả lời:* `unreadCount` đếm `m.seq > COALESCE(last_read_seq, 0)` có `m.deleted_at IS NULL` và `(m.parent_message_id IS NULL OR m.also_send_to_channel = true)` (loại trừ tin của chính user gửi). Vì vậy khi 1 tin chưa đọc bị xoá mềm, `unreadCount` giảm ngay lập tức.
8. **Chính sách bảo mật đối với `@user` và `@channel` là gì?**  
   *Trả lời:* `@user` kiểm tra bắt buộc mọi `mentionedUserIds` phải thuộc `channel_members` (+ `guest_resource_grants` nếu là Guest), từ chối mention người ngoài kênh (`400`). `@channel` chỉ cho `OWNER`/`ADMIN` Workspace hoặc `ADMIN` kênh; `MEMBER` thường và `GUEST` bị chặn `403 FORBIDDEN`, còn `GUEST` cũng bị `404` khi gọi danh sách thành viên kênh.
