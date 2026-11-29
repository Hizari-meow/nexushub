# Biên bản Review PR & Cổng Giai đoạn 2a (Nền tảng Kỹ thuật) — NexusHub

**Nhánh PR:** `feat/PLAT-001-gd2a-foundation` → `main`  
**Ngày review:** 2026-11-27  
**Vai trò tham gia:** `[VAI: Reviewer]`, `[VAI: Security Engineer]`, `[VAI: QA Engineer]`, `[VAI: Tech Lead / Scrum Master]`  
**Kết luận cổng:** **CHẤP NHẬN VỚI CÁC GHI NHẬN TỒN ĐỌNG (Pass with Recorded Findings — sẵn sàng dừng chờ duyệt sang GĐ2b)**

---

## 1. Bảng Kiểm Tra Chứng Cứ Thực Thi (CI GitHub đã xanh tại `6311e54`; các nâng cấp & bổ sung sau đó đã chạy cục bộ)

> **Ghi nhận trung thực:**
> - **Trên GitHub Actions (`ubuntu-latest`):** Workflow `ci.yml` Run #1 trên commit `6311e54` đã chạy xanh (`Status: Success`, `1m 58s`, có 1 warning non-fatal về actions target Node 20 chuyển sang Node 24).
> - **Sau `6311e54` (nâng cấp Nhóm a/b/Vitest 5, khoá partition con & migration dưới `nexushub_schema_owner`):** Các kết quả dưới đây **đã chạy cục bộ** và chờ push để GitHub Actions xác nhận lượt mới.

| Hạng mục kiểm tra | Lệnh thực thi | Kết quả quan sát được |
|---|---|---|
| Lint & Format | `pnpm lint && pnpm format:check` | Exit `0`, `All matched files use Prettier code style!` |
| TypeScript Strict | `pnpm typecheck` | Exit `0` trên toàn bộ 8 workspace projects |
| Kiểm tra thư viện cấm (`RSK-013`) | `pnpm audit:deps` | `Checked 8 package manifests: 0 forbidden dependencies.` |
| Quét lỗ hổng npm | `pnpm audit --audit-level=high` | Exit `0` (`0` high, `0` critical; còn `7` moderate) |
| Unit Tests | `pnpm test:unit` | `2` files passed (`4/4` tests: `@nexushub/shared`, `@nexushub/observability`) |
| Build toàn monorepo | `pnpm build` | Exit `0` (`packages/*`, `apps/api`, `apps/gateway`, `apps/worker`, `apps/web` Next.js `15.5.29`) |
| Integration Tests (Testcontainers PG + Redis) | `pnpm test:integration` | `3` files passed (`9/9` tests: `ci-rls-check`, `tenant-isolation`, `otel-outbox-trace`) |
| DB Migration & Baseline RLS | `pnpm db:migrate && node --experimental-strip-types scripts/run-baseline-rls.ts` | `0001_roles_and_core.sql` áp dụng; 300 vòng `app_rls_user`: `7` SQL/lần ghi, `p50 = 3.272 ms`, `p95 = 4.732 ms`, `p99 = 6.549 ms` |
| Runtime Smoke Test (`/healthz`, `/readyz`, `/metrics`, `SIGTERM`) | Khởi chạy `apps/api`, `apps/gateway`, `apps/worker` | Cả 3 trả `200` đầy đủ và thoát `SIGTERM` với `gracefulExitCode: 0` |

---

## 2. Các Phát Hiện Thực Tế Trong Quá Trình Review (Không Chấm "Đạt" Suông)

### 2.1 Phát hiện đã phát hiện & sửa ngay trước khi gộp PR
1. **`[BUG / Graceful Shutdown]` `apps/api` thoát mã lỗi `1` khi nhận `SIGTERM`:**
   - *Nguyên nhân:* `apps/api/src/main.ts` gọi `app.enableShutdownHooks()` đồng thời tự đăng ký `process.on("SIGTERM", shutdown)` khiến `app.close()` chạy hai lần và `pg.Pool.end()` ném ngoại lệ ở lần thứ hai.
   - *Khắc phục:* Bỏ trùng lặp hook và thêm guard `isShuttingDown`; xác minh lại bằng smoke test thật đạt `gracefulExitCode: 0`.
2. **`[Security / Dependencies]` 13 lỗ hổng High/Critical khi kiểm tra `pnpm audit` lần đầu:**
   - *Nguyên nhân:* Các phiên bản đầu có `drizzle-orm < 0.45.2` (SQL identifier injection CVE), `zod < 4.6.6`, `postcss`, `tinypool`, `undici`, `@opentelemetry/propagator-jaeger`, `@fastify/busboy`. Ngoài ra `pnpm-workspace.yaml` mới là nơi pnpm v12 đọc `overrides` (không phải `package.json`).
   - *Khắc phục:* Nâng cấp `drizzle-orm` `0.45.4`, `zod` `4.6.7`, `@opentelemetry/*` `2.12.0` + `overrides` trong `pnpm-workspace.yaml`, đồng thời cập nhật test RLS kiểm tra cả `err.cause.code === "42501"` của `drizzle-orm` mới. Đạt `0` high/critical.
3. **`[Security / Least Privilege]` Thắt chặt `worker_system_user` bỏ `BYPASSRLS` toàn cục:**
   - *Khắc phục:* Chỉnh migration `0001_roles_and_core.sql` đặt `NOBYPASSRLS` cho cả hai role, cấp policy hẹp `worker_outbox_access` trên `outbox_events` và hàm `SECURITY DEFINER` `ensure_messages_partitions(INT)`, kèm test khẳng định `worker_system_user` bị `permission denied` khi đọc `messages` và `channels`; đồng bộ lại `ADR-0005`, `ADR-0002`, `data-model.md`, `decision-briefs.md`.

### 2.2 Tồn đọng kỹ thuật có chủ đích — Chuyển sang Backlog GĐ2b+ (Known Limitations)
1. **Cảnh báo ESLint Next.js plugin ở `apps/web`:** Khi chạy `next build`, Next.js cảnh báo `The Next.js plugin was not detected in your ESLint configuration`. Chưa chặn build GĐ2a vì chưa có UI phức tạp; **bắt buộc bổ sung `@next/eslint-plugin-next` trong GĐ2b** trước khi viết màn hình Auth/Chat.
2. **`pnpm audit` vẫn còn 7 lỗ hổng mức `moderate`:** Pipeline hiện đặt ngưỡng `--audit-level=high` theo thông lệ CI; cần rà soát lại các gói `moderate` khi cập nhật Next/ESLint ở GĐ2b+.
3. **Các profile Docker mở rộng (`search`, `storage`, `observability`, `loadtest`) chưa chạy thử runtime:** Mới xác minh cú pháp YAML và chạy thật profile `core` (`nexushub_pg`, `nexushub_redis`). Các container còn lại sẽ khởi chạy và đo thực tế từ GĐ3–GĐ6 khi có module tiêu thụ tương ứng.
4. **Cổng WebSocket `apps/gateway` đóng kết nối `1008 AUTH_NOT_ENABLED_IN_GD2A`:** Chưa có xác thực One-time WS Ticket, kiểm tra `Origin` hay test CSWSH — đây là đầu việc cốt lõi đầu tiên của GĐ2b (`AUTH-001..003`).
5. **Baseline RLS mới đo đơn luồng 1 writer (`300` vòng):** Chưa kiểm chứng tranh chấp kênh nóng (`RSK-018`) và bất biến `O(1)` ở 3 cỡ kênh `50/500/5.000` (`NFR-03`) — thuộc phạm vi GĐ3.
