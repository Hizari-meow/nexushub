# Code Tour GĐ3a — Chat Lõi Realtime (Store-First, Outbox Relay, Khử trùng & Bù tin)

**Đối tượng đọc:** Tác giả / người vận hành hệ thống một thành viên (ôn tập cách đường đi tin nhắn giữ được độ trễ thấp `O(1)` mà không mất/trùng tin khi sập Gateway hoặc rớt mạng).  
**Phạm vi:** `0009_chat_core.sql`, `packages/shared/src/chat-buffer.ts`, `apps/api/src/chat/`, `apps/worker/src/outbox-relay.ts`, `apps/gateway/src/gateway-server.ts`, `apps/web/src/app/workspaces/[workspaceId]/page.tsx`.

---

## 1. Sơ đồ Luồng Tin nhắn Đầy đủ (Đường thuận, Đường lỗi & Đường bù tin)

```mermaid
sequenceDiagram
  autonumber
  actor A as Sender (Browser A)
  participant GW1 as WS Gateway
  participant API as NestJS API (ChatService)
  participant PG as PostgreSQL (app_rls_user + FORCE RLS)
  participant WRK as Outbox Relay Worker (worker_system_user)
  participant RED as Redis Pub/Sub
  actor B as Recipient (Browser B)

  Note over A,B: Đường thuận (Store-First + Mode 1 Outbox Relay)
  A->>GW1: WS chat.send { channelId, clientMessageId, content }
  alt Mất mạng / WS đang disconnected trước khi gửi
    A-->>A: Hiện "Lỗi gửi" + nút "Gửi lại" (giữ nguyên clientMessageId)
  else WS đang mở
    GW1->>API: POST /internal/v1/chat/messages (x-internal-secret)
    API->>PG: BEGIN + SET LOCAL app.workspace_id (withTenantTx)
    API->>PG: 1) Check channel_members (+ guest_resource_grants nếu GUEST)
    API->>PG: 2) Check message_idempotency_keys (nếu trùng -> DUPLICATE, trả seq cũ)
    API->>PG: 3) UPDATE channel_sequences SET last_seq = last_seq + 1 RETURNING last_seq
    API->>PG: 4) INSERT message_idempotency_keys + messages + outbox_events (payload mỏng) -> COMMIT
    API-->>GW1: { status: CREATED | DUPLICATE, messageId, seq }
    GW1-->>A: WS chat.ack { clientMessageId, messageId, seq, status }

    par Nếu status == CREATED
      API->>RED: PUBLISH outbox:wakeup "1"
    and Polling dự phòng (75ms) nếu wakeup bị rơi
      WRK->>PG: SELECT ... FROM outbox_events WHERE status='PENDING' FOR UPDATE SKIP LOCKED
    end

    WRK->>RED: PUBLISH ws:{wsId}:events { channelId, messageId, seq } + traceId
    WRK->>PG: UPDATE outbox_events SET status='SENT', sent_at=now()
    RED-->>GW1: Deliver event ws:{wsId}:events
    GW1->>GW1: Dedupe cache theo (wsId, channelId, seq)
    GW1->>API: GET /internal/v1/chat/messages/{messageId}?workspaceId=...
    API-->>GW1: Full ChatMessageItem
    GW1-->>A: WS chat.message (seq) -> ChannelReorderBuffer khớp clientMessageId
    GW1-->>B: WS chat.message (seq) -> ChannelReorderBuffer sắp theo seq
  end

  Note over B,PG: Đường lỗi & Tự bù tin (Sập Gateway / Rớt mạng / Redis reconnect / Tin mất âm thầm)
  alt Gateway chết hoặc mạng Client B rớt rồi có lại
    B->>GW1: Reconnect với WS Ticket mới + channel.subscribe { channelId }
    GW1-->>B: channel.subscribed { currentLastSeq }
  else Gateway mất kết nối Redis rồi kết nối lại ("ready") hoặc Heartbeat 25s
    GW1->>API: POST /internal/v1/chat/seq-snapshot
    GW1-->>B: ws.heartbeat { channelSeqs: { channelId: currentLastSeq } }
  end
  opt currentLastSeq > ChannelReorderBuffer.getHighestContiguousSeq() (hoặc có lỗ hổng seq)
    B->>API: GET /api/v1/workspaces/{wsId}/channels/{channelId}/messages?afterSeq={contiguousSeq}
    API-->>B: Danh sách tin bị lỡ (seq tăng dần) -> Bơm vào ChannelReorderBuffer
  end
```

---

## 2. 7 Tệp & Hàm Quan Trọng Nhất Trong GĐ3a

1. **[`0009_chat_core.sql`](../../packages/db/migrations/0009_chat_core.sql) — Bảng `message_idempotency_keys` tách khỏi bảng Partitioned `messages`**
   - *Làm gì:* Tạo bảng `message_idempotency_keys` với khóa chính `(workspace_id, channel_id, sender_id, client_message_id)`, bật `ENABLE + FORCE ROW LEVEL SECURITY` và cấp quyền chỉ `SELECT, INSERT` cho `app_rls_user`; bổ sung `dm_pair_key` + unique index trên `channels`.
   - *Tại sao:* PostgreSQL bắt buộc mọi khóa `PRIMARY KEY`/`UNIQUE` trên bảng partitioned `messages` phải chứa cột phân vùng `created_at`, nên không thể chống gửi trùng xuyên tháng chỉ bằng constraint trên `messages`. Tách bảng idempotency cho phép kiểm tra `O(1)` bất kể `messages` phình ra bao nhiêu partition.

2. **[`ChatService.sendMessage`](../../apps/api/src/chat/chat.service.ts) — Giao dịch Store-First `O(1)` (`9` SQL statements cố định)**
   - *Làm gì:* Gói toàn bộ kiểm tra quyền thành viên kênh, kiểm tra idempotency, cấp `seq` nguyên tử qua `channel_sequences`, ghi `message_idempotency_keys`, `messages` và `outbox_events` (chỉ chứa `channelId`, `messageId`, `seq`, **không chứa nội dung**) vào đúng 1 transaction `withTenantTx`; sau `COMMIT` mới phát `outbox:wakeup`.
   - *Tại sao:* Nếu client gửi lặp 100 request trùng `clientMessageId` đồng thời, transaction thắng trước commit `seq`; các transaction đua bị `23505` sẽ rollback sạch cả `last_seq` (không sinh lỗ hổng `seq`) và catch trả `DUPLICATE` với đúng `seq` ban đầu mà không phát lại Pub/Sub.

3. **[`ChatService.getMessages`](../../apps/api/src/chat/chat.service.ts) — Lịch sử Cursor `beforeSeq` & Bù tin `afterSeq` kèm kiểm tra thành viên live**
   - *Làm gì:* Mỗi lần đọc lịch sử đều kiểm tra `channel_members` (+ `guest_resource_grants` nếu là `GUEST`), hỗ trợ `afterSeq` (bù tin mất theo thứ tự tăng dần `seq > afterSeq`) và `beforeSeq` (cuộn vô hạn ngược lịch sử theo thứ tự giảm dần rồi đảo chiều hiển thị).
   - *Tại sao:* Khi một user bị gỡ khỏi kênh (`DELETE /members/:userId`), ngay cả token JWT 15 phút chưa hết hạn cũng lập tức nhận `403`/`404` và không đọc được bất kỳ tin nhắn mới nào.

4. **[`startOutboxRelayLoop` & `processOutboxBatch`](../../apps/worker/src/outbox-relay.ts) — Mode 1 Relay với `SKIP LOCKED` & Retry An toàn**
   - *Làm gì:* Nghe `outbox:wakeup` qua Redis Pub/Sub kết hợp polling dự phòng `75 ms`, khoá `draining`/`dirty` tránh chồng lấn batch, chạy `FOR UPDATE SKIP LOCKED` để nhiều Worker chia việc song song, và chỉ cập nhật `status = 'SENT'` sau khi `redisPub.publish` thành công (nếu Redis lỗi thì tăng `retry_count` giữ nguyên `PENDING`).
   - *Tại sao:* Dùng một đường phát duy nhất (`Mode 1`, `ADR-0006`) tránh nhân đôi tải Redis Pub/Sub của Mode 2 mà vẫn có lưới an toàn polling khi mất tín hiệu wakeup.

5. **[`createGatewayServer`](../../apps/gateway/src/gateway-server.ts) — Dedupe `(wsId, channelId, seq)`, Hydrate qua API & Tự gửi `last_seq` khi Reconnect Redis**
   - *Làm gì:* Khi nhận sự kiện từ `ws:{wsId}:events`, Gateway khử trùng theo `(workspaceId, channelId, seq)`, gọi `GET /internal/v1/chat/messages/:messageId` lấy nội dung đầy đủ từ PostgreSQL rồi đẩy `chat.message` xuống các socket đang subscribe kênh; lắng nghe `ctrl:revoke` (`CHANNEL_ACCESS_REVOKED`) để loại bỏ kênh khỏi socket tức thì; và khi `redisSub` phát `"ready"` sau sự cố rớt Redis, Gateway tự truy vấn `seq-snapshot` đẩy `ws.heartbeat` chứa `last_seq` xuống client.
   - *Tại sao:* Giữ nguyên nguyên tắc Least Privilege của GĐ2a: `worker_system_user` chỉ đọc `outbox_events` (không chứa nội dung chat), còn nội dung đầy đủ chỉ đi qua tầng API kiểm soát bởi `withTenantTx`.

6. **[`ChannelReorderBuffer`](../../packages/shared/src/chat-buffer.ts) — Bộ đệm Sắp xếp, Khử trùng & Phát hiện Lỗ hổng `seq` Phía Client**
   - *Làm gì:* Dùng chung cho cả Unit Test, Integration Test và trình duyệt Next.js (`apps/web`): lưu tin theo `Map<seq, ChatMessageItem>`, sắp tăng dần theo `seq`, kiểm tra `getHighestContiguousSeq()` và `observeServerLastSeq(serverLastSeq)` để phát hiện chính xác mốc `afterSeq` cần gọi bù.
   - *Tại sao:* Mạng WS / multi-relay không bao giờ được giả định tin luôn đến đúng thứ tự; bộ đệm tách riêng khỏi React giúp logic bù tin deterministic và kiểm thử được bằng unit test thuần.

7. **[`WorkspaceDetailPage`](../../apps/web/src/app/workspaces/[workspaceId]/page.tsx) — Chat UI, Trạng thái Gửi/Lỗi & Xử lý `offline`/`online`**
   - *Làm gì:* Hiển thị tách biệt **Kênh đã tham gia** vs **Duyệt kênh công khai** (nút "Tham gia") và **DM**, gắn trạng thái tin nhắn đi (**Đang gửi...** / **Đã gửi** / **Lỗi gửi — Gửi lại** với cùng `clientMessageId`), và bắt sự kiện `offline`/`online` của trình duyệt để đóng socket sạch khi mất mạng và reconnect + gọi `afterSeq` ngay khi có mạng lại.
   - *Tại sao:* Không dùng lại `clientMessageId` ngẫu nhiên mới khi bấm "Gửi lại", đảm bảo dù mạng chập chờn giữa lúc server vừa commit xong thì bấm "Gửi lại" vẫn kích hoạt idempotency trả `DUPLICATE` không nhân đôi tin nhắn.

---

## 3. 8 Câu Hỏi Tự Kiểm Tra Kiến Thức GĐ3a

1. **Vì sao hệ thống bắt buộc phải lưu `messages` + `outbox_events` vào PostgreSQL trước rồi mới phát Pub/Sub (thay vì Gateway hoặc API bắn Redis Pub/Sub ngay khi nhận request)?**
   - *Gợi ý trả lời:* Nếu phát Pub/Sub trước hoặc song song ngoài transaction mà `COMMIT` DB thất bại (hoặc tiến trình API crash ngay sau `PUBLISH`), người nhận nhìn thấy "tin nhắn ma" biến mất khi F5, hoặc ngược lại DB commit xong nhưng crash trước `PUBLISH` khiến tin nhắn biến mất hoàn toàn ở realtime (`ADR-0006`, `NFR-02`).

2. **Số thứ tự `seq` tăng dần liên tục theo từng kênh (`channel_sequences`) giúp giải quyết những bài toán nào mà `UUID` hoặc `created_at` không làm được?**
   - *Gợi ý trả lời:* (1) Client và Gateway phát hiện chính xác có **lỗ hổng** tin bị rơi ở giữa không (thấy `seq = 5` khi mới tới `3` là biết ngay thiếu `4`, điều mà UUID ngẫu nhiên hoặc đồng hồ lệch `created_at` không thể kết luận); (2) Khi reconnect hoặc nhận `heartbeat` `last_seq`, client gửi đúng `?afterSeq=3` để bù chỉ những tin bị thiếu thay vì tải lại toàn bộ lịch sử; (3) Phân trang cuộn vô hạn (`beforeSeq`) ổn định, không bị nhảy/lặp dòng khi có tin mới đến cùng giây.

3. **Tại sao server đã có bảng `message_idempotency_keys` chống trùng theo `clientMessageId` rồi, mà cả Gateway lẫn Client (`ChannelReorderBuffer`) vẫn phải tự khử trùng và sắp xếp theo `seq`?**
   - *Gợi ý trả lời:* `message_idempotency_keys` chỉ đảm bảo **một lần ghi vào DB & một dòng `outbox_events`**. Trên đường truyền **từ Outbox Relay -> Redis -> Gateway -> Client** vẫn theo mô hình *at-least-once*: nhiều Relay hoặc sự cố reconnect có thể phát lặp cùng `(channelId, seq)`, và quá trình bù `afterSeq` có thể chồng lên frame realtime đang về khiến thứ tự đến bị đảo (`seq = 5` đến trước `seq = 4`).

4. **Vì sao không đặt thẳng `UNIQUE (workspace_id, channel_id, sender_id, client_message_id)` lên bảng `messages` mà phải tạo thêm bảng `message_idempotency_keys`?**
   - *Gợi ý trả lời:* Bảng `messages` phân vùng theo tháng (`PARTITION BY RANGE (created_at)`). PostgreSQL quy định mọi ràng buộc `PRIMARY KEY` / `UNIQUE` trên bảng partitioned bắt buộc phải bao gồm partition key (`created_at`), nếu cố đưa vào thì một retry sau giao thừa tháng sẽ sinh ra `created_at` ở partition mới và vẫn lọt trùng. Tách bảng `message_idempotency_keys` (không phân vùng theo tháng, có `FORCE RLS`) giải quyết triệt để vấn đề này.

5. **Tại sao trong `outbox_events.payload` không chứa nội dung tin nhắn `content`, và làm sao Gateway vẫn gửi đủ `content` về cho Client?**
   - *Gợi ý trả lời:* Để giữ chặt nguyên tắc **Least Privilege**: `worker_system_user` không được phép đọc dữ liệu hội thoại người dùng ở cả bảng `messages` lẫn `outbox_events`. Worker chỉ đẩy tín hiệu mỏng `{ channelId, messageId, seq }` lên Redis; Gateway khi có ít nhất 1 client đang mở kênh đó mới gọi endpoint nội bộ của API (qua `app_rls_user` + `withTenantTx`) để hydrate `ChatMessageItem`.

6. **Khi một kênh tăng từ `50` lên `5.000` thành viên, chi phí ghi một tin nhắn thay đổi thế nào và vì sao?**
   - *Gợi ý trả lời:* Theo kết quả đo thật trong `run-benchmark-gd3a.ts`, số câu lệnh SQL mỗi tin giữ nguyên **hằng số `9` câu (`O(1)`)** ở cả `50`, `500`, và `5.000` thành viên (p95 gửi→nhận realtime đạt ~`18–24 ms`), vì transaction chỉ `SELECT` đúng 1 dòng của chính `sender_id` trong `channel_members` theo khoá chính `(workspace_id, channel_id, user_id)` và cập nhật 1 dòng `channel_sequences`, hoàn toàn không duyệt `5.000` thành viên hay tạo `5.000` hàng đọc/chưa đọc.

7. **Điều gì xảy ra với độ trễ và độ tin cậy nếu tín hiệu Redis `outbox:wakeup` bị rớt đúng lúc API vừa `COMMIT`?**
   - *Gợi ý trả lời:* Không mất tin nào: `startOutboxRelayLoop` có timer polling dự phòng mỗi `75 ms` quét lại `outbox_events WHERE status = 'PENDING' FOR UPDATE SKIP LOCKED`, nên tin nhắn vẫn được phát lên Redis sau chậm nhất vài chục mili-giây (`Mode 1`, `ADR-0006`).

8. **Khi một thành viên bị gỡ khỏi kênh `PRIVATE` (`DELETE /members/:userId`) trong khi tab trình duyệt của họ vẫn đang mở kết nối WebSocket với JWT còn hạn 10 phút, làm sao hệ thống chặn cả tin realtime lẫn lịch sử mới?**
   - *Gợi ý trả lời:* API xoá dòng trong `channel_members` (và `guest_resource_grants` nếu có), đồng thời phát `ctrl:revoke` (`CHANNEL_ACCESS_REVOKED`) lên kênh điều khiển `ws:{wsId}:ctrl`. Gateway ngay lập tức xoá `channelId` khỏi tập `subscribedChannels` của mọi socket thuộc user đó nên không đẩy thêm bất kỳ `chat.message` mới nào; đồng thời endpoint `GET /messages` luôn kiểm tra `channel_members` trong DB nên mọi yêu cầu đọc lịch sử hoặc gọi `afterSeq` sau đó đều bị từ chối `403`/`404`.
