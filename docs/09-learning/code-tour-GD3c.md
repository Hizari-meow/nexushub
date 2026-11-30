# Code Tour GĐ3c: Kênh Lớn (> 300 Thành viên), Pull Presence, Backpressure & Thứ tự Mutation

**Mục tiêu tài liệu:** Giúp lập trình viên mới (hoặc chính tác giả sau 6 tháng) nắm chắc cơ chế fan-out `O(active)` của kênh lớn 5.000 thành viên, chống ghi đè cache 5 s, fallback rate limit khi Redis lỗi, và backpressure WebSocket trên NexusHub.

---

## 1. Luồng Fan-out Kênh Lớn & Pull Presence (`O(1)` SQL, `O(active)` Socket)

```mermaid
flowchart LR
  Sender["Người gửi HTTP POST"] -->|"1. Rate limit Redis hoặc In-Memory fallback"| RL["RateLimitService.consumeFixedWindow"]
  RL -->|"2. withTenantTx (app_rls_user + FORCE RLS)"| PG[("PG 16: single-CTE + trigger member_count")]
  PG -->|"COMMIT + outbox:wakeup"| Relay["Worker processOutboxBatch"]
  Relay -->|"Publish ws:{wsId}:ch:{chId}:events"| Redis[("Redis 7 Pub/Sub")]
  Redis -->|"Chỉ GW nào có >= 1 viewer đang mở kênh"| GW["Gateway addChannelSubscription / getChannelTargets"]
  GW -->|"Hydrate coalesced + Lua epoch check"| Batch["fetchBatchAndCacheSafely"]
  Batch -->|"Kiểm tra bufferedAmount & pendingSendCount"| BP["sendSocketEnvelope (ngắt 4008 SLOW_CONSUMER nếu nghẽn)"]
  BP -->|"Push chat.message"| FastClients["Clients khoẻ đang mở kênh"]
  ClientPull["Client mở kênh > 300 TV"] -->|"Không nhận presence.update push; kéo khi cần"| Pull["GET .../presence hoặc WS presence.pull"]
```

---

## 2. 7 Hàm / Thành phần Trọng tâm Cần Đọc Trước Khi Sửa Code

1. **`ChatService.checkChannelAccessInternal`** — [chat.service.ts](../../apps/api/src/chat/chat.service.ts#L847)
   - Truy vấn quyền thành viên kèm `channels.member_count` (được trigger statement-level `trg_channel_members_count_*` trong `0013_channel_member_counts.sql` tự động duy trì) để trả về `isLargeChannel = memberCount > LARGE_CHANNEL_THRESHOLD (300)` và `presenceMode = "pull" | "push"` trong **1 câu SQL duy nhất**.
2. **`ChatService.getChannelPresencePull`** — [chat.service.ts](../../apps/api/src/chat/chat.service.ts#L908)
   - Endpoint pull presence (`GET /api/v1/workspaces/:wsId/channels/:chId/presence`): kiểm tra quyền `O(1)`, dọn phần tử hết hạn trên Redis ZSET `presence:ch:{channelId}`, trả về `onlineCount` (`ZCARD`) và tối đa `50` `sampleUserIds` (`ZRANGE 0 49`) mà **không** quét toàn bộ danh sách thành viên.
3. **`processOutboxBatch`** — [outbox-relay.ts](../../apps/worker/src/outbox-relay.ts#L21)
   - Định tuyến sự kiện `aggregate_type = 'channel'` vào topic hẹp theo từng kênh `ws:{workspaceId}:ch:{channelId}:events` thay vì dội toàn workspace.
4. **`addChannelSubscription` & `schedulePresencePushBroadcast`** — [gateway-server.ts](../../apps/gateway/src/gateway-server.ts#L639)
   - Subscribe Redis topic `ws:{wsId}:ch:{chId}:events` **chỉ tại thời điểm `0 -> 1`** (có viewer cục bộ đầu tiên mở kênh) và **unsubscribe ở `1 -> 0`**. Nếu kênh `<= 300` thành viên (`push`), dùng debounce `350 ms`; nếu kênh `> 300` (`pull`), tuyệt đối không đẩy `presence.update`.
5. **`sendSocketEnvelope`** — [gateway-server.ts](../../apps/gateway/src/gateway-server.ts#L533)
   - Áp dụng backpressure trên từng socket: kiểm tra `ws.bufferedAmount > maxBufferedBytes` hoặc `(bufferedAmount > 0 && pendingSendCount >= maxPendingFrames)`. Nếu client bị nghẽn TCP, gỡ đăng ký ngay lập tức, ngắt `4008 SLOW_CONSUMER` (+ `terminate()` an toàn sau 100 ms) để không làm tắc vòng lặp phát cho các client khoẻ.
6. **`fetchBatchAndCacheSafely`** — [gateway-server.ts](../../apps/gateway/src/gateway-server.ts#L257)
   - Kết hợp invalidation epoch Redis (`inv:msg:{wsId}:{chId}:{seq}`) và Lua script nguyên tử `LUA_CONDITIONAL_CACHE_PUT` để đảm bảo một request hydrate cũ đang bay trên mạng không thể ghi đè bản `edit` mới hơn hoặc làm sống lại tin `deletedAt != null` vào cache 5 s.
7. **`ChannelReorderBuffer.mergeIncoming` & `RateLimitService.consumeFixedWindow`** — [chat-buffer.ts](../../packages/shared/src/chat-buffer.ts#L155), [rate-limit.service.ts](../../apps/api/src/auth/rate-limit.service.ts#L205)
   - Client giữ bất biến đơn điệu theo `editVersion`, `reactionVersion` và quy tắc **delete-wins** khi 2 relay giao sự kiện lệch thứ tự; Backend tự hạ xuống bộ đếm bộ nhớ cục bộ có trần `10.000` khoá (siết 50% ngưỡng) khi Redis mất kết nối thay vì ném `500`.

---

## 3. 8 Câu hỏi Tự kiểm tra Kiến thức (Self-Test Q&A)

1. **Tại sao kênh lớn (`> LARGE_CHANNEL_THRESHOLD = 300`) phải chuyển presence sang chế độ kéo (`pull`) thay vì đẩy realtime (`push` + debounce) như kênh nhỏ?**
   - *Trả lời:* Khi có `5.000` thành viên cùng online, chỉ cần `50` người đóng/mở tab hoặc gia hạn heartbeat trong vài giây, ngay cả khi debounce `350 ms`, mỗi lần broadcast push danh sách online sẽ phát `5.000` khung WebSocket cho hàng trăm trạng thái thừa (fan-out `O(N^2)` chiếm băng thông và CPU Gateway). Chế độ **pull** chỉ lưu heartbeat ZSET trên Redis và trả tối đa 50 mẫu khi client thực sự mở panel/kéo API (`7,97 ms` p95 ở `1.000` WS), giữ chi phí fan-out ổn định bằng `0`.

2. **Tại sao Gateway tuyệt đối KHÔNG được lặp qua danh sách thành viên (`channel_members` trong DB hay mảng userId) khi broadcast một tin nhắn mới?**
   - *Trả lời:* Nếu một kênh có `5.000` thành viên nhưng thực tế chỉ `30` người đang mở tab xem kênh đó trên Gateway, việc truy vấn hoặc lặp `5.000` userId cho mỗi tin nhắn sẽ vi phạm `O(1)` DB của `NFR-03` và tiêu tốn CPU/RAM theo cỡ kênh `O(N_members)`. Gateway chỉ quản lý `channelSubscribers: Map<string, Set<Socket>>` chứa các socket thực sự đang subscribe (`channel.subscribe`) trên kênh đó — độ phức tạp chỉ tỷ lệ với số socket **đang xem** (`O(active)`), còn người không mở kênh sẽ tự đọc badge qua `read_cursors` / `unread-summary`.

3. **Cơ chế `0 -> 1` và `1 -> 0` khi Gateway subscribe topic Redis `ws:{wsId}:ch:{chId}:events` giải quyết vấn đề gì trong cụm nhiều Gateway?**
   - *Trả lời:* Thay vì mọi Gateway nhận toàn bộ sự kiện của cả workspace rồi mới lọc và vứt bỏ ở tầng Node.js, mỗi Gateway chỉ nghe đúng các kênh mà hiện tại ít nhất 1 client kết nối vào chính Gateway đó đang mở (`channelSubscribers.get(key).size` chuyển từ `0 -> 1` thì `SUBSCRIBE`, từ `1 -> 0` thì `UNSUBSCRIBE`). Nhờ vậy lưu lượng Pub/Sub vào mỗi pod Gateway tỷ lệ với nhu cầu thực tế của client gắn trên pod đó.

4. **Vì sao trong `sendSocketEnvelope` ta kiểm tra `(buffered > 0 && pendingSendCount >= maxPendingFrames)` chứ KHÔNG chỉ kiểm tra `pendingSendCount >= maxPendingFrames` đơn thuần?**
   - *Trả lời:* Trong thư viện `ws` trên Node.js, callback của `ws.send(frame, cb)` chạy bất đồng bộ sau tick ghi socket. Nếu một batch hydrate `15 ms` giao `20` tin nhắn cùng lúc trong vòng lặp đồng bộ cho một client **hoàn toàn khoẻ mạnh**, `pendingSendCount` sẽ tạm thời đạt `20` trong tích tắc dù `ws.bufferedAmount` bằng `0` (OS nhận gọn vào socket). Điều kiện `buffered > maxBufferedBytes || (buffered > 0 && ...)` đảm bảo chỉ ngắt `4008 SLOW_CONSUMER` khi bộ đệm ghi thực sự bị ùn tắc từ phía socket chậm, tránh đá nhầm client khoẻ (lỗi thật từng gặp khi viết bài test GĐ3c).

5. **Khi một client chậm bị ngắt bằng `ws.close(4008, "SLOW_CONSUMER")`, tại sao Gateway vẫn phải gọi `ws.terminate()` sau 100 ms?**
   - *Trả lời:* Một socket bị tắc nghẽn nặng hoặc nửa-đóng (peer treo không đọc TCP ACK) có thể không bao giờ hoàn thành bắt tay WebSocket Close frame (còn kẹt ở trạng thái `CLOSING`). Gỡ socket khỏi `channelSubscribers` ngay lập tức + gọi `terminate()` sau `100 ms` đảm bảo giải phóng file descriptor và bộ nhớ đệm Node.js dứt điểm.

6. **Nếu một request hydrate `batch-range` bị nghẽn mạng trả chậm sau khi tin vừa bị `editMessage` hoặc `deleteMessage`, Gateway ngăn cache 5 s bị "nhiễm bản cũ" như thế nào?**
   - *Trả lời:* Trước khi đọc/publish event đột biến, `bumpCacheInvalidation` tăng khoá epoch `inv:msg:{wsId}:{chId}:{seq}` trên Redis (kèm ghi vào `deletedCacheKeys` cục bộ nếu là xoá). Khi `fetchBatchAndCacheSafely` mang kết quả cũ về: (1) bỏ qua cache nếu là `deletedAt != null` hoặc epoch cục bộ đã đổi trong thời gian bay; (2) ghi vào Redis qua `LUA_CONDITIONAL_CACHE_PUT` chỉ ghi khi `invKey` hiện tại khớp với snapshot epoch trước lúc gọi API (`epochBefore`). Lưu ý vẫn trả `fetched.set(seq, item)` cho `fanoutBufferedSeqs` để người xem mới không bị rơi sự kiện `chat.message` gốc (lỗi race thật từng gặp khi chạy 50 vòng song song).

7. **Khi Redis đột ngột mất kết nối (`ECONNREFUSED`), `RateLimitService` hành xử khác nhau thế nào và làm sao tránh tấn công tràn RAM trên API pod?**
   - *Trả lời:* Thay vì ném `500`, các endpoint tương tác sống còn (`POST /auth/login`, `POST .../messages`) chuyển sang bộ đếm bộ nhớ cục bộ (`fallbackStore`) với ngưỡng **siết chặt một nửa** (`IP: 20 -> 10`, chat: `max -> floor(max/2)`) và giữ nguyên cooldown luỹ tiến `(emailHash, ip)`. Để ngăn attacker giả mạo triệu key làm OOM heap trong thời gian Redis sập, `fallbackStore` gắn trần cứng `MAX_FALLBACK_KEYS = 10.000` kèm quét TTL hết hạn và FIFO eviction.

8. **Trong bài đo tải thật đa mốc `100 → 1.000` WS trên kênh 5.000 thành viên, điểm nghẽn xuất hiện ở đâu và tại sao `500 WS` đạt chuẩn trong khi `1.000 WS` vượt ngưỡng 300 ms?**
   - *Trả lời:* Tại `500 WS` đạt `100%` gói, WS E2E `p95 = 174,32 ms`; tại `800 WS` đạt `p95 = 243,78 ms`. Tới **`1.000 WS`**, `p95` vượt lên **`328,08 ms`** không phải do RAM (`387,6 MiB`), không phải do `ulimit -n` (`1.048.575`), và không phải DB/Redis (`GET /presence` vẫn `7,97 ms` p95), mà do **bão hoà CPU đơn luồng Event Loop (`94,2%–98,0%`, event-loop p95 lag `40,14 ms`)** khi một tiến trình Node duy nhất tuần tự `JSON.stringify` + `ws.send` cho 1.000 kết nối trên mỗi tin nhắn (`60.000` khung/đợt). Hướng mở rộng ở GĐ6 là scale ngang `≥ 2` node Gateway và tái sử dụng chuỗi frame đã serialize chung cho các kết nối cùng kênh.
