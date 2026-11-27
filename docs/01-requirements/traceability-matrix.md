# Ma trận Truy vết Hai chiều (Traceability Matrix) — MVP Lõi

**Phiên bản:** 1.1.0 (Đồng bộ sau Review độc lập GĐ1 — đủ 29 FR + 8 NFR)  
**Người lập:** `[VAI: Business Analyst]`  
**Liên kết:** [SRS.md](./SRS.md), [mvp-core-stories.md](./user-stories/mvp-core-stories.md)

---

## Bảng Truy vết Yêu cầu ↔ User Story ↔ Test dự kiến

| Mã SRS | Mô tả tóm tắt | User Story ID | ADR liên quan | Test dự kiến (Test ID & Loại) | Trạng thái chạy |
|---|---|---|---|---|---|
| `FR-AUTH-01` | Đăng nhập, Pre-auth Workspace Picker, JWT 15m + Refresh Rotation | `AUTH-001` | `ADR-0007` | `UT-AUTH-01`, `IT-AUTH-01` (reuse detection, workspace switch, lockout) | **CHƯA CHẠY** |
| `FR-AUTH-02` | OIDC Adapter interface (GĐ2) + Mock OIDC mẫu (GĐ6) | `AUTH-003` | `ADR-0007` | `IT-AUTH-02` (PKCE state/nonce callback ở GĐ6) | **CHƯA CHẠY** |
| `FR-AUTH-03`, `04`, `05` | Workspace ≤ 5.000, Link mời, RBAC, Guest 404/403 nhất quán, kick WS | `AUTH-002` | `ADR-0005`, `ADR-0007`, `ADR-0010` | `IT-TENANT-01` (RLS), `IT-RBAC-01` (Guest + `USER_REVOKED`) | **CHƯA CHẠY** |
| `FR-AUTH-06` | Audit log bất biến | `AUTH-001`, `002`, `WIKI-003` | `ADR-0010` | `IT-AUDIT-01` (Append-only & security event coverage) | **CHƯA CHẠY** |
| `FR-CHAT-01` | Joined vs Browse Public, Private/DM, limit ~5.000 | `CHAT-001` | `ADR-0005`, `ADR-0010`, `ADR-0011` | `IT-CHAT-01` (Joined/Browse + Private ACL + limit) | **CHƯA CHẠY** |
| `FR-CHAT-02`, `03` | WS Ticket, Origin check, Store-first, Outbox Relay, `last_seq` heartbeat, catch-up | `CHAT-002` | `ADR-0001`, `ADR-0006`, `ADR-0007`, `ADR-0011` | `IT-CHAT-02`, `E2E-CHAT-1000` (Kill GW sau commit + 1.000 tin) | **CHƯA CHẠY** |
| `FR-CHAT-04` | Thread, Mention (`@channel` >300 limit), Reaction, Edit/Delete tombstone | `CHAT-003` | `ADR-0006`, `ADR-0011` | `UT-CHAT-03`, `IT-CHAT-03` | **CHƯA CHẠY** |
| `FR-CHAT-05`, `06` | Presence (>300 pull), Lazy Unread Joined Channels, Scroll | `CHAT-004` | `ADR-0006`, `ADR-0011` | `IT-CHAT-04` (O(1) query check, monotonic cursor, tombstone unread) | **CHƯA CHẠY** |
| `FR-CHAT-07` | Đính kèm tệp vào Chat | `CHAT-003`, `BASE-001` | — | `IT-CHAT-05` | **CHƯA CHẠY** |
| `FR-DOC-01`, `02` | TipTap + Yjs multi-GW, Debounced batching, Server ACL + `DOC_ROLE_CHANGED` | `DOC-001` | `ADR-0004`, `ADR-0010` | `IT-DOC-01` (`VIEWER` blocked, `DOC_ROLE_CHANGED`), `E2E-DOC-01` | **CHƯA CHẠY** |
| `FR-DOC-03`, `04`, `05` | Comment MIT, Safe Compaction (advisory lock + `merged_ids`), Named Version, Offline | `DOC-002` | `ADR-0004` | `IT-DOC-02` (5 client + 2 GW hội tụ), `IT-DOC-03` (Compaction race test) | **CHƯA CHẠY** |
| `FR-WIKI-01`, `02`, `06` | Space, Cây trang, Xem snapshot cũ & Khôi phục, Backlinks ACL | `WIKI-001` | `ADR-0005`, `ADR-0010` | `IT-WIKI-01` (Restore + Backlinks Guest zero-leak) | **CHƯA CHẠY** |
| `FR-WIKI-03`, `04`, `05` | Owner bắt buộc, Live-editing, Verify/Stale job, Archive, Chuyển Owner | `WIKI-002`, `003` | `ADR-0002`, `ADR-0010` | `IT-WIKI-02` (Stale job + notif), `IT-WIKI-03` (Owner transfer) | **CHƯA CHẠY** |
| `FR-SRCH-01`, `02` | Tìm tin nhắn/wiki/thành viên (non-Guest), không dấu `đ→d`, fuzzy, highlight | `SRCH-001` | `ADR-0003`, `ADR-0010` | `IT-SRCH-01` (`đ→d`, typo, archive filter, Guest directory hidden) | **CHƯA CHẠY** |
| `FR-SRCH-03` | Fail-closed live ACL, post-check & ẩn `total_hits` thô | `SRCH-002` | `ADR-0003`, `ADR-0010` | `SEC-SRCH-01`, `IT-SRCH-02` (Public→Private at `T0`, query at `T0+50ms`: 0 hit & 0 total leak) | **CHƯA CHẠY** |
| `FR-BASE-01`, `02` | MinIO Pre-signed POST + magic bytes `complete` + XSS Sanitization & CSP | `BASE-001` | `ADR-0004` | `IT-FILE-01` (Fake PNG/HTML blocked), `UT-XSS-01` (Sanitizer & URI check) | **CHƯA CHẠY** |
| `NFR-01`..`08` | Độ trễ, 1.000 tin, O(1) kênh 5k, CRDT hội tụ, RLS CI check, Game Day | Toàn bộ | `ADR-0001..0011` | `CI-RLS-CHECK`, `SPIKE-01..03`, `LOAD-01..02`, `GAME-DAY-01` | **CHƯA CHẠY** |
