# NexusHub

Nền tảng cộng tác nội bộ cho doanh nghiệp quy mô **50–5.000 nhân sự**: Chat thời gian thực, Soạn thảo cộng tác (TipTap MIT + Yjs CRDT), Wiki đáng tin cậy (Owner, Xác minh, Stale, Archive), và Tìm kiếm toàn cục kiểm soát quyền đọc 0ms.

---

## Kiến trúc Tổng quan

```mermaid
flowchart LR
  Web["apps/web (Next.js App Router)"] -->|HTTP REST| API["apps/api (NestJS Modular Monolith)"]
  Web -->|WSS /ws/chat & /ws/docs| GW["apps/gateway (WebSocket Process)"]
  API -->|app_rls_user: SET LOCAL + FORCE RLS| PG[("PostgreSQL 16 (Partitioned)")]
  API -->|Cache / Tickets / Rate limit| Redis[("Redis 7.2")]
  Worker["apps/worker (Outbox & Partition)"] -->|worker_system_user: Least Privilege| PG
  Worker -->|Pub/Sub & Streams| Redis
  Worker -->|Index| Meili[("Meilisearch 1.12")]
```

- **Monorepo (`pnpm workspaces`):**
  - `apps/web`: Next.js App Router + Tailwind CSS
  - `apps/api`: NestJS Modular Monolith (`app_rls_user` với `FORCE ROW LEVEL SECURITY`)
  - `apps/gateway`: Realtime WebSocket Gateway (`/ws/chat` & `/ws/docs/:docId`)
  - `apps/worker`: Outbox Relay (lan truyền OpenTelemetry `trace_id`), Partition Maintenance (`ensure_messages_partitions`)
  - `packages/shared`: Kiểu dữ liệu, Zod schema, hằng số (`LARGE_CHANNEL_THRESHOLD = 300`, giới hạn `5000`)
  - `packages/db`: Drizzle ORM, SQL migrations, `withTenantTx` (`set_config` transaction-local)
  - `packages/observability`: Pino logger (che token/mật khẩu), Prometheus `/metrics`, OpenTelemetry W3C TraceContext
- Tài liệu thiết kế chi tiết xem tại [docs/](docs/).

---

## Cấu hình Máy Tối thiểu

| Mục | Tối thiểu để chạy `core` + dev | Khuyến nghị cho chạy đủ `extra` + k6 test tải |
|---|---|---|
| **CPU** | 4 cores / 8 threads | 8 cores / 16 threads |
| **RAM** | **8 GB** (chỉ chạy profile `core`) | **16–32 GB** (khi chạy kèm Meilisearch, MinIO, OTel/Prom/Grafana, Testcontainers) |
| **Ổ đĩa trống** | 10 GB | 20 GB+ |
| **Phần mềm** | Node.js `>= 22`, pnpm `>= 9`, Docker Desktop / Docker Engine + Compose v2 | — |

---

## Hướng dẫn Chạy Môi trường Dev

### 1. Chuẩn bị biến môi trường & cài phụ thuộc
```bash
cp .env.example .env
pnpm install
```

### 2. Khởi động Hạ tầng Docker theo Profile
`docker-compose.yml` tách rõ các profile để tránh ngốn RAM không cần thiết trên máy cá nhân:
- **`core` (mặc định trong `.env`):** PostgreSQL 16 (`5436`) + Redis 7.2 (`6382`)
- **`search`:** Meilisearch 1.12 (`7702`)
- **`storage`:** MinIO S3 (`9004` / Console `9005`)
- **`observability`:** OpenTelemetry Collector (`4317`/`4318`), Prometheus (`9092`), Grafana (`3006`)
- **`extra`:** Bật toàn bộ `search` + `storage` + `observability`
- **`loadtest`:** Container `k6`

```bash
# Một lệnh chạy môi trường lõi (core: Postgres + Redis)
docker compose up -d --wait

# Hoặc bật thêm tìm kiếm / lưu trữ / observability khi cần:
docker compose --profile observability up -d
docker compose --profile extra up -d
```

### 3. Build, Migrate & Chạy Kiểm thử
```bash
pnpm build
pnpm db:migrate

# Kiểm tra chất lượng
pnpm lint
pnpm format:check
pnpm typecheck
pnpm audit:deps
pnpm test:unit
pnpm test:integration   # Chạy Testcontainers + CI-RLS-CHECK + Tenant Isolation + OTel Trace
```

---

## Quy ước Đóng góp (Contributing)
- **Git workflow:** Trunk-based, nhánh ngắn `feat/<STORY-ID>-...` hoặc `fix/...`, commit theo **Conventional Commits** (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- **Pull Request:** Sử dụng mẫu [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md); phải chạy xanh CI (`lint`, `typecheck`, `test:unit`, `test:integration`, `CI-RLS-CHECK`, `build`, `audit:deps`) và điền đủ Reviewer Checklist trước khi merge.

---

## Phần Còn Mock / Giả định ở Giai đoạn Hiện tại (GĐ2a)
- **GĐ2a chỉ mới dựng nền tảng kỹ thuật** (`Monorepo`, `Drizzle + 2 DB Roles + FORCE RLS`, `withTenantTx`, `Observability`, `CI`, `Testcontainers`): chưa có Auth/Workspace UI/WS Ticket (thuộc **GĐ2b**), chưa có nghiệp vụ Chat/Docs/Wiki/Search (thuộc **GĐ3–GĐ5**).
- Các cổng tích hợp ngoài như **OIDC SSO** (`FR-AUTH-02`) và **Virus Scan adapter** (`Đợt 2`) được thiết kế dưới dạng interface/mock adapter cho môi trường local.
- Thư mục `spikes/` chứa mã thử nghiệm độc lập ở giai đoạn kiểm chứng giả định; **không** dùng lại trong `apps/` hay `packages/`.
