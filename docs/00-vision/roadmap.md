# Lộ trình Phát triển (Roadmap) — NexusHub

**Phiên bản:** 0.3.0 (Đồng bộ sau Review độc lập GĐ1 — tinh gọn MVP Lõi & chốt lịch Upload/OIDC)  
**Người phụ trách:** `[VAI: Product Owner]` & `[VAI: Tech Lead / Scrum Master]`  
**Liên kết:** [PRD.md](./PRD.md)

---

## 1. Phân chia Phạm vi: MVP Lõi vs Giai đoạn Mở rộng

Để phù hợp với nguồn lực **1 lập trình viên có hỗ trợ AI**, dự án tách làm 2 đợt phát hành rõ ràng:

### Đợt 1 — MVP Lõi (Core Collaboration Platform: GĐ0 → GĐ6)
1. **Identity & Workspace:** Đăng ký/đăng nhập (Email/Password), Workspace (≤ 5.000 thành viên), link mời có hạn, RBAC chi tiết, Guest có giới hạn; định nghĩa sẵn OIDC Adapter interface ở GĐ2, phần Mock OIDC & luồng SSO hoàn chỉnh dời sang cuối MVP Lõi (GĐ6) hoặc Đợt 2 để không chặn tiến độ lõi.
2. **Chat thời gian thực:** Kênh công khai (*đã tham gia* vs *duyệt kênh*), kênh riêng tư, DM, Thread, Mention, Reaction, Sửa/Xoá, Typing indicator, Presence (pull ở kênh > `LARGE_CHANNEL_THRESHOLD`), Unread/Read cursor, Cuộn lịch sử vô hạn, Idempotent send + bù tin theo `seq` + Outbox Relay.
   - **Thời điểm làm Upload cơ bản (`FR-BASE-01`):** Triển khai vào **nửa sau GĐ3** (sau khi chat text & reconnect sync xanh) gồm Pre-signed POST Policy MinIO + endpoint xác nhận magic bytes/kích thước (`PENDING → READY`), sau đó **tái sử dụng nguyên trạng ở GĐ4** cho đính kèm trang Wiki.
3. **Soạn thảo cộng tác:** TipTap (MIT) + Yjs (CRDT), Awareness con trỏ, Bình luận theo đoạn (custom ProseMirror Mark + PostgreSQL), Snapshot + compaction an toàn (advisory lock + xoá theo `merged_ids`), Phiên bản có tên (xem snapshot cũ & khôi phục), Offline & đồng bộ lại, Kiểm soát quyền ở server.
4. **Wiki & Tri thức:** Space + cây trang phân cấp, **live-editing** trên trang `PUBLISHED` (`DRAFT` là chưa công khai), Owner bắt buộc, Xác minh trang (có hạn), Tự đánh dấu trang cũ + nhắc owner (in-app), Lưu trữ (Archive), Bình luận theo luồng, Liên kết hai chiều (backlinks có lọc quyền đọc), Chuyển giao owner khi rời tổ chức.
5. **Tìm kiếm cơ bản:** Tìm toàn cục (tin nhắn, tài liệu, wiki, thành viên trừ Guest bị ẩn), không dấu/chịu lỗi gõ, highlight từ khoá, lọc theo quyền đọc + post-check tại server (không trả `total_hits` thô khi chưa post-check).

### Đợt 2 — Giai đoạn Mở rộng (GĐ7 — Chỉ mở khi MVP Lõi có test xanh toàn bộ)
- **Wiki nâng cao:** Mẫu trang (**Templates**) và **Diff trực quan giữa 2 phiên bản**.
- **Tasks (Module 6):** Dự án, Kanban, Task/Issue, liên kết Task ↔ Wiki ↔ Chat.
- **Notifications nâng cao (Module 7):** Email digest, Web Push, Incoming/Outgoing Webhook, Bot API token có scope + rate limit.
- **Files nâng cao (Module 8):** Xem trước đa định dạng, interface quét virus nâng cao, hạn mức dung lượng chi tiết theo workspace.
- **Governance đầy đủ (Module 9):** Retention policy + job dọn dữ liệu, Data Export, Usage Dashboard, Bulk member management, Security settings mở rộng.

---

## 2. Nguyên tắc thực thi theo Cổng giai đoạn (Stage-Gate)

```mermaid
flowchart LR
  G0["GĐ0: Khởi động"] --> G1["GĐ1: Yêu cầu & Thiết kế"]
  G1 --> G2["GĐ2: Nền tảng & Auth/RBAC"]
  G2 --> G3["GĐ3: Chat lõi + Upload cơ bản"]
  G3 --> G4["GĐ4: Soạn thảo & Wiki (Live-editing)"]
  G4 --> G5["GĐ5: Tìm kiếm theo quyền"]
  G5 --> G6["GĐ6: Độ tin cậy, Mock OIDC & Release MVP Lõi"]
  G6 -.->|"Chỉ mở khi MVP Lõi xanh"| G7["Đợt 2: Giai đoạn Mở rộng"]
```

---

## 3. Bảng Lộ trình & Ước lượng Thời gian (GIẢ ĐỊNH)

> **Tuyên bố giả định ước lượng:** Các mốc thời gian dưới đây là **GIẢ ĐỊNH** cho **1 lập trình viên full-stack (~35–40 giờ/tuần) có hỗ trợ AI**, đã điều chỉnh giảm độ phình của GĐ2 & GĐ4 sau Review độc lập (`F-10`). **Đây không phải cam kết tiến độ đã kiểm chứng.**

| Giai đoạn | Phạm vi chính | Vai tham gia | Thời gian giả định (1 dev + AI) | Tiêu chí qua cổng (Exit Gate) | Trạng thái |
|---|---|---|---|---|---|
| **GĐ0 Khởi động** | PRD, Personas, Roadmap, Risk Register, Kiến trúc sơ bộ, ADR list | PO, BA, Architect, Tech Lead | ~0.5 tuần | Đã chốt Phương án `b`, phạm vi MVP lõi vs mở rộng | Đã hoàn tất |
| **GĐ1 Yêu cầu & Thiết kế** | SRS (NFR độc lập máy), Stories + AC, UX, C4, Data Model, Realtime Protocol, Capacity, ADRs (0001..0007, 0009..0011), Spikes, Decision Briefs, Review độc lập | BA, UX, Architect, Tech Lead, Security | ~1.5 tuần | Sửa xong các phát hiện `F-01`..`F-15` từ review độc lập | Đang hoàn tất sửa lỗi Review |
| **GĐ2 Nền tảng & Auth/RBAC** | Monorepo TS strict, CI/CD, Docker Compose (profiles), Drizzle + SQL migrations (RLS CI check), OTel/Pino/Prom cơ bản, Auth (Email/Pass + Refresh Rotation + Workspace Picker + OIDC Adapter interface + WS Ticket), RBAC, Guest, Audit log | DevOps, BE, FE, Security | ~1.5–2 tuần | `docker compose up` chạy DB/Redis/Meilisearch/MinIO/App; Auth + RLS CI check + Cross-tenant test xanh; CI xanh | Chưa bắt đầu |
| **GĐ3 Chat lõi + Upload cơ bản** | `SPIKE-01`, Module 2 (Outbox Relay Pub/Sub, `client_message_id`, `seq`, heartbeat `last_seq`, reconnect catch-up, thread, unread joined channels, presence), cuối GĐ3 làm `FR-BASE-01` Upload MinIO + `complete` magic-bytes check | BE, FE, QA | ~2.5 tuần | `SPIKE-01` & test mất kết nối 1.000 tin xanh; Upload policy + magic bytes test xanh | Chưa bắt đầu |
| **GĐ4 Soạn thảo & Wiki** | `SPIKE-02`, Module 3 (TipTap MIT + Yjs multi-GW + debounced batching + custom comment mark + safe compaction + offline), Module 4 (Wiki space/tree, live-editing, owner, verify/stale, archive, backlinks ACL, chuyển owner) | BE, FE, QA | ~2.5–3 tuần | `SPIKE-02` & test 5 client (có offline) hội tụ xanh; test trang quá hạn & Backlinks ACL xanh | Chưa bắt đầu |
| **GĐ5 Tìm kiếm theo quyền** | `SPIKE-03`, Module 5 (Outbox version-checked indexer, tiếng Việt không dấu/fuzzy + highlight, ép filter quyền đọc ở server, no raw `total_hits` leak, member search ACL) | BE, FE, QA, Security | ~1–1.5 tuần | `SPIKE-03` & test zero-leak (Guest, `T0+50ms`, `total_hits`) xanh | Chưa bắt đầu |
| **GĐ6 Độ tin cậy, Mock OIDC & Release v1.0-core** | Hoàn tất Mock OIDC SSO (tuỳ chọn theo tiến độ), Test tải k6 + báo cáo thật kèm cấu hình máy, Game day + Postmortem, rà soát Threat Model, SLO/Runbooks, README, CHANGELOG | QA, SRE, Security, Tech Writer | ~1.5–2 tuần | Mọi test MVP lõi xanh; số liệu k6 & game day ghi trung thực; 1 lệnh `docker compose up` chạy kèm seed | Chưa bắt đầu |
| **Đợt 2: GĐ7 Mở rộng** | Wiki Templates & Visual Diff, Tasks, Notifications nâng cao, Files nâng cao, Governance đầy đủ | Toàn bộ vai | ~4–6 tuần (sau v1.0-core) | Chỉ bắt đầu sau khi MVP Lõi đạt Exit Gate GĐ6 và test xanh hoàn toàn | Deferred |
