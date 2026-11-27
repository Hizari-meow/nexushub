# Kiến trúc Sơ bộ (Đã đồng bộ MVP Lõi) — NexusHub

**Phiên bản:** 0.3.0 (Đồng bộ sau Review độc lập GĐ1 — giữ làm tài liệu tham chiếu tổng quan; chi tiết chuẩn nằm ở C4 & ADRs)  
**Người lập:** `[VAI: Solution Architect]`  
**Liên kết:** [PRD.md](../00-vision/PRD.md), [c4-container.md](./c4-container.md), [risk-register.md](../08-project/risk-register.md)

---

## 1. Nguyên tắc Kiến trúc Cốt lõi

1. **NestJS Modular Monolith (MVP Lõi) + Realtime Gateway tách tiến trình:**  
   API nghiệp vụ chạy trong 1 tiến trình NestJS chia module ranh giới cứng (`identity-workspace`, `chat`, `collab-docs`, `wiki`, `search`, `files-lite`, `audit-lite`). Các module mở rộng của Đợt 2 (`tasks`, `notifications` nâng cao, `files` nâng cao, `governance` đầy đủ) chỉ ghép vào sau khi MVP Lõi xanh.
2. **Store-First + Outbox Relay (`F-01`):**  
   Gateway gọi Internal API lưu PostgreSQL trước; **Outbox Relay Worker** đọc `outbox_events` (`SKIP LOCKED`) phát sự kiện `at-least-once` lên Redis Pub/Sub và Redis Streams; client khử trùng theo `(channelId, seq)`.
3. **Cô lập Multi-tenant 2 lớp (`F-02`):**  
   `app_rls_user` dùng `SET LOCAL app.workspace_id` + `FORCE ROW LEVEL SECURITY` trên mọi bảng nghiệp vụ; `worker_system_user` có kiểm soát cho Outbox Relay & Auth lookup.

---

## 2. Phân rã Module MVP Lõi (Đợt 1) vs Đợt 2

| # | Module | Phạm vi | Giai đoạn |
|---|---|---|---|
| 1 | `identity-workspace` | Email/Pass, Pre-auth Workspace Picker, Refresh Rotation, RBAC, Guest, OIDC Adapter interface (Mock OIDC ở GĐ6) | **MVP Lõi** |
| 2 | `chat` | Joined vs Browse Public, Private/DM, Store-first + `seq` + idempotency, Thread, Reaction, Mention, Lazy Unread | **MVP Lõi** |
| 3 | `collab-docs` | TipTap MIT + Yjs, Multi-GW routing, Debounced batching, Safe compaction (`advisory lock` + `merged_ids`), Custom Comment Mark | **MVP Lõi** |
| 4 | `wiki` | Space, Cây trang, Live-editing (`PUBLISHED` vs `DRAFT`), Snapshot xem/khôi phục, Owner, Verify/Stale, Archive, Backlinks lọc ACL | **MVP Lõi** |
| 5 | `search` | Meilisearch indexer (Outbox + version check), không dấu `đ→d`/fuzzy, Live DB scope + post-check (không lộ `total_hits` thô), Member search | **MVP Lõi** |
| 6-lite | `files-lite` & `audit-lite` | MinIO Pre-signed POST + magic bytes `complete`, Sanitize XSS, Audit log append-only & In-app Wiki Stale alerts | **MVP Lõi** |
| 6–9 | `tasks`, `notifications-adv`, `files-adv`, `governance-full` | Kanban, Digest/Push/Webhook/Bot, Preview/AV/Quota, Retention/Export/Analytics, Wiki Templates & Visual Diff | **Đợt 2 (GĐ7)** |

---

## 3. Hằng số & Chuẩn Thống nhất Toàn Hệ thống (`F-13`)

- **`LARGE_CHANNEL_THRESHOLD = 300`** (thành viên): Kênh > 300 thành viên dùng pull presence (`POST /presence/query`) và giới hạn quyền/cooldown `@channel`.
- **WebSocket Endpoints chuẩn duy nhất:** `WSS /ws/chat` (JSON) và `WSS /ws/docs/:docId` (Yjs Binary), xác thực bằng **One-time WS Ticket** + kiểm tra `Origin` + `auth.refresh`.
