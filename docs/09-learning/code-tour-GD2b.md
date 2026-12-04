# Code Tour GĐ2b — Identity, Session Rotation, RBAC & WebSocket Ticket

**Đối tượng đọc:** Tác giả / người vận hành hệ thống một thành viên (ôn tập cách luồng Auth hai bước, bảo vệ cookie, phân quyền DB và thu hồi phiên realtime hoạt động cùng nhau).  
**Phạm vi:** `packages/db` (`0006`–`0007`), `packages/shared`, `apps/api` (`auth/`, `workspace/`, `database/`), `apps/gateway`, `apps/web`, `tests/integration/auth-workspace.test.ts`, `tests/e2e/auth-workspace.spec.ts`.

---

## 1. Sơ đồ Luồng Đăng nhập, Xoay vòng Token & Kết nối WebSocket (Auth + Token Rotation Flow)

```mermaid
sequenceDiagram
  autonumber
  actor U as Browser (apps/web)
  participant PX as Next.js Proxy (/api/v1/[...path])
  participant API as NestJS API (apps/api)
  participant AUTH as PostgreSQL (auth_lookup_user)
  participant APP as PostgreSQL (app_rls_user + FORCE RLS)
  participant RED as Redis 7
  participant GW as WS Gateway (apps/gateway)

  U->>PX: POST /api/v1/auth/login (email, password)
  PX->>API: Forward request + IP
  API->>RED: Check IP limit (25/15m) & pair (emailHash,ip) limit (5/15m)
  API->>AUTH: SELECT user (hoặc dùng DUMMY_ARGON2_HASH nếu không tồn tại)
  API->>API: Argon2id verify (timing đồng nhất, anti-enumeration 401)
  API->>AUTH: INSERT refresh_sessions (SHA-256 token_hash, token_family_id)
  API-->>U: 200 preauth JWT (15m, no PII) + Cookie nexushub_refresh (HttpOnly) + nexushub_csrf

  U->>PX: POST /api/v1/auth/select-workspace { workspaceId } (Bearer preauth JWT)
  PX->>API: Forward Authorization
  API->>AUTH: Verify ACTIVE membership + insert new refresh_session
  API-->>U: 200 workspace JWT (sub, sid, scope="workspace", workspaceId, role) + rotated cookies

  Note over U,API: Xoay vòng Refresh, Cửa sổ Ân hạn 3s & Phát hiện Reuse (CSRF Guard + Web Locks)
  U->>API: POST /api/v1/auth/refresh (Cookie nexushub_refresh + Header X-CSRF-Token + Origin)
  API->>AUTH: pg_advisory_xact_lock(hashtextextended(tokenHash)) + SELECT refresh_sessions
  alt Token còn hiệu lực (revoked_at IS NULL)
    API->>AUTH: UPDATE cũ revoked_at=now(), replaced_by_session_id=newId + INSERT phiên mới
    API-->>U: 200 Access Token mới + Cookie xoay vòng mới
  else revoked_at IS NOT NULL và <= 3.000ms (replaced_by đang ACTIVE, chưa xoay tiếp)
    API-->>U: 200 Access Token gắn phiên kế nhiệm (cookies=null — không cấp refresh mới)
  else Ngoài 3.000ms hoặc phiên kế nhiệm đã bị xoay/thu hồi
    API->>AUTH: REVOKE cả token_family_id + ghi audit_logs (AUTH_TOKEN_REUSE_DETECTED)
    API->>RED: SET revoked:session:{id} TTL 15m
    API-->>U: 401 UNAUTHORIZED (clear cookies)
  end

  Note over U,GW: Kết nối WebSocket an toàn (CSWSH + One-time Ticket + Live Revoke)
  U->>API: POST /api/v1/ws-ticket (Bearer workspace JWT)
  API->>RED: SET ws:ticket:{32B} EX 30
  API-->>U: { ticket }
  U->>GW: WS Upgrade /ws/chat?ticket=... (Origin header)
  GW->>GW: Check ALLOWED_WS_ORIGINS (sai -> 403) + gắn earlyQueue handler
  GW->>RED: GETDEL ws:ticket:{ticket} + check revoked:session / revoked:user
  GW-->>U: ws.ready (sau đó xả earlyQueue)

  Note over API,GW: Thu hồi thành viên realtime <= 2s
  API->>APP: withTenant(wsId): UPDATE membership DISABLED + revoke sessions
  API->>RED: SET revoked:user:{wsId}:{userId} + PUBLISH ws:{wsId}:ctrl ctrl:revoke
  RED-->>GW: Deliver ctrl:revoke
  GW-->>U: Close WS 4001 USER_REVOKED
```

---

## 2. 7 Tệp & Hàm Quan Trọng Nhất Trong GĐ2b

1. **[`0007_identity_and_workspace.sql`](../../packages/db/migrations/0007_identity_and_workspace.sql) & [`0006_auth_role_bootstrap.sql`](../../packages/db/migrations/0006_auth_role_bootstrap.sql)**
   - *Làm gì:* Tạo role `auth_lookup_user` (`NOSUPERUSER NOBYPASSRLS`) ở `0006` (owner bootstrap), rồi chạy `0007` bằng `nexushub_schema_owner` tạo 7 bảng Identity/Workspace/Audit với `FORCE RLS` trên toàn bộ bảng có `workspace_id`, `audit_logs` chỉ cho phép `SELECT + INSERT` ở `app_rls_user`, và cấp quyền theo cột cho `auth_lookup_user` (`UPDATE (failed_login_attempts, locked_until, status)` trên `users`, cấm sờ `password_hash` hay bảng `messages`/`channels`).
   - *Tại sao:* Tách pha "trước khi biết tenant" (login, chọn workspace, refresh) ra khỏi role nghiệp vụ `app_rls_user` mà vẫn giữ được đặc tính `app_rls_user` không thể đọc chéo tenant ngay cả khi code tầng ứng dụng có bug.

2. **[`PasswordService`](../../apps/api/src/auth/password.service.ts) (`verifyPassword`, `constantTimeEqual`)**
   - *Làm gì:* Băm mật khẩu bằng **Argon2id** (`memoryCost: 19_456`, `timeCost: 2`, `parallelism: 1`) hỗ trợ passphrase tới 128 ký tự (khắc phục giới hạn cắt 72 byte của bcrypt), luôn verify qua `DUMMY_ARGON2_HASH` khi không tìm thấy email, và so sánh `X-CSRF-Token` bằng `crypto.timingSafeEqual` trên digest SHA-256 cố định độ dài.
   - *Tại sao:* Tránh side-channel dò sự tồn tại tài khoản qua thời gian phản hồi giữa email có thật và email giả.

3. **[`AuthService.login`](../../apps/api/src/auth/auth.service.ts#L123) & [`RateLimitService`](../../apps/api/src/auth/rate-limit.service.ts)**
   - *Làm gì:* Áp 2 lớp giới hạn qua Redis trước/sau khi kiểm tra mật khẩu: trần tổng theo IP (`25`/15m) và trần theo cặp `(emailHash, ip)` (`5`/15m trả `429`), trong khi DB cộng dồn `failed_login_attempts` và ghi cảnh báo `AUTH_CREDENTIAL_STUFFING_ALERT` vào `audit_logs` khi `failed_login_attempts >= 10` (chưa khoá cứng toàn tài khoản bằng DB `locked_until`; xem [`RSK-028`](../08-project/risk-register.md)).
   - *Tại sao:* Nếu đặt DB lock toàn cục ngay ở lần thứ 5, kẻ tấn công chỉ cần đứng từ 1 IP thử sai 5 lần là khoá DoS được tài khoản của nạn nhân ở mọi thiết bị khác.

4. **[`AuthService.refreshSession`](../../apps/api/src/auth/auth.service.ts#L401) & [`CsrfGuard`](../../apps/api/src/auth/auth.guards.ts#L150)**
   - *Làm gì:* Bắt buộc kiểm tra `Origin`/`Referer` thuộc `ALLOWED_WS_ORIGINS` kèm double-submit cookie `nexushub_csrf === X-CSRF-Token`. Giao dịch DB khoá `pg_advisory_xact_lock(hashtextextended(tokenHash, 0))` trước khi đọc `refresh_sessions`; nếu token còn sống thì xoay vòng (`replaced_by_session_id = newSessionId`). Nếu đã bị xoay vòng trong cửa sổ ân hạn ngắn (`AUTH_REFRESH_GRACE_MS = 3.000 ms`, trần cứng `15.000 ms`) và phiên kế nhiệm vẫn còn `ACTIVE`, trả `GRACE` (Access Token 15 phút gắn `replacement.id` nhưng **`cookies: null`**, không cấp Refresh Token mới). Phía client ([`refreshAccessToken`](../../apps/web/src/lib/api-client.ts#L94)) phối hợp `navigator.locks` + `BroadcastChannel` RAM (`1.500 ms`). Ngoài cửa sổ `3 s` hoặc sau khi phiên kế nhiệm bị xoay/thu hồi tiếp -> thu hồi toàn bộ `token_family_id`, ghi `revoked:session:*` vào Redis và lưu `AUTH_TOKEN_REUSE_DETECTED` vào `audit_logs`.
   - *Tại sao & rủi ro còn lại ([`RSK-040`](../08-project/risk-register.md)):* `pg_advisory_xact_lock` + ân hạn `3 s` loại bỏ lỗi 2 tab reload song song kích hoạt nhầm thu hồi họ token, nhưng đánh đổi lại: nếu kẻ tấn công đánh cắp được cookie refresh cũ đồng thời vượt qua `CsrfGuard` và gửi lại trong `<= 3 s` ngay sau khi tab hợp lệ vừa xoay vòng, attacker có thể lấy các `accessToken` 15 phút gắn cùng phiên kế nhiệm trong tối đa `3 s` (không có refresh persistence vì `cookies: null`) trước khi bị chặt ở vòng xoay kế tiếp hoặc sau `3 s`.

5. **[`AuthGuard`](../../apps/api/src/auth/auth.guards.ts#L31) & [`RolesGuard`](../../apps/api/src/auth/auth.guards.ts#L125)**
   - *Làm gì:* Mọi route nghiệp vụ (trừ route gắn `@AllowPreauth()`) chặn cứng JWT `scope === "preauth"` (`403 TENANT_CONTEXT_MISSING`), kiểm tra tham số `:wsId === claims.workspaceId`, kiểm tra Redis `revoked:session` / `revoked:user`, rồi dùng `dbService.withTenant(wsId, ...)` truy vấn **live** trạng thái & `role` trong `workspace_memberships`.
   - *Tại sao:* Không tin mù quáng `role` cũ nằm trong JWT tối đa 15 phút; hạ quyền hoặc thu hồi member có hiệu lực tức thì.

6. **[`WorkspaceService`](../../apps/api/src/workspace/workspace.service.ts) (`acceptInvite`, `revokeMember`, `getChannelForUser`, `backlinksPlaceholder`)**
   - *Làm gì:* Lưu `workspace_invites.token_hash` dạng SHA-256 (không lưu raw token), nhận lời mời nguyên tử bằng `accepted_at IS NULL AND expires_at > now()`, nạp `guest_resource_grants` cho `GUEST`, trả `404 NOT_FOUND` nhất quán khi tài nguyên không thuộc grant của `GUEST` hoặc kênh `PRIVATE` chưa tham gia, và khi `revokeMember` thì phát `ctrl:revoke` lên Redis Pub/Sub `ws:{wsId}:ctrl`.
   - *Tại sao:* Tránh rò rỉ thông tin tồn tại của kênh/tài liệu qua mã `403` vs `404` và ngăn tấn công dùng lại link mời đồng thời.

7. **[`createGatewayServer`](../../apps/gateway/src/gateway-server.ts)**
   - *Làm gì:* Kiểm tra `Origin` tại bước `server.on("upgrade")` (chặn `403` CSWSH), yêu cầu `ticket` trên URL, gắn listener đệm `earlyQueue` **trước** `await redis.getdel(...)` để không rơi message đầu tiên từ client, xử lý gia hạn `auth.refresh`, đóng socket quá `tokenExp + 60s`, và lắng nghe `ctrl:revoke` để đóng socket sống (`4001 USER_REVOKED`) dưới 2 giây.
   - *Tại sao:* WebSocket của trình duyệt không gửi header `Authorization` tuỳ biến và không chịu CORS thông thường, nên phải dùng kết hợp `Origin` + One-time Ticket tiêu thụ đúng 1 lần qua Redis `GETDEL`.

---

## 3. 8 Câu Hỏi Tự Kiểm Tra Kiến Thức GĐ2b

1. **Vì sao GĐ2b chọn `Argon2id` thay cho `bcrypt`, và vì sao phải chạy verify giả (`DUMMY_ARGON2_HASH`) khi email không tồn tại?**
   - *Gợi ý trả lời:* `bcrypt` âm thầm cắt mật khẩu ở byte thứ 72 (vi phạm chính sách cho phép passphrase dài tới `128` ký tự theo SRS/NIST SP 800-63B), đồng thời `Argon2id` chống brute-force bằng GPU nhờ tiêu tốn RAM (`19_456 KiB`). Verify giả giữ thời gian xử lý tương đương khi email không có trong DB, ngăn attacker suy đoán danh sách email đã đăng ký qua đo độ trễ.

2. **Tại sao bảng `refresh_sessions` có thể tồn tại dòng `workspace_id IS NULL`, còn bảng nghiệp vụ `messages`/`channels` thì không?**
   - *Gợi ý trả lời:* Ở bước `register`/`login`, user mới xác thực danh tính và chưa chọn Workspace (`preauth`), nên phiên refresh ban đầu có `workspace_id = NULL`. Vì `app_rls_user` dùng `USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)` luôn đánh giá `NULL = ...` là false, luồng `preauth` & `refresh` được cô lập sang role `auth_lookup_user` với quyền hẹp nhất có thể.

3. **Nếu attacker (hoặc một tab trình duyệt song song) nắm được Refresh Token cũ đã xoay vòng và gửi tới `POST /api/v1/auth/refresh`, hệ thống xử lý thế nào và rủi ro còn lại là gì?**
   - *Gợi ý trả lời:* Trước hết `pg_advisory_xact_lock(hashtextextended(tokenHash, 0))` xếp hàng các request cùng token. Nếu gửi lại trong `<= 3.000 ms` kể từ lần xoay đầu *và* phiên kế nhiệm `replaced_by_session_id` còn `ACTIVE`, server coi là race đa tab hợp lệ (`GRACE`), chỉ trả Access Token 15 phút gắn `replacement.id` với `cookies: null` (không cấp Refresh cookie mới). Sau `3.000 ms` (hoặc sau khi tab hợp lệ xoay vòng thêm 1 nhịp), hệ thống kết luận replay độc hại -> thu hồi **toàn bộ** `refresh_sessions` cùng `token_family_id`, đặt `revoked:session:*` lên Redis (15m), ghi `AUTH_TOKEN_REUSE_DETECTED` vào `audit_logs`, xoá cookie và trả `401`. **Rủi ro còn lại (`RSK-040`):** nếu attacker có cả cookie cũ lẫn bypass CSRF trong cửa sổ `<= 3 s` ngay sau lúc xoay, họ có thể lấy các `accessToken` 15 phút gắn phiên kế nhiệm trong `<= 3 s` mà không gia hạn refresh được.

4. **Làm sao `POST /api/v1/auth/refresh` vừa dùng `HttpOnly` cookie mà vẫn chống được CSRF?**
   - *Gợi ý trả lời:* Kết hợp 3 lớp: (1) `SameSite=Lax` trên cookie, (2) `CsrfGuard` kiểm tra `Origin` (hoặc `Referer`) thuộc `ALLOWED_WS_ORIGINS`, và (3) mô hình **double-submit**: cookie `nexushub_csrf` (`httpOnly: false` để FE cùng origin đọc được) phải khớp `timingSafeEqual` với header `X-CSRF-Token` do JS đính kèm — site khác origin không đọc được cookie cũng không gửi được custom header qua CORS mặc định.

5. **Tại sao cơ chế chống dò mật khẩu lại tách ngưỡng cặp `(email, ip) >= 5` (429 trên Redis) và ngưỡng DB `failed_login_attempts >= 10`?**
   - *Gợi ý trả lời:* Chống tấn công DoS ngược: nếu khoá toàn tài khoản sau 5 lần sai ở DB, bất kỳ ai biết email của người khác đều có thể khoá họ từ một IP lạ. Nhờ chặn theo cặp `(emailHash, ip)` ở mốc 5 trên Redis, attacker từ IP1 bị `429` trong khi chủ tài khoản ở IP sạch khác vẫn đăng nhập bình thường (chỉ tới mốc 10 lần sai tổng trên nhiều IP mới ghi `AUTH_CREDENTIAL_STUFFING_ALERT` vào `audit_logs`; step-up verification khi IP bất thường được hoạch định ở GĐ6 theo `RSK-028`).

6. **Vì sao trong `apps/gateway/src/gateway-server.ts`, trình lắng nghe `ws.on("message")` phải gắn trước lệnh `await redis.getdel(...)` và vì sao ticket phải dùng `GETDEL`?**
   - *Gợi ý trả lời:* Theo phát hiện ở `SPIKE-02`, sau khi handshake WS hoàn tất, trình duyệt có thể gửi frame đầu tiên ngay lập tức trong khi Gateway đang `await` Redis kiểm tra ticket; nếu gắn `ws.on("message")` sau `await`, frame đó bị rơi mất, nên phải đẩy vào `earlyQueue` rồi xả sau khi phát `ws.ready`. `GETDEL` đảm bảo 2 kết nối đua cùng lúc với 1 ticket thì tối đa chỉ 1 kết nối lấy được payload; kết nối còn lại bị đóng `4001 INVALID_OR_USED_TICKET`.

7. **Khi Owner bấm thu hồi quyền một thành viên đang mở WebSocket, cơ chế nào ép kết nối đó ngắt trong vòng `<= 2 giây`?**
   - *Gợi ý trả lời:* `WorkspaceService.revokeMember` chạy transaction cập nhật `workspace_memberships.status = 'DISABLED'` + thu hồi toàn bộ `refresh_sessions` của user trong workspace đó, đồng thời đặt `revoked:user:{wsId}:{userId}` lên Redis (TTL 15m) và `PUBLISH` bản tin `ctrl:revoke` vào kênh `ws:{wsId}:ctrl`. Mọi Gateway đang subscribe kênh này sẽ đóng mọi socket khớp `(workspaceId, userId)` với mã `4001 USER_REVOKED` gần như tức thời.

8. **Tại sao với `GUEST`, các API không cấp quyền (như chi tiết kênh `PRIVATE` hay `backlinksPlaceholder` cho `pageId` lạ) trả `404` nhưng `/members` lại trả `403`?**
   - *Gợi ý trả lời:* Với tài nguyên cụ thể xác định bằng ID (`/channels/:channelId`, `/wiki/pages/:pageId/backlinks`), trả `404 NOT_FOUND` tránh xác nhận sự tồn tại của ID tài nguyên mật cho kẻ dò quét (`resource existence disclosure`). Riêng endpoint tập hợp đặc quyền quản trị như `GET /members` hay `POST /channels` gắn sẵn `@Roles(...)` không phân biệt ID tài nguyên, trả `403 FORBIDDEN` rõ ràng theo RBAC.
