# Biên bản Review Cổng Giai đoạn 1 (GĐ1: Yêu cầu & Thiết kế) — NexusHub

**Phiên bản:** 1.1.0 (Cập nhật sau Review độc lập & Khắc phục `F-01`..`F-15`)  
**Ngày:** 2026-11-27  
**Điều phối:** `[VAI: Tech Lead / Scrum Master]`  
**Các vai tham gia:** `[VAI: Business Analyst]`, `[VAI: UX/UI Designer]`, `[VAI: Solution Architect]`, `[VAI: Security Engineer]`, `[VAI: Tech Lead / Scrum Master]`  
**Trạng thái thực thi code/test:** **CHƯA CHẠY** (GĐ1 chỉ làm tài liệu & thiết kế, chưa viết mã nguồn ứng dụng, chưa chạy spike hay test tải).

---

## 1. Kết quả Khắc phục sau Review Độc lập (Tổng hợp từ [review-response-GD1.md](../review-response-GD1.md))

Biên bản v1.0.0 trước đó mắc sai sót tự kiểm kê số FR (`22 FR` trong khi thực tế là `28 FR`, nay tăng lên `29 FR` sau khi bổ sung `FR-BASE-02`) và chấm `Đạt` thiếu chặt chẽ cho `ADR-0001`/`0006` và `NFR-03`. Toàn bộ 15 phát hiện (`F-01`..`F-15`) đã được xử lý:

| Nhóm sửa đổi | Bằng chứng tài liệu đã cập nhật |
|---|---|
| **Outbox Relay Pub/Sub, `DUPLICATE` không phát lại & `last_seq` heartbeat (`F-01`)** | [ADR-0001](../../03-architecture/adr/ADR-0001-modular-monolith-and-gateway.md) §2.2–3, [ADR-0006](../../03-architecture/adr/ADR-0006-chat-reliability-and-fanout.md) §2–3, [realtime-protocol.md](../../03-architecture/realtime-protocol.md) §3.2 |
| **Partitioned FK, 2 DB Roles (`app_rls_user` vs `worker_system_user`) & CI RLS Assertion (`F-02`, `F-15`)** | [data-model.md](../../03-architecture/data-model.md) §1, §3.2, [ADR-0005](../../03-architecture/adr/ADR-0005-multi-tenant-rls-and-partitioning.md) §2–3, [definition-of-ready-done.md](../definition-of-ready-done.md) §2.3, [risk-register.md](../risk-register.md) `RSK-017` |
| **Search Fail-closed 0ms & Chống rò rỉ `total_hits` (`F-03`)** | [ADR-0010](../../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md) §2.2, [SRS.md](../../01-requirements/SRS.md) `FR-SRCH-03` |
| **Joined Channels vs Browse Public Channels & Sidebar Unread (`F-04`)** | [ADR-0010](../../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md) §2.1, [ADR-0011](../../03-architecture/adr/ADR-0011-channel-sequence-and-unread-accounting.md) §2.2, [user-flows-and-wireframes.md](../../02-design/ux/user-flows-and-wireframes.md) §1 |
| **Yjs Multi-GW, Debounced Batching (400ms) & Compaction An toàn (`F-05`)** | [ADR-0004](../../03-architecture/adr/ADR-0004-crdt-yjs-vs-ot-and-tiptap-mit.md) §3, [data-model.md](../../03-architecture/data-model.md) §3.3, [realtime-protocol.md](../../03-architecture/realtime-protocol.md) §4 |
| **One-time WS Ticket, Origin Check, `auth.refresh` & 3 loại `ctrl:revoke` (`F-06`)** | [realtime-protocol.md](../../03-architecture/realtime-protocol.md) §2, [ADR-0007](../../03-architecture/adr/ADR-0007-auth-session-ws-ticket-and-db-tooling.md) |
| **Upload `complete` magic bytes, XSS Sanitization, Backlinks ACL & Workspace Picker (`F-07`, `F-08`)** | [SRS.md](../../01-requirements/SRS.md) `FR-BASE-01/02`, `FR-WIKI-06`, [user-flows-and-wireframes.md](../../02-design/ux/user-flows-and-wireframes.md) §2, [roadmap.md](../../00-vision/roadmap.md) §1 |
| **NFR độc lập máy, Outbox `SKIP LOCKED`, tinh gọn MVP Lõi & 2 ADR mới cho GĐ2 (`F-09`..`F-14`)** | [SRS.md](../../01-requirements/SRS.md) §3 (`NFR-01..08`), [ADR-0002](../../03-architecture/adr/ADR-0002-event-bus-redis-streams-vs-nats-kafka.md), [ADR-0007](../../03-architecture/adr/ADR-0007-auth-session-ws-ticket-and-db-tooling.md), [ADR-0009](../../03-architecture/adr/ADR-0009-observability-otel-pino-prometheus.md), [decision-briefs.md](../../03-architecture/decision-briefs.md), [spikes.md](../spikes.md) |

---

## 2. Kiểm kê Tài liệu Bàn giao GĐ1 (Đã xác minh lại số lượng)

| Nhóm | Tài liệu | Số lượng / Nội dung thực tế | Trạng thái |
|---|---|---|---|
| **Vision & Plan** | `PRD.md` (v0.3.0), `personas.md`, `roadmap.md` (v0.3.0) | Scope MVP Lõi tinh gọn (cắt Templates, Visual Diff; hoãn Mock OIDC sang GĐ6; Upload cơ bản cuối GĐ3) | Hoàn tất |
| **Requirements** | `SRS.md` (v1.1.0), `mvp-core-stories.md` (v1.1.0), `traceability-matrix.md` (v1.1.0) | **29 FR + 8 NFR** đo lường được + **15 User Stories** (`AUTH-001..003`, `CHAT-001..004`, `BASE-001`, `DOC-001..002`, `WIKI-001..003`, `SRCH-001..002`) | Hoàn tất |
| **UX/UI** | `user-flows-and-wireframes.md` (v1.1.0), `design-system.md` | 5 luồng chính (có Workspace Picker & Joined/Browse Channels), 4 trạng thái UI, WCAG 2.1 AA | Hoàn tất |
| **Architecture** | C4 (4 files), `data-model.md` (v1.1.0), `realtime-protocol.md` (v1.1.0), `capacity-assumptions.md` (v1.1.0) | 100% bảng nghiệp vụ có `workspace_id` + 2 DB roles + Safe Yjs Compaction + WS Ticket + Docker profiles | Hoàn tất |
| **ADRs & Briefs** | **10 ADRs** (`ADR-0001..0007`, `0009..0011`) + `decision-briefs.md` (v1.1.0) | Đầy đủ ADR cho GĐ1 & GĐ2 (bao gồm Drizzle ORM + RLS `SET LOCAL` + Partition automation) + giải thích đơn giản | Hoàn tất |
| **Project & Spikes** | `review-response-GD1.md`, `spikes.md` (v1.1.0), `definition-of-ready-done.md`, `epics-mvp-core.md`, `risk-register.md` (`RSK-001..017`) | 3 kịch bản Spike gây lỗi đã lên kế hoạch (**CHƯA CHẠY**) | Hoàn tất |

---

## 3. Các Giả định & Rủi ro Còn mở Chờ Kiểm chứng Thực tế (CHƯA CHẠY)

1. **Tất cả 3 Spike kỹ thuật (`SPIKE-01`, `SPIKE-02`, `SPIKE-03`) — CHƯA CHẠY:** Chưa có bằng chứng thực nghiệm cho p95 Outbox Relay, Compaction song song qua 2 Gateway, và Meilisearch `đ→d` + 500 `acl_tokens`.
2. **Kiểm chứng tương thích `custom ProseMirror Comment Mark` với phiên bản TipTap thực tế:** Sẽ xác minh trực tiếp khi cài package ở `SPIKE-02` (GĐ4).
3. **Năng lực phần cứng máy phát triển khi chạy full Docker Compose profiles + k6:** Chưa chạy thực tế; sẽ ghi nhận spec máy ngay ở GĐ2/GĐ6.
4. **Hợp đồng chi tiết OpenAPI (`docs/04-api/openapi.yaml`):** Sẽ tạo song song với việc dựng API ở GĐ2–GĐ5 theo DoR/DoD.

---

## 4. Kết luận Cổng GĐ1
- **Trạng thái Code / Test / Spike / Đo tải:** **CHƯA CHẠY**.
- **Quyết định kỹ thuật:** Các điều kiện chặn từ báo cáo review độc lập (`F-01`..`F-15`) đã được xử lý xong ở mức tài liệu & thiết kế. **DỪNG** chờ người dùng xác nhận để chuyển sang **GĐ2: Nền tảng Kỹ thuật & Auth/RBAC** (hoặc chạy kiểm chứng sớm).
