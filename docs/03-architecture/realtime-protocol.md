# Giao thức Realtime (WebSocket Protocol) — NexusHub

**Phiên bản:** 1.2.0 (Cập nhật sau thực nghiệm `SPIKE-01` & `SPIKE-02`)  
**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [c4-component-gateway.md](./c4-component-gateway.md), [ADR-0004](./adr/ADR-0004-crdt-yjs-vs-ot-and-tiptap-mit.md), [ADR-0006](./adr/ADR-0006-chat-reliability-and-fanout.md), [ADR-0007](./adr/ADR-0007-auth-session-ws-ticket-and-db-tooling.md), [ADR-0011](./adr/ADR-0011-channel-sequence-and-unread-accounting.md)

---

## 1. Hai Endpoint WebSocket Chuẩn Duy nhất

| Endpoint | Định dạng Frame | Mục đích |
|---|---|---|
| `WSS /ws/chat?ticket=<one_time_ticket>` | JSON UTF-8 | Chat events (`chat.send`, `chat.ack`, `chat.message`, `chat.typing`, `presence.*`, `auth.refresh`, `ws.heartbeat`, `ctrl:revoke`, `ws.reconnect_hint`) |
| `WSS /ws/docs/:docId?ticket=<one_time_ticket>` | Binary (`y-protocols`) | Đồng bộ Yjs CRDT (`sync step 1/2`, `update`) + `awareness` |

- **Hằng số ngưỡng kênh lớn thống nhất:** `LARGE_CHANNEL_THRESHOLD = 300` thành viên.

---

## 2. Xác thực qua One-Time WS Ticket, Origin Check & Vòng đời Token

1. **WS Ticket một lần:** Client gọi `POST /api/v1/ws-ticket` (Bearer Access Token) lấy random ticket TTL **30 giây** trên Redis; Gateway kiểm tra **`Origin`** header lúc Upgrade và tiêu thụ ticket bằng **`GETDEL`**.
2. **Đệm frame sớm (`earlyQueue`):** Tại `wss.on("connection")`, Gateway **bắt buộc gắn handler đệm các frame đến sớm ngay lập tức** trước khi chạy các tác vụ `await` kiểm tra ticket/ACL hoặc nạp room (tránh rớt frame đầu tiên của client như đã phát hiện ở `SPIKE-02`).
3. **Làm mới Token (`auth.refresh` & `tokenExp`):** Theo dõi `tokenExp` + 60s grace period; client gửi `auth.refresh` trước khi JWT 15 phút hết hạn.
4. **Thu hồi quyền (`ctrl:revoke`):** Hỗ trợ 3 loại `USER_REVOKED`, `CHANNEL_ACCESS_REVOKED`, `DOC_ROLE_CHANGED`.

---

## 3. Envelope & Sự kiện `/ws/chat` (Mode 1 + Khử trùng + Reorder Buffer)

```json
{
  "v": 1,
  "type": "chat.send",
  "id": "01936c8e-7b1a-7000-8000-000000000001",
  "ts": "2026-11-27T08:15:00.123Z",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "payload": {}
}
```

| Hướng | `type` | Hành vi & Quy tắc bắt buộc |
|---|---|---|
| C → S | `chat.send` | Gateway gọi `POST /internal/v1/chat/messages` → nhận `{ messageId, seq, status }` → trả `chat.ack`. Gateway không tự phát Pub/Sub. |
| S → C | `chat.ack` | Nếu `status = "DUPLICATE"`, trả lại `seq` cũ, không tạo outbox và **không phát lại Pub/Sub**. |
| S → C | `chat.message` | Phát bởi **Outbox Relay Worker** (`outbox:wakeup` + polling dự phòng). **Gateway khử trùng theo `(channelId, seq)`** trước khi gửi xuống socket. **Client PHẢI duy trì bộ đệm sắp xếp theo `seq`** (reorder buffer), khử trùng theo `(channelId, seq)` và tự gọi `after_seq` nếu thấy lỗ hổng `seq`. |
| S → C | `ws.heartbeat` | Chu kỳ **25 giây** kèm `channelSeqs` (`last_seq` của các kênh đang mở). Lưu ý: tin mất âm thầm ở kênh im ắng có thể được phát hiện chậm tới **25 giây**; ngược lại khi Gateway chết, client reconnect ngay (backoff + jitter) và bù `after_seq` lập tức. |
| S → C | `ws.reconnect_hint` | Gửi khi Gateway nhận `SIGTERM` để client chủ động reconnect mượt. |

---

## 4. Đồng bộ Yjs Multi-Gateway & Ghi theo Lô (`/ws/docs/:docId`)

1. **Khởi tạo Room An toàn qua nhiều Gateway (từ `SPIKE-02`):**
   - Dùng **`loadingRooms` promise deduplication** để các kết nối đồng thời tới cùng `docId` chờ chung một tác vụ load room.
   - Gateway **subscribe Redis Pub/Sub `ws:{wsId}:doc:{docId}` TRƯỚC khi gọi API đọc snapshot/tail updates từ PostgreSQL**, sau đó phát ngay **`gw_sync_step1`** (state vector hiện tại) lên Redis để mọi Gateway khác đang giữ updates chưa flush DB phản hồi bù phần chênh lệch.
   - Kết hợp sticky routing theo `docId` ở reverse proxy để giảm thiểu phân mảnh room.
2. **Ghi PostgreSQL theo Lô / Debounce (`400 ms`):**
   - Gateway gom updates bằng `Y.mergeUpdates` và flush qua API mỗi **400 ms** (hoặc 50 updates / 256 KB / đóng room / `SIGTERM`).
   - **Đánh đổi độ bền:** **Tối đa ~400 ms chỉnh sửa có thể mất nếu gateway chết VÀ client không quay lại** (nếu client còn sống hoặc quay lại với `y-indexeddb`, `SyncStep1/2` khôi phục 100%).

---

## 5. Backpressure & Rate Limiting
- **Outbound Queue Cap:** 256 frames (hoặc 1 MB) → ngắt `4009 SLOW_CONSUMER`.
- **Rate Limiting:** `chat.send` max 10 tin / 5s / user / kênh; `@channel` trên kênh > 300 thành viên: chỉ role được phép + cooldown 5 phút/kênh.
