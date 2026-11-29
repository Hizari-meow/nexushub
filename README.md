# NexusHub

Nền tảng cộng tác nội bộ đa tenant cho doanh nghiệp quy mô **50–5.000 nhân sự**: Realtime Chat đáng tin cậy (Outbox Relay + Gateway tách tiến trình + `ChannelReorderBuffer`), RBAC chặt chẽ với PostgreSQL **FORCE Row-Level Security**, và kiến trúc mở rộng sang Collaborative Docs (TipTap MIT + Yjs), Wiki & Tìm kiếm ACL.

---

## Kiến trúc Tổng quan

```mermaid
flowchart LR
  Web["apps/web (Next.js App Router)"] -->|HTTPS REST / Cookie Auth| API["apps/api (NestJS Modular Monolith)"]
  Web -->|WSS /ws/chat & Heartbeat Watchdog| GW["apps/gateway (WebSocket Process)"]
  API -->|app_rls_user: SET LOCAL + FORCE RLS| PG[("PostgreSQL 16 (Partitioned + FORCE RLS)")]
  API -->|One-time Ticket / Rate Limit / Cache| Redis[("Redis 7")]
  Worker["apps/worker (Outbox Relay & TTL/Partitions)"] -->|worker_system_user: Least Privilege| PG
  Worker -->|outbox:wakeup + Pub/Sub Events| Redis
  GW -->|batch-range Hydrate + Ctrl Revalidate| API
  GW -->|Subscribed Redis Pub/Sub & Cache| Redis
```

### Điểm nhấn Kỹ thuật
- **Cô lập Multi-Tenant ở tầng Database (`FORCE RLS` + 4 DB Roles):** Mọi bảng nghiệp vụ có `workspace_id` đều bật `ENABLE + FORCE ROW LEVEL SECURITY` kiểm tra tự động trong CI (`CI-RLS-CHECK`); `app_rls_user` chỉ truy cập qua `withTenantTx` (`SET LOCAL`), `worker_system_user` chỉ sửa 4 cột vận hành trên `outbox_events` và gọi hàm `SECURITY DEFINER`, `auth_lookup_user` chỉ có `GRANT SELECT` đúng các cột xác thực, và migration chạy dưới role `nexushub_schema_owner` (`NOSUPERUSER NOBYPASSRLS`).
- **Độ tin cậy Chat Store-First + Outbox Relay (`ADR-0006` / `ADR-0011`):**
  - Ghi đơn nguyên tử bằng **single-CTE `WITH`** (`channel_sequences` -> `message_idempotency_keys` -> `messages` -> `outbox_events`) thu hẹp tối đa thời gian giữ row-lock.
  - Gateway gộp hydrate theo lô (`batch-range` + Redis single-flight lock + cache 5s), vô hiệu hoá cache ngay khi có `edit`/`delete`/`reaction`, và rà lại quyền thành viên định kỳ + khi reconnect Redis (thu hồi bền vững ngay cả khi mất Pub/Sub `ctrl:revoke`).
  - Client giữ `accessToken` trong bộ nhớ JS (+ silent refresh `HttpOnly`), tự bù lỗ hổng `seq` qua `ChannelReorderBuffer` (đệm cả `edit`/`delete`/`reaction` đến sớm trước tin gốc) và watchdog phát hiện rớt TCP âm thầm sau 2 chu kỳ heartbeat.

---

## Khởi chạy Nhanh (1 Lệnh Hạ tầng + Seed Demo)

### Yêu cầu Máy Tối thiểu
- **Chạy Dev (`core`: PostgreSQL + Redis):** 4 cores / 8 threads, **8 GB RAM**, Node.js `>= 22`, pnpm `>= 9`, Docker Compose v2.
- **Chạy Full Test Suite (Testcontainers + Playwright):** Khuyến nghị **16 GB RAM** trở lên.

### Cài đặt & Chạy Demo Cục bộ
```bash
# 1. Cấu hình môi trường & cài phụ thuộc
cp .env.example .env
pnpm install

# 2. Khởi động PostgreSQL 16 (5436) & Redis 7 (6382)
docker compose up -d --wait

# 3. Build, chạy migration và seed dữ liệu demo (2 tài khoản + kênh + thread/reaction)
pnpm build
pnpm db:migrate
pnpm seed:demo

# 4. Chạy các tiến trình ứng dụng ở chế độ dev (4 terminal hoặc tmux)
pnpm dev:api
pnpm dev:gateway
pnpm dev:worker
pnpm dev:web
```

- Truy cập Web UI tại `http://127.0.0.1:3005/login`.
- **Tài khoản Demo tạo sẵn bởi `pnpm seed:demo` (`workspace: nexushub-demo`):**
  - **Owner:** `alice.demo@nexushub.local` / `nexushub demo passphrase`
  - **Member:** `bob.demo@nexushub.local` / `nexushub demo passphrase`

---

## Kết quả Thực nghiệm Đã Đo Thật (Cục bộ)

Toàn bộ số đo dưới đây được chạy trên **Intel Core i9-9880H (16 logical CPUs), 16 GiB RAM, macOS Darwin 24.6.0, Node.js `v24.16.0`, PostgreSQL `16.15` Docker, Redis `7` Docker** với `app_rls_user` + `FORCE RLS` bật đầy đủ:

| Hạng mục Kiểm chứng | Điều kiện Đo | Kết quả Đo Thực tế | Kịch bản / Báo cáo |
|---|---|---|---|
| **Bất biến `O(1)` SQL (GĐ3b)** | `100` vòng/cỡ tại `50`, `500`, `5.000` thành viên kênh | `sendMessage` **`6` SQL**, `sendThreadReply` **`7` SQL**, `editMessage` **`10` SQL**, `add/removeReaction` **`7` SQL**, `deleteMessage` **`8` SQL**, `getUnreadSummary` **`4` SQL** (giữ nguyên qua cả 3 cỡ; `sendMessage` tại 5.000 TV: `p50=7.729ms`, `p95=15.555ms`) | [baseline-rls.md](docs/05-quality/baseline-rls.md) |
| **Kênh nóng 20 Senders × 100 Tin (`2.000` tin)** | Full-stack (`API + FORCE RLS + Relay + Gateway`), trước vs sau gộp single-CTE | Trước CTE: `157.17 msg/s`, ACK `p50=82.57ms`, `p95=328.74ms`. **Sau single-CTE:** **`205.09 msg/s` (+30.5%)**, ACK **`p50=69.78ms`, `p95=253.61ms`, `p99=374.29ms`** (`2000/2000` tới WS) | [ADR-0011](docs/03-architecture/adr/ADR-0011-channel-sequence-and-unread-accounting.md) |
| **Gộp Hydrate Đa Gateway (`50` tin burst)** | Đo số lần gọi `/internal/v1/chat/messages*` | `2` Gateways: `100 -> 36` lần (`0.72/tin`, **-64%**). `4` Gateways: `200 -> 60` lần (`1.20/tin`, **-70%**) | [run-benchmark-gateway-hydrate.ts](scripts/run-benchmark-gateway-hydrate.ts) |
| **Kiểm thử Tự động Toàn cục** | Unit + Integration Testcontainers + Playwright 2-User E2E | `test:unit` (4 files / 18 tests), `ci-rls-check` (`>= 14` bảng `workspace_id`), `tenant-isolation`, `chat-core` (10 tests), `chat-collab` (3 tests), Playwright E2E (3 specs) | [CHANGELOG.md](docs/08-project/CHANGELOG.md) |

---

## Showcase Giao diện (Chỗ đặt Ảnh / GIF Demo)

> *Ghi chú: Chạy `pnpm dev:*` + `pnpm seed:demo` rồi chụp/quay màn hình trực tiếp các luồng dưới đây để đính kèm khi nộp CV/Portfolio.*

- `[Screenshot / GIF Placeholder]`: **Realtime Chat & Thread Sidebar (`docs/02-design/assets/demo-chat-thread.png`)** — Hai trình duyệt Alice & Bob nhắn tin, thả reaction, mở Thread Drawer và cập nhật unread badge tức thì.
- `[Screenshot / GIF Placeholder]`: **Silent Network Drop & Recovery (`docs/02-design/assets/demo-reconnect-catchup.gif`)** — Ngắt kết nối mạng, hiển thị nút *Gửi lại* và tự động bù tin theo `seq` khi mạng phục hồi.

---

## Giới hạn Hiện tại & Lộ trình Tiếp theo

- **Phạm vi chưa cài đặt ở GĐ3b (theo đúng lộ trình):**
  - **GĐ3c:** Presence (Online/Typing debounce), tối ưu kênh rất lớn (`> 300` thành viên), đính kèm tệp qua MinIO Pre-signed POST + Virus Scan adapter (`ADR-0008`).
  - **GĐ4 & GĐ5:** Trình soạn thảo cộng tác TipTap + Yjs CRDT (`Room Compaction`), Wiki verified/stale/archive, và Tìm kiếm toàn cục Meilisearch kèm ACL filter (`0ms` leak).
  - **GĐ6:** Kiểm thử tải k6 đa người dùng, mTLS / short-lived token thay `INTERNAL_API_SECRET` tĩnh (`RSK-027`), step-up auth chống distributed brute-force (`RSK-028`).
- **Trần vật lý kênh nóng đơn lẻ (`RSK-018`):** Một kênh đơn vẫn tuần tự hoá trên row `channel_sequences` (~`205 msg/s` trên phần cứng dev), được bảo vệ bằng rate limit `10 tin/5s` theo `(channel, user)`.
- **Phân biệt môi trường CI:** Kết quả benchmark số hiệu năng đo trên phần cứng cục bộ; Workflow [.github/workflows/ci.yml](.github/workflows/ci.yml) kiểm định tự động lint, typecheck, build, unit, integration (Testcontainers) và Playwright E2E.
