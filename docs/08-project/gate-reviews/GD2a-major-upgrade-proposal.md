# Đề xuất & Nhật ký Nâng cấp Phiên bản Major Thư viện Trước Khi Vào GĐ2b — NexusHub

**Người lập:** `[VAI: Tech Lead / Scrum Master]`, `[VAI: Solution Architect]`, `[VAI: Security Engineer]`  
**Ngày kiểm tra npm registry:** 2026-11-27 (`npm view <pkg> time / dist-tags / peerDependencies`)  
**Quyết định đã chốt:** **Phương án A điều chỉnh** (sau khi GitHub Actions CI Run #1 tại `6311e54` xanh hoàn toàn sau `1m 58s`; lưu ý runner có warning non-fatal `actions/checkout@v4`, `setup-node@v4`, `pnpm/action-setup@v4` target Node 20 đang chuyển sang Node 24).

---

## 1. Kiểm tra Ngày Phát hành (>= 2 tuần) & Breaking Changes TRƯỚC Khi Cài Đặt

Mốc đối chiếu hiện tại: **`2026-11-27`** (bản ưu tiên ≥ 2 tuần phải phát hành `<= 2026-11-13`).

### Nhóm (a): `eslint 10` + `@eslint/js 10` + `next 16` + `@next/eslint-plugin-next`
| Thư viện | Bản cũ | Bản mới chọn | Ngày phát hành (npm `time`) | Tuổi bản phát hành | Breaking changes đã đọc & tác động lên NexusHub |
|---|---|---|---|---|---|
| `eslint` | `9.39.5` | **`10.15.0`** | `2026-11-13T21:33:34Z` | **14 ngày (≥ 2 tuần)** | Bỏ hoàn toàn `.eslintrc*` cũ, chỉ hỗ trợ Flat Config (`eslint.config.mjs` — repo đã dùng sẵn); yêu cầu Node `^20.19.0 \|\| ^22.13.0 \|\| >=24`. |
| `@eslint/js` | `9.39.5` | **`10.0.1`** | `2026-02-06T22:34:56Z` | **> 9 tháng** | Yêu cầu peer `eslint ^10.0.0`. |
| `next` | `15.5.29` | **`16.4.6`** | `2026-11-09T20:33:38Z` | **18 ngày (≥ 2 tuần)** | **Bỏ lệnh `next lint` và không tự chạy ESLint trong `next build`**; bỏ khóa `eslint` trong `next.config.ts` (repo không dùng); yêu cầu Node `>= 20.9.0`, React `^19.0.0` (repo đang dùng `19.3.1`). Vì `next build` không tự chạy lint nữa, CI bắt buộc chạy `pnpm lint` tường minh (`.github/workflows/ci.yml` đã có). |
| `@next/eslint-plugin-next` | *(chưa cài)* | **`16.4.6`** | `2026-11-09T20:22:45Z` | **18 ngày (≥ 2 tuần)** | Gắn trực tiếp vào `eslint.config.mjs` (scoped cho `apps/web/**/*.{ts,tsx}`) để xử lý tồn đọng cảnh báo thiếu Next.js ESLint plugin từ GĐ2a. |

### Nhóm (b): `NestJS 12` (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express`)
| Thư viện | Bản cũ | Bản mới chọn | Ngày phát hành (npm `time`) | Tuổi bản phát hành | Breaking changes đã đọc & tác động lên NexusHub |
|---|---|---|---|---|---|
| `@nestjs/core` | `11.2.12` | **`12.5.0`** *(không lấy `12.6.3` mới 1 ngày)* | `2026-11-12T13:13:48Z` | **15 ngày (≥ 2 tuần)** | Đẩy mạnh ESM chuẩn (`tsconfig.base.json` của repo đã là `NodeNext`), bổ sung phát hiện xung đột route khi khởi động và hỗ trợ Standard Schema. `12.6.3` mới ra ngày `2026-11-26` (1 ngày) nên cố định `12.5.0` để đảm bảo tiêu chuẩn ≥ 2 tuần. |
| `@nestjs/common` | `11.2.12` | **`12.5.0`** | `2026-11-12T13:13:16Z` | **15 ngày (≥ 2 tuần)** | Yêu cầu `rxjs ^7.1.0`, `reflect-metadata ^0.1.12 \|\| ^0.2.0` (repo đều thoả mãn). |
| `@nestjs/platform-express` | `11.2.12` | **`12.5.0`** | `2026-11-12T13:13:50Z` | **15 ngày (≥ 2 tuần)** | Đồng bộ `^12.0.0` với `core` và `common`. |

### Đánh giá Nhóm không nâng & `Vitest 5`
- **KHÔNG nâng** `ioredis` (giữ `5.11.1`), `pino` (giữ `9.14.0`), `typescript` (giữ `5.9.3` vì `@typescript-eslint/eslint-plugin@8.74.0` giới hạn `typescript <6.1.0`), `drizzle-orm` (giữ `0.45.4` vì `1.0` mới là `rc.6`).
- **`vitest`:** Đang dùng `3.2.7` ổn định. Bản `5.1.0` phát hành `2026-11-02` (25 ngày, trong khi `5.1.2` mới ra `2026-11-25` — chỉ 2 ngày). Breaking changes của Vitest 5 gồm bật `clearMocks: true` mặc định, yêu cầu `vite >= 6.4`, Node `>= 22.12.0`, và đổi thư mục output report sang `.vitest/`. **Quyết định đánh giá sau khi hoàn tất xong Nhóm (a) và Nhóm (b)** — ghi kết luận cụ thể ở Mục 3 bên dưới.

---

## 2. Kết quả Nâng cấp Thực tế Theo Từng Nhóm

### 2.1 Nhóm (a): `eslint 10.15.0` + `@eslint/js 10.0.1` + `next 16.4.6` + `@next/eslint-plugin-next 16.4.6` (**ĐÃ CHẠY & PASS**)
- **Vấn đề phát hiện khi nâng và đã xử lý ngay:**
  1. `eslint@10` (`no-useless-assignment`) bắt lỗi gán thừa `let rows: OutboxRow[] = [];` tại `apps/worker/src/outbox-relay.ts` → đã bỏ giá trị khởi tạo thừa.
  2. `@next/eslint-plugin-next` báo không tìm thấy thư mục `pages/` ở root monorepo cho rule `no-html-link-for-pages` → đã cấu hình `settings: { next: { rootDir: "apps/web" } }` và tắt `"@next/next/no-html-link-for-pages": "off"` (repo chỉ dùng Next App Router).
  3. **Next.js `16.4.6` Turbopack** crash `PostCssTransformedAsset` (`node process exited before we could connect to it with exit status: 0`) khi `apps/web/postcss.config.mjs` dùng cú pháp mảng `plugins: ["@tailwindcss/postcss"]` → đã chuyển sang cú pháp object `plugins: { "@tailwindcss/postcss": {} }`, Turbopack biên dịch thành công (`Compiled successfully in 3.4s`).
- **Kết quả kiểm tra cục bộ sau nâng cấp Nhóm (a):** `pnpm audit --audit-level=high` (`0` high/critical), `pnpm build`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm audit:deps`, `pnpm test:unit` (`4/4`), `pnpm test:integration` (`3` files / `13/13`), smoke test 4 dịch vụ (`api`, `gateway`, `worker`, `web`) đều pass.

### 2.2 Nhóm (b): `NestJS 12.5.0` (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express`) (**ĐÃ CHẠY & PASS**)
- **Ghi nhận thực tế:**
  - Cố định đúng phiên bản `12.5.0` (`2026-11-12`, ≥ 2 tuần) thay vì `12.6.3` (`2026-11-26`, mới 1 ngày).
  - Tương thích hoàn toàn với `TypeScript 5.9.3` (`experimentalDecorators` + `emitDecoratorMetadata` + `NodeNext`), `DatabaseService.onModuleInit` (`assertNonBypassRlsConnection`), `OnModuleDestroy` và `OutboxService`.
- **Kết quả kiểm tra cục bộ sau nâng cấp Nhóm (b):** `pnpm audit --audit-level=high` (`0` high/critical), `pnpm build`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm audit:deps`, `pnpm test:unit` (`4/4`), `pnpm test:integration` (`3` files / `13/13`), smoke test 4 dịch vụ (`api`, `gateway`, `worker`, `web`) đều pass.

### 2.3 Quyết định & Kết quả `Vitest 5.1.0` (**ĐÃ NÂNG & PASS**)
- **Lý do cụ thể nâng `vitest` từ `3.2.7` lên `5.1.0` (phát hành `2026-11-02`, 25 ngày tuổi ≥ 2 tuần; không lấy `5.1.2` mới 2 ngày):**
  1. `vitest 5.1.0` loại bỏ `tinypool` khỏi dependency trực tiếp, giúp xoá được workaround `overrides.tinypool` trong `pnpm-workspace.yaml` và giảm tổng cảnh báo `pnpm audit` từ `7 moderate` xuống còn `4 moderate` (`0` high/critical).
  2. Bật `clearMocks: true` mặc định, giúp ngăn rò rỉ trạng thái mock giữa các test case trước khi viết hàng loạt unit test Auth/RBAC ở GĐ2b–GĐ5.
  3. Cả Nhóm (a) và Nhóm (b) đã chạy ổn định, và repo hiện mới chỉ có `5` tệp test nên chi phí chuyển đổi gần như bằng 0.
- **Kết quả kiểm tra cục bộ sau nâng cấp `Vitest 5.1.0`:**
  - `pnpm audit --audit-level=high`: Exit `0` (`0` high/critical, `4` moderate).
  - `pnpm build && pnpm lint && pnpm format:check && pnpm typecheck && pnpm audit:deps && pnpm test:unit`: Exit `0` (`2` files / `4/4` unit tests pass trong `649 ms`).
  - `pnpm test:integration` (Testcontainers): Exit `0` (`3` files / `13/13` integration tests pass trong `8.65 s`).
  - Smoke test 4 dịch vụ (`api`, `gateway`, `worker`, `web`): Cả 4 dịch vụ trả `/readyz` HTTP `200` và thoát `SIGTERM` bình thường.
