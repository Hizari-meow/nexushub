# Đề xuất Nâng cấp Phiên bản Major Thư viện Trước Khi Vào GĐ2b — NexusHub

**Người lập:** `[VAI: Tech Lead / Scrum Master]`, `[VAI: Solution Architect]`, `[VAI: Security Engineer]`  
**Ngày kiểm tra npm registry:** 2026-11-27 (`npm view <pkg> dist-tags / peerDependencies`)  
**Trạng thái:** **DỪNG CHỜ NGƯỜI DÙNG QUYẾT ĐỊNH** trước khi bắt đầu Bước 1 (`GĐ2b: Identity & Workspace`).

---

## 1. Bảng Đối chiếu Phiên bản Hiện tại vs Major Ổn định Mới nhất

| Thư viện | Đang cài trong repo | Bản ổn định mới nhất (`latest`) | Trạng thái peer / ổn định | Đề xuất |
|---|---|---|---|---|
| `next` | `15.5.29` | **`16.4.6`** (`16.5.0` mới là preview/canary) | Hỗ trợ React `^19.0.0` (repo đang dùng `19.3.1`), Node `>=20.9.0` | **NÂNG NGAY (`16.4.6`)** |
| `react` / `react-dom` | `19.3.1` | `19.3.1` | Đã ở major & minor mới nhất | Giữ nguyên |
| `tailwindcss` | `4.3.5` | `4.3.5` | Đã ở major mới nhất | Giữ nguyên |
| `@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express` | `11.2.12` | **`12.6.3`** | Node `>=20`, `rxjs ^7.1.0`, `reflect-metadata ^0.2.0` | **NÂNG NGAY (`^12.6.3`)** |
| `eslint` | `9.39.5` *(bị npm cảnh báo deprecated)* | **`10.15.0`** | `@typescript-eslint/eslint-plugin@8.74.0` hỗ trợ `eslint ^10.0.0` | **NÂNG NGAY (`^10.15.0`)** |
| `vitest` | `3.2.7` | **`5.1.2`** *(cũng có nhánh `4.1.12`)* | Node `>=22.12.0`, `@opentelemetry/api ^1.9.0` | **NÂNG (`^5.1.2`)** *(kiểm tra lại `vitest.config.ts`)* |
| `ioredis` | `5.11.1` | **`6.1.0`** | Node `>=20.0.0`; hiện mới dùng `.ping()`, `.publish()`, `.subscribe()` | **Cân nhắc nâng (`^6.1.0`)** |
| `pino` | `9.14.0` | **`10.4.0`** | Hiện chỉ bọc trong `packages/observability` | **Cân nhắc nâng (`^10.4.0`)** |
| `typescript` | `5.9.3` | **`7.0.2`** | **`@typescript-eslint/eslint-plugin@8.74.0` chỉ nhận `typescript <6.1.0`** | **KHÔNG NÂNG (`giữ ^5.9.3`)** |
| `drizzle-orm` | `0.45.4` | `0.45.4` (`1.0.0-rc.6` chưa ổn định) | `1.0` mới ở mức `rc.6` | Giữ `0.45.4` |
| `zod` | `4.6.7` | `4.6.7` | Đã ở major mới nhất | Giữ nguyên |
| `pg` / `ws` | `8.23.1` / `8.23.0` | `8.23.1` / `8.23.0` | Đã ở major mới nhất | Giữ nguyên |

*(Ghi chú chuẩn bị GĐ2b: hai thư viện chưa cài là `argon2` có `latest = 0.45.2` (`1.0.0-beta.1` chưa ổn định) và `@playwright/test` có `latest = 1.65.1`.)*

---

## 2. Đánh giá Rủi ro Chi tiết Theo Nhóm

### 2.1 Nhóm Khuyến nghị Nâng Ngay Trước GĐ2b (`next 16.4.6`, `@nestjs/* 12.6.3`, `eslint 10.15.0`, `vitest 5.1.2`)
- **Vì sao nên nâng NGAY lúc này:**
  - `apps/web` hiện chỉ có 2 tệp đơn giản (`page.tsx`, `/api/health`) và `apps/api` chỉ có 4 tệp khung (`AppModule`, `HealthController`, `DatabaseService`, `OutboxService`). Chi phí sửa breaking changes ở thời điểm GĐ2a gần như bằng 0; nếu để tới sau GĐ2b (khi đã viết Auth cookies, Middleware/Proxy, RBAC Guards, Playwright E2E) thì chi phí nâng cấp sẽ lớn hơn nhiều.
  - Nâng `eslint` lên `10.15.0` loại bỏ cảnh báo `deprecated eslint@9.39.5` hiện tại và có thể kết hợp bổ sung `@next/eslint-plugin-next` (xử lý luôn tồn đọng từ GĐ2a).
- **Rủi ro cần kiểm chứng khi nâng:**
  1. `next 16`: thay đổi API bất đồng bộ (`cookies()`, `headers()`, `params`), Turbopack mặc định, hoặc cấu hình ESLint Flat Config với `@next/eslint-plugin-next`.
  2. `@nestjs/core 12`: kiểm tra thay đổi lifecycle hooks (`OnModuleInit` / `OnModuleDestroy` của `DatabaseService`) và DI token với TypeScript `5.9.3`.
  3. `vitest 5`: kiểm tra cấu hình `test.projects` trong [vitest.config.ts](../../../vitest.config.ts) và khả năng tương thích với `testcontainers` (`10.28.0`).
  4. `ioredis 6` / `pino 10`: kiểm tra kiểu TypeScript và hành vi `.quit()` / `.subscribe()` trong `otel-outbox-trace.test.ts` và `apps/worker`.

### 2.2 Nhóm Khuyến nghị KHÔNG Nâng (`typescript 7.0.2`, `drizzle-orm 1.0.0-rc.6`)
- **`typescript 7.0.2` (Rủi ro CAO):** Kiểm tra `npm view @typescript-eslint/eslint-plugin@latest peerDependencies` xác nhận bản mới nhất `8.74.0` giới hạn cứng `typescript: ">=4.8.4 <6.1.0"`. Nâng TS 7 ngay sẽ làm gãy toàn bộ ESLint TypeScript ruleset và có nguy cơ ảnh hưởng `emitDecoratorMetadata` của NestJS.
- **`drizzle-orm 1.0.0-rc.6` (Rủi ro CAO):** Vẫn là Release Candidate, chưa phải bản ổn định.

---

## 3. Lựa chọn Đề xuất cho Bạn Quyết định (Trước Khi Vào Bước 1 — GĐ2b)

- **Phương án A (Khuyến nghị):** Nâng **Gói An toàn** gồm `next@^16.4.6` (+ thêm `@next/eslint-plugin-next`), `@nestjs/*@^12.6.3`, `eslint@^10.15.0`, `vitest@^5.1.2` (và thử `ioredis@^6.1.0`, `pino@^10.4.0`), **giữ `typescript ^5.9.3`** và `drizzle-orm ^0.45.4`, chạy lại toàn bộ `build + lint + typecheck + unit + integration + smoke test` trước khi code GĐ2b.
- **Phương án B (Tối giản):** Chỉ nâng `next@^16.4.6` và `eslint@^10.15.0` (vì Next.js 16 ảnh hưởng trực tiếp tới UI/Auth cookies sắp viết ở GĐ2b), giữ nguyên NestJS 11 / Vitest 3 / ioredis 5 / pino 9.
- **Phương án C (Giữ nguyên hiện trạng):** Không nâng major nào trong GĐ2, bắt đầu GĐ2b ngay trên Next 15.5 / Nest 11.
