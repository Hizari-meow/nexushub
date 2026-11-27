# ADR-0007: Xác thực, Phiên, Workspace Selection, WS Ticket & Công cụ Truy cập Database (Drizzle + RLS + Partition)

- **Trạng thái:** Accepted (Bổ sung bắt buộc để mở khoá GĐ2)
- **Ngày:** 2026-11-27
- **Người đề xuất:** `[VAI: Solution Architect]` & `[VAI: Security Engineer]`
- **Người duyệt:** `[VAI: Tech Lead / Scrum Master]`

## 1. Bối cảnh (Context)
Review độc lập GĐ1 chỉ ra 3 điểm chặn cần chốt trước khi viết code GĐ2:
1. Vòng đời phiên khi 1 user thuộc nhiều Workspace (`pre-auth` → `workspace-scoped JWT`) và làm mới JWT 15 phút trên WebSocket dài hạn (`F-06`, `F-08`).
2. Trình duyệt không đặt được header `Authorization` trên WebSocket API chuẩn (`F-06`).
3. Chọn công cụ truy cập PostgreSQL (ORM/Query Builder) tương thích tốt nhất với **`SET LOCAL app.workspace_id`**, **2 DB roles (`FORCE RLS`)**, **bảng `messages` partitioned theo tháng** và **`pg_advisory_xact_lock`** (với TypeScript strict không `any`).

## 2. Lựa chọn đã xem xét (Options Considered)

### 2.1 Xác thực & WebSocket Ticket
- **Đưa JWT lên query string `/ws/chat?token=...`:** *Loại* — rò rỉ JWT trong access log/proxy log và không giải quyết được refresh sau 15 phút.
- **One-time WS Ticket + `auth.refresh` + `Origin` Check:**
  - Login (`POST /auth/login`) trả về **Pre-auth Session Token** (hoặc tự động cấp luôn Workspace-scoped JWT nếu user chỉ thuộc 1 workspace).
  - User chọn workspace (`POST /auth/select-workspace`) → nhận **Access Token (JWT RS256/HS256, TTL 15 phút, chứa `sub`, `workspaceId`, `role`, `sessionId`)** + **Refresh Token** (`HttpOnly`, `SameSite=Lax`, xoay vòng với `token_family_id` phát hiện reuse).
  - Trước khi mở WS, client gọi `POST /api/v1/ws-ticket` → nhận opaque random ticket TTL **30 giây** trên Redis (`GETDEL`, dùng đúng 1 lần). Gateway kiểm tra `Origin` header lúc Upgrade.
  - Trên kết nối WS đang mở, Gateway giữ `tokenExp`; client gửi frame `auth.refresh` trước khi hết hạn 15 phút (Gateway kiểm tra signature + không nằm trong `revoked:*`).
- **OIDC / Google SSO (`F-10`):** GĐ2 định nghĩa `OidcAuthAdapter` interface và schema `auth_identities`; phần Mock OIDC container và UI SSO hoàn thiện ở GĐ6.

### 2.2 Công cụ Truy cập Database (So sánh Prisma vs Kysely vs Drizzle ORM)

| Tiêu chí | Prisma | Kysely | Drizzle ORM + `node-postgres` (`pg`) (Chọn) |
|---|---|---|---|
| **Transaction `SET LOCAL` cho RLS** | `prisma.$transaction` chạy callback khá nặng và khó kiểm soát connection raw session nếu dùng `PrismaClient` ẩn pool; RLS hỗ trợ chưa tự nhiên. | Rất sạch (SQL-first query builder), dễ bọc `SET LOCAL` trong `db.transaction()`. | **Rất sạch & nhẹ:** Chạy trực tiếp trên `pg.Pool`, bọc `withTenantTx(wsId, fn)` thực thi `SET LOCAL app.workspace_id = $1` cực gọn, không có magic binary engine. |
| **Partitioned Table, Advisory Lock & `SKIP LOCKED`** | Không hỗ trợ native DDL partition, `FORCE RLS`, `pg_advisory_xact_lock`, `SKIP LOCKED` (phải dùng `$queryRaw` khắp nơi). | Hỗ trợ raw SQL tốt nhưng thiếu schema declaration/migration diff tự động. | Kết hợp tốt schema TypeScript (`drizzle-orm/pg-core`) + SQL migrations tường minh (`drizzle-kit` + custom SQL cho `PARTITION BY RANGE`, `FORCE RLS`, `pg_advisory_xact_lock`, `SKIP LOCKED`). |
| **TypeScript strict & 1 Dev + AI** | Sinh client codegen bước build; hay phát sinh lỗi mismatch schema khi dùng raw SQL partition. | Type-safe tốt nhưng viết tay nhiều boilerplate CRUD. | Pure TypeScript strict (không `any`, không codegen binary), tốc độ biên dịch nhanh, dễ kiểm tra SQL sinh ra. |

## 3. Quyết định (Decision)
1. Áp dụng luồng **Pre-auth → `select-workspace` → Access Token 15m + Refresh Rotation**, **One-time WS Ticket (30s, `GETDEL`) + `Origin` check + `auth.refresh`**, và **`OidcAuthAdapter` interface (Mock OIDC ở GĐ6)**.
2. Chọn **Drizzle ORM + `pg` (`node-postgres`) + SQL Migrations** với 2 pool tách biệt (`app_rls_user` dùng `withTenantTx` chạy `SET LOCAL app.workspace_id`, và `worker_system_user` cho Outbox/Partition/Auth).
3. **Tạo Partition tự động:** Worker chạy cron hàng ngày (`PartitionMaintenanceJob` dùng `worker_system_user`) kiểm tra và thực thi `CREATE TABLE IF NOT EXISTS messages_YYYY_MM PARTITION OF messages FOR VALUES FROM (...) TO (...)` cho **tháng hiện tại + 3 tháng tiếp theo**, và migration khởi tạo tạo sẵn các partition ban đầu.

## 4. Hệ quả & Đánh đổi (Consequences)
- **Tích cực:** Giải quyết dứt điểm bảo mật WS (`F-06`), luồng đa workspace (`F-08`), `SET LOCAL` RLS & partition DDL (`F-02`) trước khi code GĐ2.
- **Đánh đổi:** Phải viết một phần DDL nâng cao (partition, RLS policies) bằng SQL migration files thay vì dựa 100% vào auto-diff của ORM (giảm thiểu rủi ro bằng CI schema assertion test `relrowsecurity & relforcerowsecurity`).

## 5. Điều kiện xem xét lại (Revisit Triggers)
- Nếu số lượng query động quá phức tạp làm Drizzle khó đọc → kết hợp `pg` parameterized SQL trực tiếp trong lớp Repository cùng bộ test Testcontainers.
