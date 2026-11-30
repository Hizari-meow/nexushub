# Danh sách Architecture Decision Records (ADR) — NexusHub

**Người quản lý:** `[VAI: Solution Architect]`  
**Quy ước:** Mỗi quyết định kiến trúc quan trọng phải có một file ADR riêng theo mẫu chuẩn, kèm **Decision Brief (Giải thích đơn giản)** trong [decision-briefs.md](../decision-briefs.md).

---

## Danh mục ADR

| Mã ADR | Tiêu đề | Giai đoạn | Trạng thái | Tài liệu |
|---|---|---|---|---|
| **ADR-0001** | Kiến trúc Backend: NestJS Modular Monolith + Realtime Gateway tách tiến trình & Giao thức Gateway ↔ Persistence | GĐ1 | Accepted (v1.1) | [ADR-0001](./ADR-0001-modular-monolith-and-gateway.md) |
| **ADR-0002** | Event Bus & Thiết kế Outbox Relay: Redis Streams vs NATS JetStream vs Apache Kafka | GĐ1 | Accepted (v1.1) | [ADR-0002](./ADR-0002-event-bus-redis-streams-vs-nats-kafka.md) |
| **ADR-0003** | Công cụ Tìm kiếm & Lọc quyền (ACL): Meilisearch vs OpenSearch vs PostgreSQL FTS | GĐ1 | Accepted | [ADR-0003](./ADR-0003-search-engine-meilisearch-vs-opensearch-pgfts.md) |
| **ADR-0004** | Soạn thảo cộng tác: CRDT (Yjs) vs OT, Multi-Gateway & Compaction An toàn | GĐ1 | Accepted (v1.1) | [ADR-0004](./ADR-0004-crdt-yjs-vs-ot-and-tiptap-mit.md) |
| **ADR-0005** | Cô lập Multi-tenant (2 DB Roles + FORCE RLS) & Chiến lược Phân vùng | GĐ1 | Accepted (v1.1) | [ADR-0005](./ADR-0005-multi-tenant-rls-and-partitioning.md) |
| **ADR-0006** | Giao thức Tin cậy Chat Realtime: Outbox Relay Pub/Sub, Heartbeat `last_seq` & Fan-out | GĐ1 | Accepted (v1.1) | [ADR-0006](./ADR-0006-chat-reliability-and-fanout.md) |
| **ADR-0007** | Xác thực, Phiên, Workspace Selection, WS Ticket & Công cụ DB (Drizzle + RLS + Partition) | GĐ1 (cho GĐ2) | Accepted | [ADR-0007](./ADR-0007-auth-session-ws-ticket-and-db-tooling.md) |
| **ADR-0008** | Lưu trữ Tệp & Bảo mật Upload (MinIO Pre-signed POST + Magic-bytes Verification + Virus Scan Adapter) | GĐ3 / Đợt 2 | Planned (cơ bản cho `FR-BASE-01` làm ở cuối GĐ3) | — |
| **ADR-0009** | Chiến lược Observability & Tracing xuyên HTTP ↔ WS ↔ Outbox ↔ Worker | GĐ1 (cho GĐ2) | Accepted | [ADR-0009](./ADR-0009-observability-otel-pino-prometheus.md) |
| **ADR-0010** | Mô hình Phân quyền Thống nhất & Đồng bộ ACL vào Search Index | GĐ1 | Accepted (v1.1) | [ADR-0010](./ADR-0010-unified-authorization-and-search-acl-sync.md) |
| **ADR-0011** | Chuỗi `seq` theo kênh & Tính toán Đọc/Chưa đọc (Joined vs Browse Channels) | GĐ1 → GĐ3b | Accepted (v1.3) | [ADR-0011](./ADR-0011-channel-sequence-and-unread-accounting.md) |
| **ADR-0012** | Chính sách Xoá Mềm Tin Nhắn & Không Rò Rỉ Nội Dung | GĐ3c (Vá GĐ3b) | Accepted | [ADR-0012](./ADR-0012-deleted-message-retention.md) |
| **ADR-0013** | Hành vi Rate Limit Dự phòng Khi Redis Gặp Sự Cố | GĐ3c (Vá GĐ3b) | Accepted | [ADR-0013](./ADR-0013-rate-limit-redis-fallback.md) |
