# C4 Level 3: Component Diagram — Realtime Gateway Process

**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [c4-container.md](./c4-container.md), [realtime-protocol.md](./realtime-protocol.md), [ADR-0006](./adr/ADR-0006-chat-reliability-and-fanout.md)

---

```mermaid
flowchart TB
  Clients["Web Clients (WSS Connections)"]

  subgraph GW["Realtime Gateway Process (Stateless Horizontal Scale)"]
    WsServer["WS Connection Manager\n(Origin Check, WS Ticket GETDEL, Heartbeat + last_seq, auth.refresh)"]
    Backpressure["Backpressure & Rate Guard\n(Per-socket outbound queue cap 256, Token bucket Redis)"]
    Router["Endpoint Dispatcher\n(/ws/chat JSON vs /ws/docs/:docId Binary)"]
    ChatHandler["Chat Handler\n(Forward chat.send -> API Internal RPC;\nClient Seq Dedup; Joined Channel Topics)"]
    YjsHandler["Yjs Room Handler\n(Doc ACL Verify; In-memory Room + Redis Relay;\nDebounced 300-500ms Batch Persist -> API)"]
    PresenceMgr["Presence & Typing Manager\n(Redis TTL + Debounced Batch; Pull mode > 300 members)"]
    TopicSub["Topic Multiplexer & Revoke Listener\n(Subscribe Channel/Doc Topics & ctrl:revoke)"]
    Shutdown["Graceful Shutdown Coordinator\n(SIGTERM -> ws.reconnect_hint, drain)"]
  end

  API["NestJS API (Internal RPC)"]
  REDIS[("Redis Pub/Sub, Tickets & Rate Limit")]

  Clients <--> WsServer
  WsServer --> Backpressure --> Router
  Router --> ChatHandler
  Router --> YjsHandler
  Router --> PresenceMgr

  ChatHandler -->|"Internal HTTP/RPC (Store-first -> Ack)"| API
  YjsHandler -->|"Internal HTTP/RPC (Check ACL & Debounced Batch)"| API
  ChatHandler <--> TopicSub
  YjsHandler <--> TopicSub
  TopicSub <--> REDIS
  PresenceMgr <--> REDIS
```

## Điểm thiết kế trọng tâm của Gateway (Đã chốt sau Review GĐ1)
- **Hai đường dẫn cố định (`F-13`):** Chỉ phục vụ `/ws/chat` (JSON) và `/ws/docs/:docId` (Yjs Binary).
- **Chat Pub/Sub (`F-01`):** Gateway **không** tự phát `chat.message` lên Redis Pub/Sub sau khi gọi API; Gateway chỉ nhận `chat.ack` trả cho người gửi, còn **Outbox Relay Worker** phát `chat.message` lên Redis Pub/Sub để mọi Gateway đẩy xuống client.
- **Yjs Multi-Gateway (`F-05`):** Hỗ trợ sticky routing theo `docId` (khi dùng reverse proxy) **kèm** Redis Pub/Sub relay `ws:{wsId}:doc:{docId}` (trao đổi Sync Step 1/2 & Updates giữa các Gateway) và buffer ghi DB theo lô 300–500 ms.
- **Thu hồi quyền (`F-06`):** `TopicSub` lắng nghe `ctrl:revoke` để thực thi `USER_REVOKED`, `CHANNEL_ACCESS_REVOKED`, và `DOC_ROLE_CHANGED` ngay lập tức.
