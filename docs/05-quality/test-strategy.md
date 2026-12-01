# Chiến lược Kiểm thử (Test Strategy) — NexusHub (MVP Lõi)

**Phiên bản:** 1.0.0 (Cập nhật sau thực nghiệm 3 Spike)  
**Người lập:** `[VAI: QA Engineer]` & `[VAI: Tech Lead]`  
**Liên kết:** [SRS.md](../01-requirements/SRS.md), [traceability-matrix.md](../01-requirements/traceability-matrix.md), [spike-report.md](./spike-report.md)

---

## 1. Tháp Kiểm thử (Test Pyramid) & Độ phủ Tối thiểu

| Tầng kiểm thử | Công cụ | Phạm vi & Mục tiêu | Độ phủ tối thiểu |
|---|---|---|---|
| **Unit Tests** | Vitest | Logic domain thuần: parse mention/backlink, JWT/token rotation logic, Yjs/ProseMirror schema & sanitizer XSS (`FR-BASE-02`), tính unread edge cases | Domain logic ≥ 80% (`NFR-08`) |
| **Integration Tests** | Vitest + **Testcontainers** (PostgreSQL 16 `FORCE RLS`, Redis 7.2, Meilisearch 1.12, MinIO) | Cô lập tenant `SET LOCAL`, `CI-RLS-CHECK` (`pg_class`), Store-First + Outbox Relay, Yjs Compaction, Search ACL & Pagination | Toàn bộ luồng ghi/quyền quan trọng (bắt buộc có negative test) |
| **Contract Tests** | Zod + OpenAPI / WS frame schema validators | Kiểm tra request/response REST & frame `/ws/chat`, `/ws/docs/:docId` khớp đặc tả | 100% endpoints & WS event types |
| **E2E & Browser DOM Tests** | Playwright | Luồng Login → Workspace Picker → Chat reconnect → TipTap DOM Comment Mark + Offline sync → Wiki Verify/Stale → Search `Ctrl+K` | Các luồng chính MVP Lõi |
| **Load & Game Day** | k6 + Docker Compose multi-GW (`obs` profile) | Đo p50/p95/p99 kèm spec máy thật, tối thiểu ≥ 500 WS connections, `SIGKILL` Gateway & restart Redis | Thực hiện ở GĐ6 (`load-test-report.md`) |

---

## 2. Chuyển hoá Kịch bản Gây lỗi từ 3 Spike thành Test Tích hợp Thường trực

Toàn bộ các kịch bản gây lỗi đã chứng minh giá trị trong `spikes/` **bắt buộc phải được viết thành test tích hợp tự động chạy trong bộ CI/CD sản phẩm** (sử dụng `app_rls_user` với `FORCE RLS`, `SET LOCAL`, và `AuthorizationFacade` thật — không bỏ qua lớp bảo mật như trong spike tối giản):

### 2.1 Giai đoạn 3 (`EPIC-CHAT` — Integration & Fault Tests)
1. **Kill Gateway ngay sau khi API commit DB (`SPIKE-01` Kịch bản B):** Giết tiến trình Gateway ngay trước khi trả `chat.ack`; kiểm tra Outbox Relay vẫn phát cho receiver, client tự reconnect + gửi lại `client_message_id` nhận `DUPLICATE` (không phát Pub/Sub lại), và heartbeat `last_seq` bù tin ở kênh im ắng (`0` mất, `0` trùng).
2. **Retry trùng `client_message_id` 100 lần (`SPIKE-01` Kịch bản C):** Đảm bảo DB chỉ có 1 dòng `messages`, 1 dòng `outbox_events`, và không phát trùng Pub/Sub.
3. **Nhiều Outbox Relay chạy song song (`SPIKE-01` Kịch bản D):** Chạy ≥ 2 Relay workers cùng polling `FOR UPDATE SKIP LOCKED` dưới tải burst; kiểm tra Gateway & Client reorder buffer khử trùng `0` lỗi thứ tự.
4. **Bất biến `O(1)` SQL ở 3 cỡ kênh (`50 / 500 / 5.000` thành viên — `NFR-03`):** Đếm số SQL statements và số dòng scan từ `channel_members` trên kết nối `app_rls_user` (`FORCE RLS` + `SET LOCAL`) phải hoàn toàn bằng nhau ở cả 3 cỡ kênh.

### 2.2 Giai đoạn 4 (`EPIC-DOC` & `EPIC-WIKI` — Integration, Randomized Stress & Browser Tests)
1. **Compaction chạy liên tục 200ms chen ngang lúc đang ghi batch (`SPIKE-02` Kịch bản C):** Xác minh `pg_advisory_xact_lock` + `DELETE ... WHERE id = ANY($mergedIds)` đạt `0` mất update khi load lại fresh từ DB.
2. **Bài kiểm tra Ngẫu nhiên Chạy kéo dài (Randomized Multi-Gateway Fuzz/Stress Test — `ADR-0004`):** Chạy **≥ 200–500 lượt lặp** với thứ tự sự kiện ngẫu nhiên (kết nối/ngắt kết nối bất kỳ giữa 2 Gateway, thứ tự gõ ngẫu nhiên, chế độ offline ngẫu nhiên, compaction chạy xen kẽ ngẫu nhiên) — khẳng định 100% hội tụ và `0` mất update.
3. **Thu hồi quyền `EDITOR → VIEWER` khi đang sửa (`SPIKE-02` Kịch bản E):** Kiểm tra `ctrl:revoke` (`DOC_ROLE_CHANGED`) chặn ngay frame `Yjs Update` tiếp theo (`4003`), không lọt vào DB.
4. **Playwright TipTap DOM Test cho Custom Comment Mark:** Kiểm tra 2 trình duyệt thật sửa chéo vùng quanh `commentThread` Mark và đóng mở offline `y-indexeddb`.

### 2.3 Giai đoạn 5 (`EPIC-SRCH` — Security, Order & Pagination Tests)
1. **Mini-spike đầu GĐ5 (`RSK-021`):** Đo độ trễ Meilisearch với `50.000` documents và `100 / 300 / 500` `acl_tokens` trước khi code full module Search (ngưỡng Pass viết trước: `p95 < 100 ms`, `p99 < 200 ms`, `0` filter parse errors).
2. **Thu hồi quyền trong lúc đang tìm kiếm liên tục (`SPIKE-03` Kịch bản A):** Ép độ trễ đồng bộ index 1.5s khi xoá thành viên khỏi kênh Private và khi lật kênh `PUBLIC → PRIVATE`; kiểm tra `0` rò rỉ kết quả, snippet, gợi ý hay `totalHits` thô.
3. **Event lệch thứ tự `Deleted` trước `Created/Updated` (`SPIKE-03` Kịch bản B):** Xác minh Indexer version check không làm hồi sinh tin đã xoá.
4. **Phân trang vòng lặp + Cursor thứ hạng gốc sau post-check (`SPIKE-03` Kịch bản C):** Kiểm tra kịch bản ≥ 75% hit đầu bị loại vẫn trả đủ trang hợp lệ theo cursor gốc.
5. **Guest Directory Isolation & Wiki Backlinks ACL:** Xác minh Guest không tìm thấy danh bạ thành viên và không thấy Backlink trỏ tới Restricted Space.

---

### 2.4 Nguyên tắc Khẳng định Xác định Trong CI vs Số đo Hiệu năng (Vá Bước 0.6)
- **Test CI chỉ fail theo bất biến đúng đắn xác định (deterministic correctness):** Không đặt ngưỡng số đo wall-clock hoặc tỷ lệ gom lô phụ thuộc tốc độ CPU (ví dụ `rangeCalls < burstCount * 3` hay `latenciesMs < 200 ms`) làm điều kiện đỏ/xanh trên runner CI chia sẻ tài nguyên — thực tế CI #6 từng fail giả `40 < 40` khi runner nghẽn CPU khiến waiter lock Redis vượt `90 ms` và rơi về fallback an toàn.
- **Thay thế bằng khẳng định xác định:**
  1. Single-flight ([single-flight.test.ts](../../apps/gateway/src/single-flight.test.ts)): dùng async barrier kiểm soát đồng thời để chứng minh N yêu cầu trùng cùng key chỉ gọi nguồn **đúng 1 lần**, cùng nhận kết quả hợp lệ và giải phóng slot khi lỗi.
  2. Delivery & `O(1)` SQL ([chat-core.test.ts](../../tests/integration/chat-core.test.ts), [chat-collab.test.ts](../../tests/integration/chat-collab.test.ts)): khẳng định `singleCalls === 0` (không N+1), giao đủ 100% dãy `seq` liên tục `[1..N]` không trùng không rớt, và đếm số SQL hằng số (`[6, 6, 6]`).
  3. Toàn bộ số liệu `ms`, `msg/s`, `batches/s`, tỷ lệ giảm hydrate nằm riêng trong các kịch bản benchmark & [load-test-report.md](./load-test-report.md).
