# Backlog Epic — MVP Lõi NexusHub

**Phiên bản:** 1.1.0 (Đồng bộ sau Review độc lập GĐ1)  
**Người lập:** `[VAI: Tech Lead / Scrum Master]`  
**Phạm vi:** Chỉ bao gồm **Đợt 1 — MVP Lõi** (không chia task chi tiết ở GĐ1).  
**Liên kết:** [roadmap.md](../../00-vision/roadmap.md), [mvp-core-stories.md](../../01-requirements/user-stories/mvp-core-stories.md)

---

## Danh sách Epic MVP Lõi

| Epic ID | Tên Epic | Giai đoạn / Sprint dự kiến | Story liên quan | Ước lượng giả định (1 dev + AI) | Mục tiêu Đầu ra (Outcome) |
|---|---|---|---|---|---|
| **EPIC-PLAT** | Nền tảng Kỹ thuật, Drizzle + RLS CI Check & Observability | GĐ2 (Sprint 1) | *(Nền tảng kỹ thuật)* | ~1 tuần | Monorepo (`web`, `api`, `gateway`, `worker`), Docker Compose profiles (`default`, `ha`, `obs`, `dev-tools`), GitHub Actions CI, Drizzle + 2 DB roles + `CI-RLS-CHECK`, OTel/Pino/Prom (`ADR-0007`, `ADR-0009`) |
| **EPIC-AUTH** | Danh tính, Workspace Picker, WS Ticket, RBAC & Guest | GĐ2 (Sprint 1–2) | `AUTH-001`, `AUTH-002` + `AUTH-003` (Interface) | ~1 tuần | Email/Pass + Refresh Rotation + Pre-auth Workspace Picker + WS Ticket (`GETDEL`) + RBAC/Guest + `USER_REVOKED` + Audit log; OIDC Adapter interface |
| **EPIC-CHAT** | Chat Thời gian thực, Outbox Relay & Upload An toàn | GĐ3 (Sprint 2–3) | `CHAT-001..004`, `BASE-001` + `SPIKE-01` | ~2.5 tuần | `SPIKE-01` xanh; Joined vs Browse Public, Outbox Relay Pub/Sub, Heartbeat `last_seq`, Thread/Mention/Reaction, Lazy Unread; nửa sau GĐ3 làm Upload MinIO POST Policy + `complete` magic bytes + XSS Sanitizer |
| **EPIC-DOC** | Soạn thảo Cộng tác TipTap MIT + Yjs Multi-GW | GĐ4 (Sprint 4) | `DOC-001`, `DOC-002` + `SPIKE-02` | ~1.5 tuần | `SPIKE-02` xanh; Yjs 2-GW sync + Debounced 400ms batching + `pg_advisory_xact_lock` safe compaction, Custom MIT Comment Mark, Snapshot xem/khôi phục, Offline IndexedDB |
| **EPIC-WIKI** | Wiki Live-editing & Độ tin cậy Tri thức | GĐ4 (Sprint 4–5) | `WIKI-001`, `WIKI-002`, `WIKI-003` | ~1–1.5 tuần | Space + Cây trang, Live-editing (`PUBLISHED` vs `DRAFT`), xem/khôi phục Snapshot, Owner bắt buộc, Verify/Stale job + In-app alert, Archive, Backlinks lọc ACL, Chuyển giao Owner |
| **EPIC-SRCH** | Tìm kiếm Toàn cục Fail-Closed & Versioned Indexer | GĐ5 (Sprint 5) | `SRCH-001`, `SRCH-002` + `SPIKE-03` | ~1–1.5 tuần | `SPIKE-03` xanh; Outbox `SKIP LOCKED` + version-checked indexer, không dấu `đ→d`/fuzzy + highlight, Live PG scope + post-check (no raw `total_hits`), Member search ACL |
| **EPIC-REL** | Độ tin cậy, Mock OIDC, Test tải k6, Game Day & Release v1.0-core | GĐ6 (Sprint 6) | `AUTH-003` (Mock OIDC) + `NFR-01..08` | ~1.5–2 tuần | Hoàn thiện Mock OIDC mẫu (tuỳ chọn), E2E Playwright, k6 load test report thật kèm spec máy, Game Day + Postmortem, Threat Model, SLO/Runbooks, README & Release v1.0-core |

---

## Backlog Giai đoạn Mở rộng (Đợt 2 — GĐ7, đóng băng tới khi `EPIC-REL` xanh)
- `EPIC-WIKI-ADV`: Wiki Templates & Visual Diff giữa 2 phiên bản.
- `EPIC-TASK`: Quản lý công việc (Dự án, Kanban, Task ↔ Wiki ↔ Chat).
- `EPIC-NOTIF`: Thông báo nâng cao (Email digest, Web Push, Webhook, Bot Token + Scope).
- `EPIC-FILES`: Xem trước đa định dạng, Virus Scan adapter ngoài, Hạn mức dung lượng.
- `EPIC-GOV`: Retention job, Data Export, Usage Dashboard, Bulk member management.
