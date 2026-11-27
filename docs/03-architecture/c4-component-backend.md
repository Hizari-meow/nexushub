# C4 Level 3: Component Diagram — NestJS Modular Monolith API & Workers

**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [c4-container.md](./c4-container.md), [ADR-0001](./adr/ADR-0001-modular-monolith-and-gateway.md)

---

```mermaid
flowchart TB
  subgraph SharedKernel["Shared Infrastructure & Cross-cutting"]
    TenantCtx["TenantContextInterceptor\n(AsyncLocalStorage + Drizzle Tx SET LOCAL app.workspace_id)"]
    AuthGuard["JwtAuthGuard + PolicyGuard\n(ADR-0010 Unified ACL + Pre-auth Guard)"]
    OutboxSvc["TransactionalOutboxService\n(Ghi outbox_events cùng DB tx)"]
    ObsMod["ObservabilityModule (Pino + OTel + Prom)"]
  end

  subgraph Modules["NestJS Modular Monolith (MVP Lõi - Ranh giới cứng)"]
    M1["Identity & Workspace Module\n(Auth, Workspace Picker, WS Ticket, RBAC, Guest, OIDC Interface)"]
    M2["Chat Module\n(Joined/Browse Channels, Store-first Msg, Sequence, ReadCursor)"]
    M3["Collab-Docs Module\n(Docs, Yjs Debounced Batch Updates, Advisory Lock Snapshots, Comments)"]
    M4["Wiki Module\n(Spaces, Live-editing Pages, Owner, Verify/Stale, Archive, Backlinks ACL)"]
    M5["Search Module\n(Query Builder, Live PG Scope + Post-check, Indexer)"]
    M8["Files-Lite Module\n(Pre-signed POST Policy + complete Magic Bytes Check)"]
    M9["Audit-Lite & In-App Notif Module\n(Append-only Audit Log + Wiki Stale Alerts)"]
  end

  subgraph Facades["Public Module Facades / Ports"]
    AclPort["AuthorizationFacade\n(canAccess / getEffectiveReadScopes / filterBacklinks)"]
    AuditPort["AuditFacade\n(recordSecurityEvent)"]
  end

  M1 -->|"Exposes"| AclPort
  M9 -->|"Exposes"| AuditPort

  M2 -.->|"Calls Interface"| AclPort
  M3 -.->|"Calls Interface"| AclPort
  M4 -.->|"Calls Interface"| AclPort
  M5 -.->|"Calls Interface"| AclPort
  M8 -.->|"Calls Interface"| AclPort

  M1 --> OutboxSvc
  M2 --> OutboxSvc
  M3 --> OutboxSvc
  M4 --> OutboxSvc
```

## Quy tắc Ranh giới Module & DB Roles (`F-02`)
1. Mỗi module chỉ export `*.facade.ts` + `*.events.ts`; cấm import chéo `infrastructure/` của module khác (kiểm tra bằng ESLint boundary rules ở GĐ2).
2. API HTTP xử lý dưới DB role **`app_rls_user`** (ép `FORCE ROW LEVEL SECURITY` qua `SET LOCAL app.workspace_id`).
3. Background Workers & Pre-auth login lookup chạy qua repository hệ thống tách riêng dùng **`worker_system_user`** (có kiểm soát và audit).
