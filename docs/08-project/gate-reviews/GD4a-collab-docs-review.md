# Gate Review Giai đoạn 4a: Vá GĐ3c & Soạn thảo Cộng tác (TipTap MIT + Yjs CRDT)

**Nhánh thực hiện:** `feat/GD4a-collab-docs` *(tách từ `main` `0e20235` sau CI #5 xanh; không merge vào `main` trước khi mở PR và CI GitHub xanh)*  
**Ngày kiểm tra:** 2026-11-30  
**Vai trò đánh giá:** `[VAI: Code Reviewer]`, `[VAI: Security Engineer]`

---

## 1. Review Độc lập (Lỗi Thật Đã Phát hiện & Sửa trong Đợt này)

1. **`[Bug #1 — Gateway Yjs Read-Only SyncStep2 DeleteSet False Positive]` `VIEWER` bị ngắt `4003 FORBIDDEN_WRITE` khi mở tài liệu từng xoá chữ:**
   - *Phát hiện:* Khi chạy bài **Randomized Fuzz Test 250 vòng** có xen kẽ thao tác xoá chữ (`deleteText`) và đảo vai trò `VIEWER <-> EDITOR`, `yjs-docs.ts` ban đầu chỉ cho phép `SyncStep2` dài `<= 2` byte là handshake rỗng. Tuy nhiên trong Yjs, `Y.encodeStateAsUpdate(doc, remoteSv)` luôn tuần tự hoá kèm `DeleteSet` lịch sử khiến `SyncStep2` vượt 2 byte dù `VIEWER` không thêm hay xoá bất kỳ ký tự nào — dẫn tới Gateway tưởng nhầm là ghi trái phép và đóng socket `4003`.
   - *Cách xử lý:* Giải mã payload `SyncStep2` trong [yjs-docs.ts](../../../apps/gateway/src/yjs-docs.ts#L604) đối chiếu `decoded.structs` và `decoded.ds.clients` so với `room.ydoc`: chỉ xem là frame ghi (`FORBIDDEN_WRITE`) khi có struct hoặc vùng xoá thực sự mới (`hasNewStructs || hasNewDeletes`); đồng thời ở client [collab-doc-editor.tsx](../../../apps/web/src/components/collab-doc-editor.tsx#L272) không gửi `SyncStep2` khi vai trò hiện tại là chỉ đọc.
2. **`[Bug #2 — Named Version Restore Race < 400ms Gateway Buffer]` Thao tác vừa gõ/dán còn nằm trong buffer 400 ms không bị xoá khi Restore:**
   - *Phát hiện:* Khi chạy E2E hai trình duyệt thật (`collab-docs.spec.ts`), Alice vừa dán `CleanPasteToken` và bấm khôi phục `V1` ngay sau ~30 ms (trước lúc Gateway flush 400 ms xuống PostgreSQL). Vì `DocsService.restoreNamedVersion` tính delta đối chiếu trạng thái DB chưa có token vừa dán, `CleanPasteToken` vẫn sót lại trên RAM Gateway.
   - *Cách xử lý:* Giữ nguyên cơ chế gom lô 400 ms cho gõ phím thông thường, đồng thời bổ sung khung `DOC_MSG_FLUSH = 3` ([yjs-docs.ts](../../../apps/gateway/src/yjs-docs.ts#L696), [collab-doc-editor.tsx](../../../apps/web/src/components/collab-doc-editor.tsx#L176)) để Web UI ép Gateway flush phòng xuống DB xong xuôi trước khi gọi `POST /versions` hoặc `POST /versions/:id/restore`.
3. **`[Perf #3 — Flat Y.mergeUpdates O(K^2)]` Nghẽn khi hợp nhất `10.000–50.000` updates rời rạc:**
   - *Phát hiện:* Khi chạy benchmark GĐ4a trên mốc `10.000` updates, `Y.mergeUpdates(parts)` phẳng tiêu tốn `2.365,45 ms` và đứng hình vượt `> 5` phút ở `50.000` updates.
   - *Cách xử lý:* Tạo hàm `mergeUpdatesInChunks(updates, Y.mergeUpdates, 250)` trong [doc-sanitize.ts](../../../packages/shared/src/doc-sanitize.ts#L62) dùng chung cho cả API read lẫn Worker compaction — giảm thời gian mở tài liệu `10.000` updates chưa nén xuống `99,18 ms` (và sau compaction chỉ còn `12,69–47,68 ms` cho `1k–50k`).
4. **`[Bug #4 — Awareness Peer Display Name Mismatch]` Con trỏ TipTap hiển thị tên fallback do lệch field API:**
   - *Phát hiện:* Khi chạy E2E hai trình duyệt lần đầu, `/api/v1/workspaces/:wsId/members` trả trường `userId` thay vì `id`, làm danh sách `doc-presence-list` và select ACL chọn sai định danh.
   - *Cách xử lý:* Sửa [docs/[docId]/page.tsx](../../../apps/web/src/app/workspaces/[workspaceId]/docs/[docId]/page.tsx) ánh xạ đúng `m.userId ?? m.id`.
5. **`[Security/Schema #5 — XSS Pasted HTML & ProseMirror Separator]`**
   - *Kiểm tra:* Xác nhận `ProseMirror` tự chèn `<img class="ProseMirror-separator">` (không có `src`/`onerror`) để định vị con trỏ, còn mọi payload `<img src=x onerror=...>`, `<svg onload=...>`, `<script>` khi dán đều bị loại bỏ bởi `sanitizePastedDocHtml` (`window.__xss = undefined`); `javascript:alert(1)` bị chặn ở `isAllowedDocLinkUrl`; CSP trả `object-src 'none'`, `frame-ancestors 'none'`.

---

## 2. Phạm vi Bảo lưu / Dời Sau Có Chủ đích

- **Custom inline `commentThread` ProseMirror mark:** Không triển khai trong GĐ4a theo quy tắc ưu tiên độ ổn định lõi (`TipTap MIT + Yjs + Safe Compaction + ACL + Security`); vai trò `COMMENTER` đã được cưỡng chế chặn ghi nội dung ở Gateway. Sẽ bổ sung cùng luồng bình luận tài liệu / Wiki trong đợt kế tiếp.

---

## 3. Báo cáo Trung thực ĐÃ CHẠY / CHƯA CHẠY

| Hạng mục | Trạng thái | Lệnh & Kết quả Thực tế |
|---|---|---|
| **DB Migrations (`0001..0015`)** | **ĐÃ CHẠY** | `pnpm db:migrate` × 2 lần liên tiếp dưới `nexushub_schema_owner` (`rolsuper=false, rolbypassrls=false`): áp dụng tới `0015_collab_docs_gd4a.sql`, lần 2 `none (up to date)`. |
| **License & Docs Audit** | **ĐÃ CHẠY** | `pnpm audit:deps` (`Checked 8 package manifests: 0 forbidden dependencies`, `51` gói Yjs/TipTap/ProseMirror xác minh giấy phép `MIT` tại [dependency-policy.md](../../06-security/dependency-policy.md)); `pnpm audit:docs` (`0 broken links`). |
| **Lint / Format / Typecheck / Build** | **ĐÃ CHẠY** | `pnpm lint` (`0` lỗi), `pnpm format:check` (100% đạt), `pnpm build` (bao gồm `next build --webpack`), `pnpm typecheck` (`6/6` packages đạt). |
| **Unit Tests** | **ĐÃ CHẠY** | `pnpm test:unit` — **`4` files, `21/21` passed** (`shared` gồm test XSS `doc-sanitize` `8/8`, `auth` `10/10`, `observability` `2/2`, `proxy-guard` `1/1`). |
| **Integration Tests (Testcontainers)** | **ĐÃ CHẠY** | `pnpm test:integration` — **`8` files, `51/51` passed** (`ci-rls-check` `5/5`, `tenant-isolation` `12/12`, `auth-workspace` `5/5`, `chat-core` `10/10`, `chat-collab` `7/7`, `large-channel-gd3c` `5/5` gồm 250-op bucket storm `0` deadlock/`0` drift & topic ACL, `docs-collab` `6/6` gồm Spike 02 A–E & **250-round multi-GW fuzz test**, `otel-outbox-trace` `1/1`). |
| **E2E Tests (Playwright 2 trình duyệt)** | **ĐÃ CHẠY** | `pnpm test:e2e` (`node scripts/run-e2e.mjs`) — **`4/4` passed** (`16.9s`: auth, chat reconnect, chat collab + unread, và 2-browser TipTap co-edit + awareness + offline `y-indexeddb` merge + XSS/CSP + Named Version restore + live `EDITOR->VIEWER` downgrade). |
| **Benchmark Hiệu năng GĐ4a** | **ĐÃ CHẠY** | `node --expose-gc --experimental-strip-types scripts/run-benchmark-gd4a.ts` — Mở doc `1k / 10k / 50k` updates (`12,69 / 24,52 / 47,68 ms` sau compaction), sync `p50=0,80ms`/`p95=1,39ms`, RAM `998,44 KiB/phòng`, DB batch `1.283,1 batches/s` ([load-test-report.md §6](../../05-quality/load-test-report.md#6-kết-quả-đo-hiệu-năng-soạn-thảo-cộng-tác-gđ4a-tiptap-mit--yjs--compaction)). |
| **BƯỚC 0 Vá GĐ3c (5/5 commits)** | **ĐÃ CHẠY** | Tách 4 Driver Shards định vị bão hoà Gateway CPU (`77,3–87,4%`) vs Driver (`<= 31,8%`), đo lại với defaults (`500 WS` `149,53ms`), thêm 16-bucket `channel_member_buckets` (`0014`), test topic ACL & `6` SQL/tin. |
| **GĐ4b Wiki & CI GitHub trên PR mới** | **CHƯA CHẠY** | Chủ đích dừng trước GĐ4b chờ người dùng kiểm tra, mở PR `feat/GD4a-collab-docs` và chạy CI trên GitHub Actions. |
