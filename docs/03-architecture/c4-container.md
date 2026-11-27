# C4 Level 2: Container Diagram — NexusHub (MVP Lõi)

**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [c4-context.md](./c4-context.md), [c4-component-backend.md](./c4-component-backend.md), [c4-component-gateway.md](./c4-component-gateway.md)

---

```mermaid
flowchart TB
  Browser["Web Client\nNext.js App Router + Tailwind + shadcn/ui\nTipTap (MIT) + Yjs + IndexedDB Offline"]

  subgraph NexusHub["NexusHub Docker / K8s Boundary"]
    API["NestJS Modular Monolith API\n(TypeScript strict, REST + Internal RPC,\nAuth, Workspace, Chat, Docs, Wiki, Search, Files-lite, Audit-lite)"]
    GW["Realtime Gateway (Tiến trình riêng)\n(/ws/chat JSON & /ws/docs/:docId Binary,\nWS Ticket, Origin Check, Token Refresh, Fan-out, Backpressure)"]
    WORKER["Background Workers (NestJS Worker Process)\n(Outbox Relay -> Pub/Sub & Streams, Search Indexer,\nYjs Safe Compactor, Wiki Stale Checker)"]

    PG[("PostgreSQL 16\napp_rls_user (FORCE RLS) + worker_system_user\nPartitioned Messages + Outbox Table")]
    REDIS[("Redis 7\nWS Tickets, Pub/Sub Topics, Presence TTL,\nRate Limit, Streams (Event Bus)")]
    SEARCH[("Meilisearch\nUnaccent (đ->d) + Fuzzy + ACL Tokens")]
    MINIO[("MinIO (S3-compatible)\nPre-signed POST + Magic-byte Verified Objects")]
    OBS["Observability Stack (Profile phụ)\nOTel Collector + Prometheus + Grafana + Pino JSON"]
  end

  Browser -->|"HTTPS REST (/api/v1/*)"| API
  Browser -->|"WSS (/ws/chat & /ws/docs/:docId)"| GW
  Browser -->|"HTTPS Direct Upload (POST Policy)\n& Download (Content-Disposition: attachment)"| MINIO

  GW -->|"Internal HTTP/RPC (Store-first / Issue-check / Yjs Batch)"| API
  GW <-->|"Redis Pub/Sub (Chat, Doc Sync, ctrl:revoke) + WS Ticket + Presence"| REDIS

  API -->|"SQL (app_rls_user: SET LOCAL + FORCE RLS)"| PG
  API -->|"WS Ticket / Rate Limit / Auth Revoke"| REDIS
  API -->|"ACL-Filtered Search + Live PG Post-check"| SEARCH
  API -->|"Sign POST Policy & Read Header Bytes (complete)"| MINIO

  WORKER -->|"Outbox SKIP LOCKED + Safe Compaction (worker_system_user)"| PG
  WORKER -->|"Publish Chat Fan-out (at-least-once) & ctrl:revoke"| REDIS
  WORKER <-->|"Redis Streams Consumer Group (ADR-0002)"| REDIS
  WORKER -->|"Version-checked Upsert/Delete Docs"| SEARCH

  API -.->|"OTLP Traces & /metrics"| OBS
  GW -.->|"OTLP Traces & /metrics"| OBS
  WORKER -.->|"OTLP Traces & /metrics"| OBS
```

## Ghi chú Quyết định Container (Đã cập nhật sau Review GĐ1)
- **Phát sự kiện Chat (`F-01`):** API ghi `messages` + `outbox_events` trong cùng transaction → trả `chat.ack` về Gateway → **Outbox Relay Worker** phát `chat.message` lên Redis Pub/Sub (`at-least-once`) để các Gateway đẩy tới client.
- **Đường dẫn WS chuẩn duy nhất (`F-13`):** Chỉ dùng `/ws/chat` và `/ws/docs/:docId` (xác thực qua One-time WS Ticket).
- **Truy vấn ACL (`F-03`):** Search API đọc quyền hiệu lực trực tiếp từ PostgreSQL (fail-closed, không phụ thuộc Redis cache stale).
