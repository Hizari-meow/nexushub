# Sổ theo dõi Test Từng Flake & Nguyên nhân Gốc (Flaky Tests Log) — NexusHub

**Mục đích:** Ghi nhận trung thực mọi ca kiểm thử từng chập chờn (flake) trên CI hoặc cục bộ, nguyên nhân gốc thực sự và biện pháp xử lý vĩnh viễn. Quy tắc cứng: **không tắt test hoặc che lỗi bằng timeout mù**; chỉ dùng `retries: 1` + `trace: "on-first-retry"` khi `CI=true` ở [playwright.config.ts](../../playwright.config.ts) để thu trace tự động nếu runner CI chia sẻ CPU bị trễ nhất thời.

---

## 1. Cấu hình Playwright CI vs Cục bộ

| Môi trường | `retries` | `trace` | Lý do |
|---|---:|---|---|
| **Cục bộ** (`CI` chưa đặt) | `0` | `"retain-on-failure"` | Fail ngay ở lần chạy đầu tiên để không giấu race condition trong phát triển; lưu trace mỗi khi lỗi. |
| **CI** (`CI=true` / `CI=1`) | `1` | `"on-first-retry"` | Tránh đỏ oan toàn pipeline vì nghẽn lịch trình VM chia sẻ, đồng thời sinh file `trace.zip` đúng ở lần retry đầu tiên để chẩn đoán tận gốc. |

---

## 2. Danh sách Các Test Từng Flake & Nguyên nhân

| Thời điểm / CI Run | Tệp & Ca Kiểm thử | Triệu chứng Quan sát | Nguyên nhân Gốc (Root Cause) | Khắc phục Vĩnh viễn (Commit / PR) |
|---|---|---|---|---|
| **GĐ3b / CI #6** | [tests/integration/chat-collab.test.ts](../../tests/integration/chat-collab.test.ts) — kiểm tra `hydrateRangeCoalesced` | Đỏ ngẫu nhiên kiểu `expected 40 < 40` khi runner CI chậm | Đặt khẳng định số lần gọi HTTP / tỷ lệ gom lô phụ thuộc wall-clock (`< 90 ms` lock wait) trong test CI; khi CPU runner bận, waiter hết timeout lock và rơi về fallback gọi API nguồn. | `952e814` — tách bất biến logic đúng sang [single-flight.test.ts](../../apps/gateway/src/single-flight.test.ts) dùng barrier đồng bộ; giữ đo hiệu năng ở benchmark riêng ([test-strategy.md §2.4](./test-strategy.md#24-nguyên-tắc-khẳng-định-xác-định-trong-ci-vs-số-đo-hiệu-năng-vá-bước-06)). |
| **GĐ4a / PR #4** | [tests/integration/docs-collab.test.ts](../../tests/integration/docs-collab.test.ts) & `chat-core.test.ts` (`250-op` storm / fuzz) | Hết timeout async mặc định trên GitHub Actions `ubuntu-latest` (2 vCPU) | Vitest chạy song song không giới hạn worker + nhiều lượt đăng ký Argon2id cùng lúc tạo cơn bão CPU làm trễ event loop. | `cb13c77` — giới hạn `maxWorkers=3` cho `test:integration` ([vitest.config.ts](../../vitest.config.ts)), tái sử dụng phiên/user trong fuzz test và đặt timeout async phù hợp phần cứng CI. |
| **GĐ5 / PR #7 (CI #15)** | [tests/e2e/wiki.spec.ts](../../tests/e2e/wiki.spec.ts) (`line 135`) & [tests/e2e/collab-docs.spec.ts](../../tests/e2e/collab-docs.spec.ts) | `wiki.spec.ts:135` trả `linkOk = false`, hoặc `401 AUTH_TOKEN_REUSE_DETECTED` khi 2 request/tab cùng refresh song song | (1) Stale React state closure ở UI Wiki ([wiki/page.tsx](../../apps/web/src/app/workspaces/[workspaceId]/wiki/page.tsx)) khiến thao tác kế tiếp đọc trạng thái cũ; (2) Hai tab hoặc request song song gửi cùng cookie refresh token đã xoay trước khi nhận cookie mới -> DB phát hiện tái sử dụng và thu hồi cả `token_family_id`. | `3bd3f99` & `77b5587` — sửa React state closure ở Wiki UI; thêm `pg_advisory_xact_lock` + cửa sổ ân hạn `3.000 ms` ([0021_auth_refresh_grace_select.sql](../../packages/db/migrations/0021_auth_refresh_grace_select.sql)) + Web Locks API `navigator.locks` & `BroadcastChannel` RAM trong [api-client.ts](../../apps/web/src/lib/api-client.ts); phủ test cả 2 chiều trên integration & E2E 2 tab. |
| **GĐ5 Hardening / PR #8 (CI #19)** | [tests/e2e/search.spec.ts](../../tests/e2e/search.spec.ts#L157) — `GlobalSearchModal debounces fast typing ...` | Hết timeout 5s tại `expect(searchInput).toBeFocused()` trên Linux CI (`element(s) not found`) | Test chỉ chờ `toHaveURL(/\/workspaces\/[0-9a-f-]+$/)` rồi bấm `Control+k` ngay trước khi page client hydrate và `useEffect` của `<GlobalSearchModal>` kịp gắn `window.addEventListener("keydown", ...)`. | `29584aa` (PR #9) — chờ `#general` và `global-search-trigger` hiển thị hoàn tất trước khi nhấn `Control+k`, và kiểm tra `global-search-modal` hiển thị. |
