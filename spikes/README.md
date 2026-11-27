# Technical Spikes (Throwaway Prototypes) — NexusHub

Thư mục này chứa mã nguồn thử nghiệm **bỏ đi được** (throwaway prototypes) dùng để kiểm chứng các giả định kiến trúc rủi ro cao trước khi xây dựng mã nguồn sản phẩm. Không import code từ thư mục này vào `apps/`.

## Cấu trúc
- `docker-compose.yml`: PostgreSQL 16 (`15432`), Redis 7.2 (`16379`), và Meilisearch 1.12 (`17700`, profile `search`).
- `spike-01-chat-outbox/`: Kiểm chứng Store-First + Outbox Relay (`SKIP LOCKED`) + `SIGKILL` Gateway sau commit + Heartbeat `last_seq` + Kênh nóng 5.000 `channel_members`.
- `spike-02-yjs-compaction/`: Kiểm chứng Yjs đa Gateway (`loadingRooms` + `gw_sync_step1`) + Compaction 200ms (`pg_advisory_xact_lock` + `id = ANY($mergedIds)`) + `SIGKILL` buffer 400ms + `EDITOR→VIEWER` revoke + TipTap MIT Comment Mark.
- `spike-03-search-acl/`: Kiểm chứng Search ACL fail-closed 0ms + Out-of-order events + Phân trang sau post-check + Tiếng Việt `đ/Đ` (5 mẫu) + Guest isolation.

## Cách chạy lại
```bash
# 1. Khởi động Postgres & Redis cho Spike 1 & 2
docker compose -f spikes/docker-compose.yml up -d --wait postgres redis

cd spikes/spike-01-chat-outbox && pnpm install && node --experimental-strip-types run-spike-01.ts
cd spikes/spike-02-yjs-compaction && pnpm install && node --experimental-strip-types run-spike-02.ts

# 2. Bật thêm Meilisearch cho Spike 3
docker compose -f spikes/docker-compose.yml --profile search up -d --wait meilisearch
cd spikes/spike-03-search-acl && pnpm install && node --experimental-strip-types run-spike-03.ts

# 3. Dọn dẹp
docker compose -f spikes/docker-compose.yml --profile search down
```

## Báo cáo & Dữ liệu thô
- Báo cáo phân tích: [docs/05-quality/spike-report.md](../docs/05-quality/spike-report.md)
- Logs thô nguyên văn: [docs/05-quality/spike-raw-logs/](../docs/05-quality/spike-raw-logs/)
