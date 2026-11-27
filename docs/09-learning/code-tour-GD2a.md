# Code Tour GĐ2a — Nền tảng Kỹ thuật NexusHub

**Đối tượng đọc:** Chính tác giả / người vận hành hệ thống một thành viên (dùng để ôn tập kiến trúc thực tế và tự bảo vệ thiết kế khi phỏng vấn hoặc vận hành).  
**Phạm vi:** Cấu trúc Monorepo, Database Multi-tenant (`FORCE RLS` + 2 DB Roles), Outbox & W3C TraceContext, Bảo trì Partition, và Health/Metrics cơ sở.

---

## 1. Sơ đồ Luồng Dữ liệu Qua Các Lớp (Request Flow — Đường Ghi Chuẩn GĐ2a)

```mermaid
flowchart LR
  WEB["apps/web (Next.js 15)"] -->|"REST + Auth (GĐ2b+)"| API["apps/api (NestJS Modular Monolith)"]
  API -->|"1. withTenantTx(workspaceId)"| DB_APP["packages/db (app_rls_user)"]
  DB_APP -->|"2. SET LOCAL app.workspace_id\n3. FORCE RLS Check\n4. INSERT messages + outbox_events (trace_id)"| PG[("PostgreSQL 16\nPartitioned messages")]
  WORKER["apps/worker (worker_system_user, NOBYPASSRLS)"] -->|"5. Poll outbox_events (SKIP LOCKED)\n6. runWithTraceParent(trace_id)"| PG
  WORKER -->|"7. Publish topic"| REDIS[("Redis 7")]
  REDIS -->|"8. Sub & Push WS"| GW["apps/gateway (ws)"]
  API & GW & WORKER -->|"/metrics + Pino + OTel"| OBS["Prometheus / OTel Collector"]
```

---

## 2. 7 Tệp & Hàm Quan Trọng Nhất Trong GĐ2a (Vì sao thiết kế như vậy?)

1. **`packages/db/migrations/0001_roles_and_core.sql` — 2 DB Roles đều `NOBYPASSRLS` & Phân vùng `messages`**
   - *Làm gì:* Tạo 2 role `app_rls_user` và `worker_system_user`, bật `ENABLE` + `FORCE ROW LEVEL SECURITY` trên mọi bảng có `workspace_id`, phân vùng bảng `messages` theo tháng (`PARTITION BY RANGE (created_at)`), tạo hàm `SECURITY DEFINER` `public.ensure_messages_partitions(INT)` và policy hẹp `worker_outbox_access` trên `outbox_events`.
   - *Tại sao:* Không dùng `BYPASSRLS` toàn cục cho `worker_system_user` giúp áp dụng đúng nguyên tắc **Least Privilege**: ngay cả khi worker SQL pool gặp lỗi hoặc bị lợi dụng, nó cũng bị PostgreSQL chặn cứng `permission denied` nếu cố đọc bảng `messages` hoặc `channels`.

2. **`packages/db/src/tenant-tx.ts` — Hàm `withTenantTx`**
   - *Làm gì:* Bọc toàn bộ callback truy cập DB trong `BEGIN ... COMMIT` (hoặc `ROLLBACK` khi lỗi) và thực thi `SELECT set_config('app.workspace_id', $1, true)` ngay đầu transaction.
   - *Tại sao:* Tham số thứ 3 là `true` (`SET LOCAL`) đảm bảo biến phiên tự biến mất ngay khi transaction kết thúc, tránh rò rỉ `workspace_id` sang request khác trên cùng connection pool (`pg.Pool`).

3. **`apps/api/src/database/database.service.ts` — `DatabaseService`**
   - *Làm gì:* Quản lý `pg.Pool` kết nối bằng `app_rls_user` trong NestJS và phơi bày `withTenant(workspaceId, fn)` để các module nghiệp vụ ở GĐ2b–GĐ5 không gọi trực tiếp query trần.
   - *Tại sao:* Ép mọi truy vấn nghiệp vụ đi qua một cổ chai duy nhất dễ kiểm tra bằng code review và static analysis.

4. **`apps/api/src/outbox/outbox.service.ts` — `OutboxService.enqueue`**
   - *Làm gì:* Ghi sự kiện vào `outbox_events` ngay trong cùng transaction với dữ liệu nghiệp vụ, tự động gọi `getActiveTraceParent()` từ `@nexushub/observability` để lưu chuỗi W3C `traceparent` vào cột `trace_id`.
   - *Tại sao:* Đảm bảo 2 mục tiêu cùng lúc: không bao giờ mất sự kiện sau `COMMIT` (Transactional Outbox), và không bị đứt gãy Distributed Trace khi Worker chạy bất đồng bộ ở tiến trình khác.

5. **`apps/worker/src/outbox-relay.ts` — `processOutboxBatch`**
   - *Làm gì:* Dùng `worker_system_user` chạy `FOR UPDATE SKIP LOCKED` đọc lô sự kiện `PENDING`, phục hồi OpenTelemetry parent span qua `runWithTraceParent(row.traceId, ...)` và publish lên Redis, sau đó cập nhật trạng thái `SENT`.
   - *Tại sao:* `SKIP LOCKED` cho phép chạy nhiều instance Worker song song mà không giẫm chân nhau, còn `runWithTraceParent` giúp trên Grafana/Tempo xem được liền mạch 1 trace từ HTTP API đến Worker.

6. **`apps/worker/src/partition-maintenance.ts` — `ensureFuturePartitions`**
   - *Làm gì:* Định kỳ (lúc khởi động và cron hàng ngày) gọi `SELECT public.ensure_messages_partitions($1)` (mặc định 3 tháng tới) dưới `worker_system_user`.
   - *Tại sao:* Tránh sự cố đầu tháng PostgreSQL từ chối toàn bộ tin nhắn chat mới vì thiếu partition tương ứng, mà vẫn không cần trao quyền `CREATE TABLE` hay sở hữu bảng cho `worker_system_user` nhờ `SECURITY DEFINER`.

7. **`tests/integration/ci-rls-check.test.ts` & `tests/integration/tenant-isolation.test.ts`**
   - *Làm gì:* Dựng PostgreSQL thật bằng Testcontainers, kiểm chứng tự động 100% bảng có `workspace_id` trong `pg_class` đều bật `relrowsecurity = true AND relforcerowsecurity = true`, test cô lập đọc/ghi/xoá giữa Workspace A và Workspace B, và test từ chối `worker_system_user` đọc bảng tenant.
   - *Tại sao:* Con người (hoặc AI) rất dễ quên 2 dòng `ENABLE/FORCE ROW LEVEL SECURITY` khi viết migration mới ở GĐ2b–GĐ5; test này chặn lỗi đó ngay trên CI.

---

## 3. Các Đánh đổi Đáng Chú Ý trong GĐ2a

- **Tạo sẵn function `SECURITY DEFINER` vs trao `BYPASSRLS` cho Worker:** Tạo thêm DDL function hơi rườm rà hơn, nhưng khoá chặt quyền của `worker_system_user` ở mức tối thiểu tuyệt đối.
- **`pnpm-workspace.yaml` overrides + nâng cấp `drizzle-orm` `0.45.4` & `zod` `4.6.7`:** Giữ được cổng CI `pnpm audit --audit-level=high` xanh `0` high/critical ngay từ GĐ2a, nhưng đòi hỏi kiểm thử tích hợp chặt vì thư viện nâng bản vá hành vi bọc lỗi (ví dụ `DrizzleQueryError` đẩy PG code `42501` xuống `.cause`).
- **Gateway & Web chỉ dựng khung kết nối tối thiểu ở GĐ2a:** `apps/gateway` đóng kết nối WS với mã `1008 AUTH_NOT_ENABLED_IN_GD2A` và `apps/web` chỉ có trang trạng thái + `/api/health` — đánh đổi này giữ PR GĐ2a gọn, không viết sớm tính năng Auth/Chat trước cổng kiểm soát.

---

## 4. 8 Câu hỏi Tự Kiểm Tra (Kèm Gợi ý Trả lời)

1. **Tại sao `withTenantTx` dùng `set_config('app.workspace_id', $1, true)` thay vì `SET app.workspace_id`?**
   - *Trả lời:* Tham số `true` tương đương `SET LOCAL`, chỉ có hiệu lực trong transaction hiện tại. Nếu dùng `SET` mức session trên `pg.Pool`, connection được trả về pool sẽ mang theo `workspace_id` của tenant cũ sang request tiếp theo nếu code quên reset.
2. **Tại sao phải bật cả `ENABLE ROW LEVEL SECURITY` lẫn `FORCE ROW LEVEL SECURITY` — nhưng tại sao điều đó vẫn chưa đủ nếu kết nối nhầm role?**
   - *Trả lời:* Theo mặc định PostgreSQL, chủ sở hữu bảng (table owner) bỏ qua RLS nếu chỉ bật `ENABLE`. Bật thêm `FORCE` ép cả table owner cũng phải đi qua policy. **Tuy nhiên, `SUPERUSER` và role có thuộc tính `BYPASSRLS` vẫn bỏ qua `FORCE ROW LEVEL SECURITY`!** Vì vậy ứng dụng **không bao giờ** kết nối DB bằng các role đó: ngoài `CI-RLS-CHECK` xác nhận `rolsuper = false AND rolbypassrls = false` cho `app_rls_user` / `worker_system_user`, cả `apps/api` (`DatabaseService.onModuleInit`) và `apps/worker` (`bootstrap`) đều chạy `assertNonBypassRlsConnection(...)` lúc khởi động để fail-fast nếu chuỗi kết nối bị cấu hình nhầm sang superuser hoặc `BYPASSRLS`.
3. **Nếu `worker_system_user` có `NOBYPASSRLS`, làm sao Outbox Relay vẫn đọc được `outbox_events` của nhiều workspace cùng lúc?**
   - *Trả lời:* Nhờ `GRANT SELECT, UPDATE ON outbox_events TO worker_system_user` kết hợp với một RLS policy riêng `CREATE POLICY worker_outbox_access ON outbox_events FOR ALL TO worker_system_user USING (true) WITH CHECK (true)`. Các bảng tenant khác (`messages`, `channels`, ...) hoàn toàn không có GRANT hay policy này.
4. **Làm sao `worker_system_user` tạo được partition mới cho `messages` khi không phải chủ sở hữu bảng?**
   - *Trả lời:* Thông qua hàm PL/pgSQL `public.ensure_messages_partitions(months_ahead INT)` khai báo `SECURITY DEFINER` (chạy dưới quyền owner tạo migration, có kiểm soát tham số đầu vào `1..12` tháng và `SET search_path = public, pg_temp`).
5. **Chuyện gì xảy ra nếu một migration ở GĐ3 tạo bảng `reactions` có cột `workspace_id` nhưng quên bật RLS?**
   - *Trả lời:* `tests/integration/ci-rls-check.test.ts` truy vấn `information_schema.columns` nối với `pg_class` trên PostgreSQL thật; phát hiện bảng có `workspace_id` thiếu `relrowsecurity` hoặc `relforcerowsecurity` sẽ làm fail pipeline CI ngay trước khi merge.
6. **Tại sao lại lưu `trace_id` (W3C `traceparent`) vào bảng `outbox_events` thay vì chỉ log `requestId`?**
   - *Trả lời:* `outbox_events` tách rời transaction API với vòng lặp Worker chạy bất đồng bộ. Lưu `traceparent` cho phép Worker tái tạo `context` bằng `propagation.extract` (`runWithTraceParent`), biến API span và Worker span thành **cùng một Distributed Trace**.
7. **Chi phí `FORCE RLS` + `SET LOCAL` + `channel_members` lookup vừa đo ở Baseline GĐ2a là bao nhiêu?**
   - *Trả lời:* Đo trên `app_rls_user` qua 300 vòng ghi thật (sau 20 vòng warmup): `sqlStatementsPerWrite = 7` (ổn định), `p50 = 3.272 ms`, `p95 = 4.732 ms`, `p99 = 6.549 ms` (xem [baseline-rls.md](../05-quality/baseline-rls.md)).
8. **Nếu `pnpm audit --audit-level=high` báo lỗi ở gói bắc cầu mà gói cha chưa phát hành bản mới, cách xử lý chuẩn trong repo này là gì?**
   - *Trả lời:* Cập nhật các gói trực tiếp trước (`drizzle-orm`, `zod`, `@opentelemetry/*`), với gói bắc cầu không phá API thì khai báo `overrides:` trong `pnpm-workspace.yaml` (lưu ý từ pnpm v12 cấu hình này đặt ở `pnpm-workspace.yaml`, không đặt ở `package.json`), sau đó chạy lại toàn bộ unit/integration tests và build.
