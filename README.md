# NexusHub

Nền tảng cộng tác nội bộ đa tenant cho doanh nghiệp quy mô **50–5.000 nhân sự**: Realtime Chat đáng tin cậy (Outbox Relay + Gateway tách tiến trình + `ChannelReorderBuffer`), Soạn thảo Cộng tác TipTap MIT + Yjs CRDT, Hệ thống Wiki phân cấp (Spaces, vòng đời `DRAFT`/`PUBLISHED`/`ARCHIVED`, Stale Verification, Backlinks lọc ACL), **Tìm kiếm Toàn cục Bảo mật ACL (`Meilisearch v1.12` + Hậu kiểm Fail-Closed PostgreSQL `FORCE RLS`)**, RBAC chặt chẽ, và cấu hình đóng gói Docker Compose Production đã kiểm chứng cục bộ.

> **Trạng thái hiện tại:** Dự án **chạy cục bộ**; việc **triển khai công khai (HTTPS/Internet) là bước cuối cùng** sau khi hoàn tất hết các giai đoạn — xem danh sách các hạng mục hoãn tới lúc lên máy chủ thật tại [pre-deploy-checklist.md](docs/07-operations/pre-deploy-checklist.md). _(Module Thông báo hợp nhất chưa triển khai.)_

---

## Kiến trúc Tổng quan

```mermaid
flowchart LR
  Web["apps/web (Next.js App Router)"] -->|HTTPS REST / Cookie Auth| API["apps/api (NestJS Modular Monolith)"]
  Web -->|WSS /ws/chat & /ws/docs + Watchdog| GW["apps/gateway (WebSocket Process)"]
  API -->|app_rls_user: SET LOCAL + FORCE RLS| PG[("PostgreSQL 16 (Partitioned + FORCE RLS)")]
  API -->|MEILI_SEARCH_KEY + Tenant Token HS256| Meili[("Meilisearch v1.12 (internal:true)")]
  API -->|One-time Ticket / Rate Limit / Cache| Redis[("Redis 7")]
  Worker["apps/worker (Outbox / Search Indexer / Compaction / Stale)"] -->|Least Privilege Roles + FORCE RLS| PG
  Worker -->|MEILI_INDEXER_KEY (Write Only)| Meili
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
- **Cảnh báo bảo mật (`seed:demo`):** Lệnh `pnpm seed:demo` tạo 2 tài khoản mật khẩu demo công khai và **tự động từ chối chạy khi `NODE_ENV=production`** (trừ khi truyền tường minh cả cờ `--allow-production-demo-seed` và `ALLOW_DEMO_SEED_IN_PRODUCTION=YES_CREATE_DEMO_USERS` cho môi trường staging thử nghiệm). Trên production thật, **tuyệt đối không dùng `seed:demo`** — hãy dùng `scripts/bootstrap-admin.ts` để tạo tài khoản quản trị và workspace đầu tiên.
- **Tài khoản Demo tạo sẵn cục bộ bởi `pnpm seed:demo` (`workspace: nexushub-demo`):**
  - **Owner:** `alice.demo@nexushub.local` / `nexushub demo passphrase`
  - **Member:** `bob.demo@nexushub.local` / `nexushub demo passphrase`

---

## Kết quả Thực nghiệm Đã Đo Thật (Cục bộ)

Toàn bộ số đo dưới đây được chạy trên **Intel Core i9-9880H (16 logical CPUs), 16 GiB RAM, macOS Darwin 24.6.0, Node.js `v24.16.0`, PostgreSQL `16.15` Docker, Redis `7` Docker** với `app_rls_user` + `FORCE RLS` bật đầy đủ:

| Hạng mục Kiểm chứng                                         | Điều kiện Đo                                                                                                               | Kết quả Đo Thực tế                                                                                                                                                                                                                                                                                                                        | Kịch bản / Báo cáo                                                                                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bất biến `O(1)` SQL (GĐ3b→GĐ3c)**                         | `100` vòng/cỡ tại `50`, `500`, `5.000` thành viên kênh (kể cả khi bật trigger `member_count` GĐ3c)                         | `sendMessage` **`6` SQL** (`3` truy vấn nghiệp vụ + `3` tx control), `sendThreadReply` **`7` SQL**, `editMessage` **`10` SQL**, `add/removeReaction` **`7` SQL**, `deleteMessage` **`8` SQL**, `getUnreadSummary` **`4` SQL** (`sendMessage` tại 5.000 TV: `p50=7.729ms`, `p95=15.555ms`)                                                 | [baseline-rls.md](docs/05-quality/baseline-rls.md)                                                                                           |
| **Kênh nóng 20 Senders × 100 Tin (`5` vòng lặp)**           | Full-stack (`API + FORCE RLS + Relay + Gateway`), tắt vs bật rate limit (`10 tin/5s`)                                      | **Tắt burst (`MAX=100k`):** **`283.81 msg/s`** (`[246.7..289.2]`), ACK `p50=50.16ms`, `p95=177.69ms`, WS E2E `p50=152.00ms`, `p95=285.27ms` (`postAck` Relay/Hydrate `~89ms`). **Bật (`10/5s`):** chặn đúng `300/500` lượt bằng `429` (`p50=16.28ms`)                                                                                     | [ADR-0011](docs/03-architecture/adr/ADR-0011-channel-sequence-and-unread-accounting.md)                                                      |
| **Đo tải đa mốc `100..1.000` WS trên kênh 5.000 TV (GĐ3c)** | `7` tiến trình tách biệt (`1 API + 1 Worker + 1 Gateway + 4 Driver Shards`), mỗi mốc `3` vòng × `60` tin | **Mặc định (`poll=75ms, batch=50, 10/5s`):** **`500/500` WS (`NFR-03`)**: `100%` giao gói, **`p95 = 149,53 ms` (`< 300 ms`)**, RSS `284,1 MiB`, Pull presence **`7,79 ms`**; **`800/800` WS:** `p95 = 313,17 ms`; **`1.000/1.000` WS:** `100%`, `p95 = 468,25 ms`, CPU GW `78,8%`, RSS `344,9 MiB` *(Khi `poll=40ms`: `500` WS `191,48 ms`, `800` WS `321,57 ms`, `1.000` WS `553,15 ms` `[80,16..100%]`, CPU GW `85,6%–87,4%`)* | [load-test-report.md](docs/05-quality/load-test-report.md)                                                                                   |
| **Gộp Hydrate Đa Gateway (`50` tin burst)**                 | Đo số lần gọi `/internal/v1/chat/messages*`                                                                                | `2` Gateways: `100 -> 36` lần (`0.72/tin`, **-64%**). `4` Gateways: `200 -> 60` lần (`1.20/tin`, **-70%**)                                                                                                                                                                                                                                | [run-benchmark-gateway-hydrate.ts](scripts/run-benchmark-gateway-hydrate.ts)                                                                 |
| **Soạn thảo Cộng tác TipTap + Yjs CRDT (`GĐ4a`)**           | Mở doc `1k / 10k / 50k` updates (`5` vòng/cỡ), micro-benchmark sync loopback `3×100` updates, `50` phòng, `200` DB batches | Mở doc sau compaction: **`12,69 ms`** (`1k`), **`24,52 ms`** (`10k`, so với `2.365 ms` trước tối ưu), **`47,68 ms`** (`50k`). Micro-benchmark loopback 127.0.0.1 (không DOM/WAN — _không dùng làm độ trễ thực tế_): `p50=0,80ms`, `p95=1,39ms`; RAM phòng: `998,44 KiB/phòng`; DB batch write thật (`FORCE RLS`): **`1.283,1 batches/s`** | [load-test-report.md §6](docs/05-quality/load-test-report.md#62-độ-trễ-đồng-bộ-bộ-nhớ-phòng--thông-lượng-ghi-db-tách-bạch-ý-nghĩa-đo)        |
| **Wiki Phân cấp, Backlinks ACL & Stale Worker (`GĐ4b`)**    | Tải cây `1k / 10k` trang (full vs lazy `parentId=root&limit=50`), Chromium DOM build, Backlinks `1k` (`OWNER` vs `GUEST`), Worker quét `10k` | Cây `10k`: **`187,27 ms`** full (`7.362.383` B) → **`77,57 ms`** lazy root (**`14.214` B**, **518× nhỏ hơn**), mở nhánh `5` trang **`3.931` B**; Chromium DOM: `202,2 ms` eager `10k` → **`0,6 ms`** lazy root; Backlinks `1k`: `54,02 ms` (`OWNER`) / `48,13 ms` (`GUEST`, `backlinksCount = 0`); Worker quét stale `10k`: **`93,02 ms`** | [load-test-report.md §7](docs/05-quality/load-test-report.md#7-kết-quả-đo-hiệu-năng-gđ4b-wiki-1k--10k-cây-trang-backlinks-acl--stale-worker) |
| **Tìm kiếm Toàn cục Bảo mật ACL (`GĐ5 + Vá & Dọn`)** | Mạng nội bộ Compose (`0` cổng host-mapped, `50k` docs × `100/300/500` scopes, `20×100` & đa kênh `10×200`), `80` hồi quy + `36` câu SHA-256 | **E2E HTTP (`50k`, `node:http TCP_NODELAY + slim + adaptive`, 3 vòng):** `p50=19,44..21,24 ms`, **`p95=24,58..25,35 ms`**, `p99=28,07..31,31 ms`, **`Meilisearch p95=6,74..7,83 ms`** (trước sửa TCP `40ms`/crop: `59,11..60,31 ms`; `adaptive` cũ `63,98..67,92 ms`; `legacy_3x` gốc `90,87..100,68 ms`, V3 `110,25..127,42 ms`). Indexer: `1` worker **`170,2 ev/s`** (`20×100`), đa kênh `10×200`: `1` worker TB `168,9` (`max 183,2 ev/s`, peak `482`) vs **`2` sharded workers** giảm peak queue `4,4×` (**`110`**), TB `149,1 ev/s` (`0` DLQ). `sendMessage` **`7` SQL** (`19,60 ms` / `254,49 ms`, peak `507`); **36 câu VN SHA-256:** **`31/36` (`86,1%`)** | [load-test-report.md §8](docs/05-quality/load-test-report.md#8-kết-quả-đo-hiệu-năng-gđ5-search--mạng-nội-bộ-docker-compose-thật-1k--10k--50k-3-vòng) · [vn-frozen-queries-report.md](docs/05-quality/vn-frozen-queries-report.md) |
| **Kiểm thử Tự động Toàn cục** | Unit + Integration Testcontainers + Playwright E2E + Docker Build | `test:unit` (**`6` files / `31/31` passed**), `test:integration` (`CI=true`, **`10` files / `77/77` passed**: `ci-rls-check`, `tenant-isolation`, `auth-workspace`, `chat-core`, `chat-collab`, `large-channel-gd3c`, `docs-collab`, `otel-outbox-trace`, `wiki`, `search`), Playwright E2E (**`8/8` passed**, `30,7 s`, gồm Search `AbortController` & Two-Tab Refresh), Dockerfiles (`api`/`gateway`/`worker`/`web` **4/4** built) | [search-test-matrix.md](docs/05-quality/search-test-matrix.md) · [CHANGELOG.md](docs/08-project/CHANGELOG.md) |
| **Triển khai Production & Backup/Restore (`GĐ6`)** | Build 4 Docker images, chạy `docker-compose.prod.yml` + Caddy HTTPS, `verify-backup-restore.mjs` | Images (`node:22-alpine`, non-root `uid=100`): `api` `347MB`, `gateway` `292MB`, `worker` `316MB`, `web` `314MB`; Compose smoke test HTTPS/WSS (`__Host-`, HSTS/CSP, chặn `/internal/*`) **passed**; backup/restore vào DB mới (`174.948 B`, `1,05 s`) + `CI-RLS-CHECK` **`0` vi phạm** | [deployment-guide.md](docs/04-operations/deployment-guide.md) |

---

## Showcase Giao diện & Kịch bản Quay GIF Demo

> **Hướng dẫn tự quay nhanh 2 GIF/ảnh minh hoạ (2–3 phút):**
>
> 1. Bật hạ tầng & seed: `docker compose up -d --wait && pnpm build && pnpm db:migrate && pnpm seed:demo`
> 2. Chạy `pnpm dev:api`, `pnpm dev:gateway`, `pnpm dev:worker`, `pnpm dev:web`.
> 3. **Kịch bản GIF 1 — Chat Realtime, Thread, Reaction & Unread (`demo-chat-thread.gif`):** Mở 2 cửa sổ trình duyệt cạnh nhau (`alice.demo@nexushub.local` và `bob.demo@nexushub.local`, mật khẩu `nexushub demo passphrase`) vào `#general`, gửi tin từ Alice, Bob thấy ngay không reload, bấm Reply mở Thread Drawer + React emoji + chỉnh sửa/xoá tin và quan sát badge Unread/Mention trên Sidebar cập nhật tức thì.
> 4. **Kịch bản GIF 2 — Silent TCP Drop & Reconnect Bù tin (`demo-reconnect-catchup.gif`):** Bật DevTools → Network → _Offline_ trên tab Bob, Alice gửi 3 tin nhắn liên tiếp, bật lại _Online_ trên tab Bob → quan sát Gateway heartbeat & `afterSeq` tự bù đủ 3 tin đúng thứ tự `seq` mà không trùng hoặc thiếu.
> 5. **Kịch bản GIF 3 — Soạn thảo Cộng tác 2 Trình duyệt, Offline Merge & Hạ quyền Live (`demo-docs-collab.gif`):** Từ sidebar Workspace, Alice tạo tài liệu cộng tác, Alice & Bob mở cùng `/workspaces/[wsId]/docs/[docId]`, thấy con trỏ Awareness của nhau và chữ nhảy realtime; bật _Offline_ trên tab Bob rồi cả hai cùng gõ (trạng thái chuyển sang `offline`), bật lại _Online_ → toàn bộ nội dung tự hội tụ qua `y-indexeddb` + `SyncStep1/2`; Alice lưu Named Version, thử dán link `javascript:alert(1)` bị chặn, rồi đổi quyền Bob từ `EDITOR` → `VIEWER` → ô soạn thảo của Bob chuyển sang chỉ đọc ngay (`<= 2 s`).
> 6. **Kịch bản GIF 4 — Wiki Phân cấp, DRAFT → PUBLISHED, Stale Verify & Backlinks ACL (`demo-wiki-lifecycle.gif`):** Từ liên kết `Wiki Workspace →`, Alice tạo Space Workspace và Space Kín (`RESTRICTED`), tạo trang `DRAFT` rồi bấm `Xuất bản (Publish)` để Bob vào soạn thảo trực tiếp cùng lúc; Alice xem trước Named Version rồi lưu trữ (`Archive`) trang để ẩn khỏi cây mặc định (vẫn xem lại được khi tick hiện trang lưu trữ); gắn backlink từ trang trong Space Kín tới trang công khai và đăng nhập bằng tài khoản Guest để thấy trang công khai hiển thị `Backlinks (0)` không rò rỉ tài liệu mật.
> 7. **Kịch bản GIF 5 — Tìm kiếm Toàn cục `Cmd+K` Có Dấu/Không Dấu & Thu hồi Tức thời (`demo-global-search.gif`):** Bấm `Cmd+K` (hoặc nút `Tìm kiếm...`), gõ từ khoá tiếng Việt không dấu/chữ `d` (`bao mat he thong`) để thấy kết quả highlight `<mark>` an toàn, chuyển tab lọc (`Tin nhắn`, `Trang Wiki`, `Tài liệu`), bật `Bao gồm lưu trữ` rồi kích hoạt thu hồi quyền Bob khỏi kênh/Space mật — xác nhận tìm kiếm ngay sau đó trả về rỗng `0` rò rỉ kể cả trong `/suggest` và snippet.

- `[Screenshot / GIF Placeholder]`: **Realtime Chat & Thread Sidebar (`docs/02-design/assets/demo-chat-thread.png`)**
- `[Screenshot / GIF Placeholder]`: **Silent Network Drop & Recovery (`docs/02-design/assets/demo-reconnect-catchup.gif`)**
- `[Screenshot / GIF Placeholder]`: **Two-Browser Collaborative Docs & Live Downgrade (`docs/02-design/assets/demo-docs-collab.gif`)**
- `[Screenshot / GIF Placeholder]`: **Hierarchical Wiki Lifecycle & Backlinks ACL (`docs/02-design/assets/demo-wiki-lifecycle.gif`)**
- `[Screenshot / GIF Placeholder]`: **Global ACL Search (`Cmd+K`) & Zero-Leak Revocation (`docs/02-design/assets/demo-global-search.gif`)**

---

## Giới hạn Hiện tại & Lộ trình Tiếp theo

- **Trạng thái vận hành hiện tại — Chạy cục bộ, Triển khai công khai để cuối cùng:** Toàn bộ mã nguồn và kiểm thử (bao gồm cấu hình Docker Compose Production + Caddy TLS nội bộ ở GĐ6 và mạng Compose nội bộ GĐ5 Search) hiện mới chạy và xác minh trên máy cục bộ; **chưa triển khai ra Internet công khai**. Trước khi mở cổng công khai phải hoàn tất toàn bộ danh mục trong [pre-deploy-checklist.md](docs/07-operations/pre-deploy-checklist.md) (`REGISTRATION_MODE`, sao lưu mã hoá off-site với role `BYPASSRLS` bảo vệ chặt, cân chỉnh `mem_limit` Gateway & Meilisearch, `search:reindex` sau khôi phục, nối người nhận cảnh báo, quét cổng ngoài).
- **Phạm vi đã chạy và kiểm chứng cục bộ (GĐ2 → GĐ5 Search & Vá cứng + Cấu hình GĐ6 cục bộ):** Xác thực & Workspace RBAC + `FORCE RLS` (kèm cửa sổ ân hạn `3s` + Web Locks phối hợp refresh đa tab `0021`), Chat Realtime (`O(1)` SQL, Thread, Reaction, Unread, kênh lớn 5.000 TV), Soạn thảo cộng tác TipTap MIT (`51` gói xác minh giấy phép `MIT` tại [dependency-policy.md](docs/06-security/dependency-policy.md)), Wiki phân cấp (`0017`, `0018`, lazy-branch tree, cấm Guest làm owner, ma trận quyền mọi đường vào), **Tìm kiếm Toàn cục ACL GĐ5 (`0019`, `0020`, phân tách 3 khóa Meilisearch + Tenant Token HS256, hậu kiểm PostgreSQL fail-closed, mô hình đe dọa [search-threat-model.md](docs/06-security/search-threat-model.md), `Cmd+K` UI kèm `AbortController`, Indexer gom lô + Prometheus/alerts, CLI `search:reindex` & `search:check-consistency`)**, cùng bộ Dockerfile multi-stage + [docker-compose.prod.yml](docker-compose.prod.yml), [deployment-guide.md](docs/04-operations/deployment-guide.md), [runbook.md](docs/04-operations/runbook.md), và bài kiểm tra khôi phục DB cục bộ ([verify-backup-restore.mjs](scripts/verify-backup-restore.mjs)).
- **Chưa triển khai:** Module **Thông báo hợp nhất (Unified Notifications)** chưa được thực hiện trong giai đoạn này; tính năng tìm kiếm `ARCHIVED` hiện giữ giới hạn an toàn `200` trang gần nhất trên PostgreSQL (`RSK-037`).
- **Vận hành cụm lớn tiếp theo (tuỳ tải):** Kiểm thử tải cụm **multi-Gateway (`≥ 2` node)** vượt mốc `1.000` WS (`RSK-001`, `RSK-008`), mTLS / short-lived token thay `INTERNAL_API_SECRET` tĩnh (`RSK-027`), step-up auth chống distributed brute-force (`RSK-028`).
- **Trần vật lý kênh nóng đơn lẻ (`RSK-018`):** Một kênh đơn tuần tự hoá trên row `channel_sequences` (trung vị `283,81 msg/s` trên `i9-9880H` khi tắt burst, bảo vệ bằng rate limit `10 tin/5s`).
- **Phân biệt môi trường CI:** Kết quả benchmark số hiệu năng đo trên phần cứng cục bộ; Workflow [.github/workflows/ci.yml](.github/workflows/ci.yml) kiểm định tự động lint, typecheck, build, unit, integration (Testcontainers) và Playwright E2E.
