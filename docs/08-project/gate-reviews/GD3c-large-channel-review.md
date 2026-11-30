# Gate Review Giai đoạn 3c (Thu hẹp): Vá GĐ3b, Kênh Lớn > 300 & Đo Tải Đa Mốc

**Nhánh thực hiện:** `feat/GD3c-large-channels` *(tách từ `main` sau merge #1; không merge vào `main` trước khi người dùng mở PR và CI GitHub xanh)*  
**Ngày kiểm tra:** 2026-11-30  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`

---

## 1. Review Độc lập (Lỗi Thật Đã Phát hiện & Sửa trong Đợt này)

1. **`[Bug #1 — Gateway Batch Hydrate Race]` Bỏ sót `chat.message` cho người xem mới khi `editMessage` chen ngang trong `fetchBatchAndCacheSafely` (Bước 0.2):**
   - *Phát hiện:* Khi chạy bài test `50` vòng với 2 relay song song, `fetchBatchAndCacheSafely` từng dùng `continue` khi `localChanged || item.deletedAt != null`, làm nhảy qua luôn lệnh `fetched.set(item.seq, item)` — khiến client mới bị mất sự kiện `chat.message` gốc nếu có lệnh `editMessage` diễn ra giữa lúc batch hydrate đang bay.
   - *Cách xử lý:* Tách rõ dòng chảy dữ liệu tại [gateway-server.ts](../../../apps/gateway/src/gateway-server.ts#L257): **luôn** gọi `fetched.set(item.seq, item)` để không rớt sự kiện realtime, nhưng **bỏ qua** việc ghi cache local và Lua Redis (`putLocalCache` / `redis.eval`) nếu bản tin đã bị đánh dấu xoá hoặc epoch vô hiệu hoá đã dịch chuyển.
2. **`[Bug #2 — Gateway WS Backpressure False Positive]` Ngắt nhầm client khoẻ khi batch hydrate đẩy nhiều khung trong cùng 1 JS tick (Bước 1):**
   - *Phát hiện:* Trong bài kiểm thử backpressure GĐ3c với ngưỡng `maxPendingSendFrames = 3`, callback của `ws.send(frame, cb)` chạy bất đồng bộ sau tick hiện tại nên vòng lặp `for (const seq of seqs)` của lô `15 ms` từng làm `pendingSendCount` vượt 3 và đá cả **fast consumer** dù `ws.bufferedAmount === 0`.
   - *Cách xử lý:* Siết điều kiện phát hiện nghẽn trong `sendSocketEnvelope` tại [gateway-server.ts](../../../apps/gateway/src/gateway-server.ts#L533) thành `buffered > maxBufferedBytes || (buffered > 0 && pendingSendCount >= maxPendingFrames)`, và dùng `net.Socket._write` + `_writev` stall mô phỏng chính xác TCP ZeroWindow trong test (`bufferedAmount = 17.858` bytes -> ngắt đúng slow consumer `4008`, fast consumer nhận đủ `20/20`).
3. **`[Security #3 — Deleted Message Metadata Leak]` Rò rỉ `mentionChannel`, `mentionedUserIds`, `reactions` ở tin xoá mềm (Bước 0.3):**
   - *Phát hiện:* Khi rà từng đường đọc trong [chat.service.ts](../../../apps/api/src/chat/chat.service.ts), `deleteMessage` trước đó chưa đặt `mention_channel = false`, và `hydrateMessages` chỉ xoá `content` chứ chưa làm sạch `mentionChannel`, `mentionedUserIds`, `reactions` khi `deleted_at IS NOT NULL`.
   - *Cách xử lý:* Cập nhật nguyên tử `content = '', mention_channel = false` khi xoá và ép làm sạch toàn bộ 4 trường trong `hydrateMessages` (kể cả khi dòng DB di sản còn sót dữ liệu), chuẩn hoá trong [ADR-0012](../../03-architecture/adr/ADR-0012-deleted-message-retention.md) kèm test kiểm tra đủ 7 đường đọc.
4. **`[Reliability #4 — Rate Limit SPOF]` Redis đứt kết nối gây lỗi 500 trên Login & Chat Send (Bước 0.5):**
   - *Phát hiện:* [rate-limit.service.ts](../../../apps/api/src/auth/rate-limit.service.ts) và `ChatService.sendMessage` từng gọi thẳng `this.redis.get/incr` không bọc `try/catch`, khiến sự cố Redis làm sập cả đăng nhập lẫn gửi tin.
   - *Cách xử lý:* Bọc fallback sang bộ nhớ cục bộ có trần `10.000` khoá (siết 50% ngưỡng cho IP và Chat Send) theo [ADR-0013](../../03-architecture/adr/ADR-0013-rate-limit-redis-fallback.md), kiểm chứng bằng cả unit test và integration test giả lập `ECONNREFUSED`.
5. **`[Security/RBAC Check — Large Channel]` Cô lập quyền kênh 5.000 thành viên & `@channel`:**
   - *Kiểm tra:* Kênh 5.000 thành viên duy trì đúng `6` câu SQL (`3` câu nghiệp vụ trong `withTenant` + `3` tx control) dưới `app_rls_user` + `FORCE RLS`; thành viên `MEMBER` gọi `@channel` vẫn bị chặn `403 FORBIDDEN`; thành viên bị gỡ khỏi kênh lớn ngừng nhận tin ngay qua `ctrl:revoke` và kiểm tra định kỳ `revalidateSubscriptionsInternal`.

---

## 2. Báo cáo Trung thực ĐÃ CHẠY / CHƯA CHẠY (Sau Lần Sửa Code Cuối)

| Hạng mục | Trạng thái | Lệnh & Kết quả Thực tế |
|---|---|---|
| **DB Migrations (`0001..0013`)** | **ĐÃ CHẠY** | `pnpm db:migrate` × 2 lần liên tiếp dưới `nexushub_schema_owner` (`rolsuper=false, rolbypassrls=false`): áp dụng tới `0013_channel_member_counts.sql`, lần 2 `none (up to date)`. |
| **Lint / Format / Typecheck / Build** | **ĐÃ CHẠY** | `pnpm lint` (0 lỗi), `pnpm format:check` (đạt 100%), `pnpm typecheck` (`6` packages đạt), `pnpm build` (bao gồm `next build --webpack` đạt). |
| **Docs Link Audit** | **ĐÃ CHẠY** | `pnpm audit:docs` (`node scripts/check-docs-links.mjs`) — **0 broken links** toàn bộ markdown. |
| **Unit Tests** | **ĐÃ CHẠY** | `pnpm test:unit` — **`4` files, `20/20` passed** (`auth.test.ts` gồm test fallback Redis 10/10, `shared` gồm `ChannelReorderBuffer` 7/7, `observability` 2/2, `proxy-guard` 1/1). |
| **Integration Tests (Testcontainers)** | **ĐÃ CHẠY** | `pnpm test:integration` — **`7` files, `42/42` passed** (`ci-rls-check` 5/5, `tenant-isolation` 11/11, `auth-workspace` 5/5, `chat-core` 10/10, `chat-collab` 7/7, `large-channel-gd3c` 3/3, `otel-outbox-trace` 1/1). |
| **E2E Tests (Playwright)** | **ĐÃ CHẠY** | `pnpm test:e2e` (`node scripts/run-e2e.mjs`) — **`3/3` passed** (`12.2s`). |
| **Benchmark Kênh Nóng (`5` vòng/cấu hình)** | **ĐÃ CHẠY** | `node --experimental-strip-types scripts/run-benchmark-hot-channel.ts` — Tắt burst: **`283.81 msg/s`** (`[246.70..289.21]`), ACK `p50=50.16ms`, WS E2E `p50=152.00ms` (`postAck=89.05ms`). Bật `10/5s`: chặn đúng `300/500` lượt (`429` `16.28ms`). |
| **Load Test Đa Mốc `100..1.000` WS (5.000 TV)** | **ĐÃ CHẠY** | `node --experimental-strip-types scripts/run-load-test-gd3c.ts` — Đạt `100%` giao gói ở `100 / 300 / 500 / 800 / 1.000` WS (`3` vòng/mốc): `500 WS` `p95=174.32ms`; `800 WS` `p95=243.78ms`; điểm nghẽn CPU 1 core Event Loop làm `1.000 WS` lên `p95=328.08ms` ([load-test-report.md](../../05-quality/load-test-report.md)). |
| **GitHub Actions CI trên PR & Scale đa Gateway (`>= 2` node)** | **CHƯA CHẠY** | Nhánh `feat/GD3c-large-channels` chưa mở PR trên GitHub; bài đo scale ngang cụm nhiều Gateway bằng k6 tách máy thuộc phạm vi GĐ6. |
