## Mô tả thay đổi
- **Story / Epic ID:** (ví dụ: `PLAT-001`, `AUTH-001`)
- **SRS liên kết:** (`FR-...`, `NFR-...`)
- **Loại commit:** `feat` | `fix` | `docs` | `refactor` | `test` | `chore`

## Cách kiểm chứng đã chạy (Ghi đúng thực tế: ĐÃ CHẠY / CHƯA CHẠY)
- [ ] `pnpm lint` & `pnpm typecheck`: ...
- [ ] `pnpm test:unit`: ...
- [ ] `pnpm test:integration` (Testcontainers + `CI-RLS-CHECK`): ...
- [ ] `pnpm build` & `pnpm audit:deps`: ...

## Rủi ro & Tác động
- Có thay đổi migration DB / RLS không?
- Có ảnh hưởng hiệu năng / hợp đồng API / WS không?

## Checklist Reviewer (Vai Reviewer kỹ thuật / Security điền trước khi merge)
- [ ] Mọi bảng nghiệp vụ mới có `workspace_id` phải:
  1. Bật `ENABLE ROW LEVEL SECURITY` và `FORCE ROW LEVEL SECURITY` (kèm policy cô lập tenant);
  2. Có `GRANT` rõ ràng cho đúng role tối thiểu (không cấp thừa cho `app_rls_user` / `worker_system_user` / `auth_lookup_user`, và `REVOKE ALL` trên mọi bảng con partition);
  3. Có test cô lập tenant tự động (cộng `CI-RLS-CHECK` xanh)?
- [ ] Mọi truy vấn DB nghiệp vụ đi qua `withTenantTx` (`SET LOCAL app.workspace_id`)?
- [ ] Quyền truy cập được kiểm tra ở Server (API & WS)?
- [ ] TypeScript strict không dùng `any`, không cài `@tiptap-pro/*`?
- [ ] Log Pino không lộ token / password / cookie / PII?
- [ ] Đã cập nhật `docs/08-project/CHANGELOG.md` và tài liệu liên quan?
