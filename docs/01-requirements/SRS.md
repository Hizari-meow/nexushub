# Software Requirements Specification (SRS) — NexusHub (MVP Lõi)

**Phiên bản:** 1.1.0 (Cập nhật sau Review độc lập GĐ1: chỉnh FR, NFR độc lập máy, bảo mật upload/XSS/WS)  
**Người lập:** `[VAI: Business Analyst]`  
**Liên kết:** [PRD.md](../00-vision/PRD.md), [mvp-core-stories.md](./user-stories/mvp-core-stories.md), [traceability-matrix.md](./traceability-matrix.md)

---

## 1. Phạm vi Hệ thống & Giả định

Tài liệu đặc tả **MVP Lõi (Đợt 1 — GĐ0 → GĐ6)** gồm 5 nhóm chức năng cốt lõi + nền tảng tối thiểu (`FR-BASE-*`), tổng cộng **29 yêu cầu chức năng (FR)** và **8 yêu cầu phi chức năng (NFR)**:
1. **Identity & Workspace (`FR-AUTH-01`..`06`)**
2. **Chat thời gian thực (`FR-CHAT-01`..`07`)**
3. **Soạn thảo cộng tác (`FR-DOC-01`..`05`)**
4. **Wiki & Tri thức (`FR-WIKI-01`..`06`)**
5. **Tìm kiếm cơ bản có kiểm quyền (`FR-SRCH-01`..`03`)**
6. **Nền tảng tối thiểu (`FR-BASE-01`..`02`):** Upload tệp an toàn (cuối GĐ3) và Sanitize chống XSS + Audit log bất biến.

> **Các hạng mục đã cắt khỏi MVP Lõi sang Đợt 2 (GĐ7):** Mẫu trang Wiki (Templates), Diff trực quan 2 phiên bản, Tasks, Notifications nâng cao, Files nâng cao, Governance đầy đủ. Phần Mock OIDC (`FR-AUTH-02`) giữ interface adapter ở GĐ2 và hoàn thiện provider mẫu ở GĐ6.

---

## 2. Yêu cầu Chức năng (Functional Requirements)

### 2.1 Identity & Workspace (`FR-AUTH`)
| Mã | Mô tả yêu cầu | Liên kết Persona |
|---|---|---|
| **FR-AUTH-01** | Người dùng đăng ký/đăng nhập bằng Email + Mật khẩu (Argon2id/bcrypt), nhận Access Token ngắn hạn (15 phút) gắn `workspace_id` + Refresh Token xoay vòng (HttpOnly cookie, `token_family_id`, phát hiện reuse). Hỗ trợ pre-auth session để chọn Workspace khi user thuộc nhiều Workspace. | P1, P3 |
| **FR-AUTH-02** | Thiết kế sẵn `OidcAuthAdapter` interface (PKCE `state` + `nonce`) từ GĐ2; triển khai provider mẫu (Mock OIDC / cấu hình Google OIDC qua env) ở GĐ6 sau khi các luồng lõi ổn định. | P1 |
| **FR-AUTH-03** | Tạo và quản lý Workspace: mỗi phiên truy cập API/WS gắn rõ với một `workspace_id`. Giới hạn tối đa **5.000 thành viên/Workspace**. | P1, P2 |
| **FR-AUTH-04** | Mời thành viên bằng link mời có hạn (copy link trực tiếp; tuỳ chọn gửi email qua Mailpit khi bật SMTP dev), gán vai trò RBAC (`OWNER`, `ADMIN`, `MEMBER`, `GUEST`) và thu hồi/vô hiệu hoá thành viên tức thì (revoke refresh tokens + phát `USER_REVOKED` ngắt WS). | P1, P5 |
| **FR-AUTH-05** | Tài khoản **Guest** bị giới hạn cứng: không liệt kê danh sách toàn bộ kênh/space/thành viên; chỉ thấy kênh/tài liệu/wiki space được gán tường minh; phản hồi `404`/`403` nhất quán không lộ tồn tại tài nguyên bị cấm. | P5, P1 |
| **FR-AUTH-06** | Ghi **Audit Log bất biến (append-only)** cho các sự kiện: đăng nhập thất bại/khoá tạm, mời/xoá thành viên, đổi vai trò, đổi quyền truy cập kênh/tài liệu/wiki space, chuyển giao Wiki Owner. | P1 |

### 2.2 Chat thời gian thực (`FR-CHAT`)
| Mã | Mô tả yêu cầu | Liên kết Persona |
|---|---|---|
| **FR-CHAT-01** | Quản lý kênh công khai (Public — tách rõ **Kênh đã tham gia** hiện trên sidebar/tính unread vs **Duyệt kênh công khai** cho non-Guest xem và bấm tham gia; auto-join `#general`), kênh riêng tư (Private), DM. Giới hạn tối đa ~5.000 thành viên/kênh. | P2, P3, P5 |
| **FR-CHAT-02** | Gửi tin nhắn an toàn qua WS (`/ws/chat` bằng WS Ticket một lần, kiểm tra `Origin`, hỗ trợ `auth.refresh`) với `client_message_id`; API lưu PostgreSQL và cấp `seq` trước, Outbox Relay phát Pub/Sub `chat.message` (`at-least-once`), client khử trùng theo `(channelId, seq)`. | P3 |
| **FR-CHAT-03** | Client lưu `last_received_seq` per channel; heartbeat WS mang theo `last_seq` của kênh đang mở để phát hiện thiếu tin ngay cả khi không có tin mới; khi reconnect hoặc thấy gap, gọi `GET /channels/:id/messages?after_seq=...`. | P3 |
| **FR-CHAT-04** | Hỗ trợ Thread, Mention (`@user`, và `@channel` chỉ cho phép nếu có quyền & không vượt cooldown trên kênh > `LARGE_CHANNEL_THRESHOLD` = 300 thành viên), Emoji Reaction, Sửa/Xoá mềm (tombstone giữ nguyên `seq`). | P2, P3 |
| **FR-CHAT-05** | Typing indicator (debounce 2s) và Presence (Redis TTL + debounce; ở kênh > `LARGE_CHANNEL_THRESHOLD` = 300 thành viên chuyển sang pull mode `POST /presence/query`). | P3 |
| **FR-CHAT-06** | Theo dõi chưa đọc theo `(workspace_id, channel_id, user_id)` với `read_cursors.last_read_seq` cho các **Kênh đã tham gia** (`ADR-0011`), đánh dấu đã đọc monotonic, cuộn lịch sử vô hạn theo `seq`. | P2, P3 |
| **FR-CHAT-07** | Hỗ trợ đính kèm tệp cơ bản vào tin nhắn qua `FR-BASE-01` (triển khai nửa sau GĐ3). | P3 |

### 2.3 Soạn thảo cộng tác (`FR-DOC`)
| Mã | Mô tả yêu cầu | Liên kết Persona |
|---|---|---|
| **FR-DOC-01** | Nhiều người đồng soạn thảo tài liệu bằng TipTap (MIT) + Yjs CRDT qua `/ws/docs/:docId` với con trỏ/vùng chọn (Awareness), hỗ trợ định tuyến nhất quán qua nhiều Gateway và ghi DB theo lô/debounce (300–500ms). | P3 |
| **FR-DOC-02** | Kiểm soát quyền ở server khi cấp WS Ticket, khi mở Yjs room, trước mỗi batch persist update, và đẩy `DOC_ROLE_CHANGED` ngay khi bị hạ/thu hồi quyền. | P1, P5 |
| **FR-DOC-03** | Lưu `doc_yjs_updates` kết hợp Snapshot + Compaction an toàn (dùng PostgreSQL advisory lock theo `document_id` và xoá đúng tập `merged_ids`, không xoá khoảng theo `BIGSERIAL`), cùng **Phiên bản có tên (Named Version)** (xem nội dung bản cũ & khôi phục). | P3 |
| **FR-DOC-04** | Bình luận theo đoạn bằng **giải pháp 100% MIT** (custom ProseMirror `Mark` mang `threadId` + bảng `doc_comments`), hỗ trợ trả lời & Resolve. | P2, P3 |
| **FR-DOC-05** | Chế độ Offline (`y-indexeddb`): soạn thảo cục bộ khi mất mạng và tự đồng bộ/hội tụ CRDT khi online lại (nếu vẫn còn quyền ghi). | P3 |

### 2.4 Wiki & Tri thức (`FR-WIKI`)
| Mã | Mô tả yêu cầu | Liên kết Persona |
|---|---|---|
| **FR-WIKI-01** | Quản lý **Wiki Space** (`WORKSPACE` hoặc `RESTRICTED`) và **Cây trang phân cấp** (slug duy nhất trong space). | P4 |
| **FR-WIKI-02** | Xem danh sách các phiên bản snapshot (Named/Auto versions), **xem nội dung phiên bản cũ** (chỉ đọc) và **khôi phục** về phiên bản cũ (tạo bản ghi mới trong lịch sử). *(Templates & Visual Diff chuyển sang Đợt 2.)* | P4, P3 |
| **FR-WIKI-03** | **Owner bắt buộc:** Mọi trang xuất bản phải có `owner_user_id` hợp lệ; quy trình chuyển giao quyền sở hữu hàng loạt khi Owner bị vô hiệu hoá. | P4, P1 |
| **FR-WIKI-04** | **Live-editing & Vòng đời xác minh:** Trang `DRAFT` chỉ tác giả/editor space xem được; khi `PUBLISHED`, chỉnh sửa hợp lệ cập nhật trực tiếp (live-editing qua Yjs/Docs); job nền tự gắn cờ `is_stale = true` và nhắc Owner (in-app) khi quá `verify_expires_at` / `stale_days`; banner cảnh báo hiện trên trang & tìm kiếm. | P4 |
| **FR-WIKI-05** | **Lưu trữ (Archive):** Chuyển trang sang `ARCHIVED` giữ nguyên URL đọc lịch sử (chỉ đọc) nhưng loại khỏi tìm kiếm mặc định. | P4 |
| **FR-WIKI-06** | Bình luận theo luồng cấp trang và **Liên kết hai chiều (Backlinks)** giữa Wiki ↔ Wiki / Chat ↔ Wiki; **bắt buộc lọc quyền đọc tài nguyên nguồn** trước khi trả danh sách Backlinks (không lộ tiêu đề trang mật cho Guest). | P3, P4, P5 |

### 2.5 Tìm kiếm cơ bản có kiểm quyền (`FR-SRCH`)
| Mã | Mô tả yêu cầu | Liên kết Persona |
|---|---|---|
| **FR-SRCH-01** | Tìm kiếm toàn cục: Tin nhắn Chat, Trang Wiki/Tài liệu, và Thành viên workspace (chỉ non-Guest được tìm danh bạ thành viên; Guest chỉ thấy thành viên cùng kênh/space được cấp). | P3, P4, P5 |
| **FR-SRCH-02** | Tìm tiếng Việt **không dấu** (bao gồm `đ/Đ → d`) + chịu lỗi gõ nhẹ, highlight snippet, lọc theo loại, space/kênh, trạng thái verified/stale, loại `ARCHIVED` mặc định. | P3, P4 |
| **FR-SRCH-03** | **Lọc quyền đọc bắt buộc phía server (0ms fail-closed):** Truy vấn trực tiếp quyền hiệu lực từ PostgreSQL (không phụ thuộc cache stale), lọc Meilisearch theo `acl_tokens`, post-check lại kết quả trả về và **tuyệt đối không trả `total_hits` thô chưa post-check** hay gợi ý typeahead vượt quyền. | P1, P5 |

### 2.6 Nền tảng tối thiểu (`FR-BASE`)
| Mã | Mô tả yêu cầu | Liên kết Persona |
|---|---|---|
| **FR-BASE-01** | Upload tệp an toàn (nửa sau GĐ3, dùng lại ở GĐ4): Pre-signed POST Policy tới MinIO (khoá `content-length-range` ≤ 25 MB & `Content-Type` allowlist), kèm endpoint `POST /files/:id/complete` đọc 512 bytes đầu từ MinIO kiểm tra **magic bytes** thật trước khi chuyển `PENDING → READY`; cấm SVG/HTML inline; download ép `Content-Disposition: attachment`. | P3, P1 |
| **FR-BASE-02** | Chống XSS toàn hệ thống: Validate TipTap JSON theo ProseMirror schema bằng Zod; sanitize HTML/Markdown render (chặn `<script>`, `onerror`, `javascript:` URI trong link/backlink); cấu hình CSP header chặt. | P1, P3 |

---

## 3. Yêu cầu Phi chức năng (Non-Functional Requirements — Tách thuộc tính độc lập máy)

> **Lưu ý trung thực:** Tất cả các phép đo dưới đây hiện có trạng thái **CHƯA CHẠY**. Các chỉ số kiến trúc được tách thành **Bất biến độc lập phần cứng** (đo được chính xác trên mọi máy) và **Ngưỡng hiệu năng gắn cấu hình máy đo** (chỉ báo cáo kèm cấu hình phần cứng thực tế).

| Mã NFR | Thuộc tính | Chỉ số (Metric) | Cách đo & Bất biến độc lập máy | Kịch bản Test | Ngưỡng chấp nhận | Môi trường đo |
|---|---|---|---|---|---|---|
| **NFR-01** | Độ trễ Chat | `chat_delivery_latency_ms` (từ `chat.send` tới `chat.message`, cùng LAN/region) | Timestamp cùng đồng hồ trên máy k6 + OTel span/Prometheus histogram (tách thời gian `db_write_ms` + `outbox_relay_ms` + `gw_push_ms`) | k6: 200 VU gửi 20 msg/s vào 10 kênh (cỡ 10–1.000 thành viên) trong 5 phút | **Bất biến:** `outbox_relay_ms` p95 < 50 ms, `db_write_ms` p95 < 30 ms. **Độ trễ đầu-cuối mục tiêu:** p95 < 300 ms (báo cáo kèm CPU/RAM/load máy chạy test) | Staging 1 VM hoặc Docker Compose local (ghi rõ spec phần cứng) |
| **NFR-02** | Tin cậy không mất/trùng tin (trong phạm vi kiểm chứng) | `message_loss_count`, `duplicate_seq_count` | Độc lập máy: kiểm tra tập `client_message_id` đã xếp hàng thành công vs DB & dữ liệu receiver sau reconnect | E2E tự động: gửi **1.000 tin** có `client_message_id` trong khi cắt WS 5 lần và `SIGKILL` 1 trong 2 Gateway khi PG còn sống | **0 tin mất**, **0 tin trùng** (`seq = 1..1000` liên tục, khử trùng 100%) | Testcontainers + Docker Compose 2 Gateway |
| **NFR-03** | Tính chất mở rộng kênh ~5.000 thành viên | `sql_statements_per_msg`, `channel_members_scan_rows`, `ws_conns_tested` | **Bất biến độc lập máy:** Số câu lệnh SQL mỗi tin nhắn **không đổi (`O(1)`)** khi kích thước kênh tăng qua 3 mốc **50 / 500 / 5.000 thành viên** (chạy bằng `app_rls_user` với `FORCE RLS` + `SET LOCAL` + kiểm tra thành viên người gửi). Không nới chỉ số để khớp kết quả spike. | Seed 3 kênh với **50, 500 và 5.000** `channel_members`; đo SQL statements & `EXPLAIN`/rows scanned mỗi tin gửi đi; chạy k6 với tối thiểu **≥ 500 WS connections** đồng thời | Số SQL statements/tin ở kênh `5.000` thành viên **bằng đúng** số câu lệnh ở kênh `50` và `500` thành viên (`0` dòng scan toàn bảng `channel_members` khi phát tin); không OOM crash ở ≥ 500 WS connections (báo cáo kèm spec CPU/RAM/`ulimit -n`) | Testcontainers PG (`app_rls_user` + `FORCE RLS`) & Docker Compose / VM test |
| **NFR-04** | Hội tụ CRDT Soạn thảo | `crdt_convergence_match_rate`, `compaction_loss_count` | Độc lập máy: so sánh byte-for-byte ProseMirror JSON & `Y.encodeStateVector` của mọi client | **5 client** (4 online trên 2 Gateway khác nhau + 1 offline 50 thao tác rồi online lại) + Compaction chạy song song khi đang sửa | **100% (5/5) client hội tụ giống hệt nhau**; `0` update bị mất khi compaction chạy đồng thời | Vitest + 2 Gateway test |
| **NFR-05** | Cô lập Multi-tenant, RLS & Search ACL | `cross_tenant_leak_count`, `unauthorized_search_hit_count`, `unprotected_rls_tables` | CI schema query `pg_class` + bộ test âm tính đa tenant, Guest, Backlinks, Search (`total_hits` & `suggest`) | CI test trên PG + Meilisearch + MinIO thật với 2 Workspace, kênh Private, Restricted Space, Guest | **0 bảng** có `workspace_id` thiếu `relrowsecurity & relforcerowsecurity`; **0 rò rỉ** (kể cả `total_hits`, snippet, backlink, file URL) | Vitest + Testcontainers (CI) |
| **NFR-06** | Thời gian hiệu lực thu hồi quyền | `instant_api_revoke_leak`, `search_index_sync_lag_ms` | Gọi Search + WS ngay sau khi thu hồi quyền tại `T0 + 0ms, 50ms, 100ms, 2s` | Revoke quyền user khỏi kênh/tài liệu/space khi đang mở WS và đang tìm kiếm | **Lớp chặn API/WS (0ms): 0 rò rỉ** (live DB scope check + `ctrl:revoke` đóng/gỡ room); index nền Meilisearch cập nhật p95 < 2.000 ms | Testcontainers (PG + Redis + Meilisearch) |
| **NFR-07** | Sẵn sàng & Phục hồi sự cố | `gameday_recovery_time_s`, `ws_reconnect_success_rate` *(Tách biệt với SLO thiết kế 99.9%)* | Đo trên Game Day: thời gian client reconnect + không mất tin khi tắt 1 Gateway / restart Redis. *(Lưu ý: mục tiêu thiết kế **99.9% uptime** chỉ áp dụng cho hạ tầng production nhiều node, không đo trong test ngắn hạn.)* | Game Day (GĐ6): `SIGKILL` 1 trong 2 Gateway và restart Redis giữa lúc 100 client đang chat | **100% client tự reconnect** trong ≤ 15s (backoff + jitter), `0` tin mất; Graceful drain (`SIGTERM`) xả socket sạch | Docker Compose 2 Gateway + Prometheus |
| **NFR-08** | Chất lượng mã & Độ phủ test | `domain_coverage_pct`, `tsc_any_count`, `audit_high_vuln_count` | `vitest --coverage`, `tsc --noEmit` (strict), `eslint`, `pnpm audit` | GitHub Actions CI cho mọi PR | Coverage logic domain ≥ 80%; `0` lỗi TS/`any`; `0` gói `@tiptap-pro/*`; `0` lỗ hổng Critical/High chưa xử lý | GitHub Actions Runner |
