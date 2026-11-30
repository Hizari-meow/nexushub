# Code Tour GĐ4a: Soạn thảo Cộng tác (TipTap MIT + Yjs CRDT, Compaction & ACL)

**Mục tiêu tài liệu:** Giải thích rõ toàn bộ luồng gõ phím -> lưu offline `y-indexeddb` -> đồng bộ WebSocket đa Gateway -> kiểm quyền từng frame -> ghi DB theo lô 400 ms -> compaction bằng khoá advisory trên PostgreSQL để bạn đọc hiểu, bảo trì và tự tin phản biện mọi kịch bản lỗi.

---

## 1. Kiến trúc & Luồng Đầu-Cuối (Bình thường, Mất mạng & Từ chối Quyền)

```mermaid
flowchart TD
  Browser["Trình duyệt (TipTap MIT + Y.Doc)"] -->|"Gõ phím & dán HTML (sanitizePastedDocHtml)"| IDB["IndexeddbPersistence (y-indexeddb)"]
  IDB -->|"Offline: giữ cục bộ, đợi online -> SyncStep1/2"| Browser
  Browser -->|"Online: WSS /ws/docs/:docId?ticket=..."| GW["Gateway YjsDocsManager (loadingRooms + earlyQueue)"]

  GW -->|"Kiểm quyền handshake + PER-FRAME"| ACL{"role = OWNER / EDITOR?"}
  ACL -->|"Không (VIEWER/COMMENTER)"| REJ["Trả WRITE_REJECTED + Log + Close 4003"]
  ACL -->|"Có & Size/Rate OK"| ROOM["Y.Doc Phòng RAM (nhả ACK StateVector)"]

  ROOM -->|"1. Fan-out tức thì peers cục bộ + Redis ws:{wsId}:doc:{docId}"| PEERS["Các Gateway khác & Browser khác"]
  ROOM -->|"2. Gom buffer ~400 ms (hoặc DOC_MSG_FLUSH)"| APIINT["POST /internal/v1/docs/:docId/yjs-updates"]
  APIINT -->|"INSERT (BIGSERIAL id, KHÔNG seq tự cấp)"| PG[("PG 16: doc_yjs_updates (FORCE RLS)")]

  Worker["Worker compactDocumentUpdates (worker_system_user)"] -->|"pg_advisory_xact_lock + Y.mergeUpdates"| PG
  Worker -->|"INSERT snapshot_version+1 & DELETE WHERE id = ANY($mergedIds)"| SNAP[("doc_snapshots")]

  AdminRevoke["Admin hạ/thu hồi quyền (PUT /acls)"] -->|"Redis ctrl:revoke <= 2 s (+ rà soát định kỳ)"| GW
  GW -->|"DOC_ROLE_CHANGED -> Readonly / DOC_ACCESS_REVOKED -> clearData() IndexedDB"| Browser
```

---

## 2. 7 Hàm / Thành phần Trọng tâm Cần Đọc Trước Khi Sửa Code

1. **`getOrLoadRoom` & `gw_sync_step1`** — [yjs-docs.ts](../../apps/gateway/src/yjs-docs.ts#L224)
   - Khử trùng mở phòng đồng thời bằng `loadingRooms` map (tránh 2 user cùng tạo đè 2 `Y.Doc()`), đăng ký `redisSub` topic `ws:{wsId}:doc:{docId}` **trước** khi gọi Internal API nạp DB snapshot+updates (tránh rớt update đang bay lúc load DB), rồi phát `gw_sync_step1` sang các Gateway khác để kéo nốt phần chưa flush trong bộ đệm 400 ms.
2. **`handleAuthenticatedConnection` (Per-Frame ACL, Size/Rate Limit & `DOC_MSG_FLUSH`)** — [yjs-docs.ts](../../apps/gateway/src/yjs-docs.ts#L532)
   - Đệm `earlyQueue` trong lúc kiểm tra ACL, kiểm tra giới hạn khung (`256 KiB`), rate limit per-`(doc, user)`, từ chối ngay (`WRITE_REJECTED`, `4003 FORBIDDEN_WRITE`) nếu `VIEWER`/`COMMENTER` gửi `Update` hoặc `SyncStep2` có struct/delete mới, và xử lý `DOC_MSG_FLUSH` ép flush ngay khi người dùng bấm lưu/khôi phục phiên bản.
3. **`flushRoom` & `dropAllWithoutFlush`** — [yjs-docs.ts](../../apps/gateway/src/yjs-docs.ts#L144)
   - Gộp các update trong cửa sổ `400 ms` bằng `Y.mergeUpdates` thành 1 dòng ghi vào PostgreSQL; nếu Gateway sập ngang giữa 400 ms mà chưa kịp flush, client sống sót giữ update cục bộ vẫn tự đồng bộ lại qua Gateway dự phòng bằng `SyncStep1/2`.
4. **`compactDocumentUpdates` (`pg_advisory_xact_lock` + `ANY($mergedIds)`)** — [doc-compactor.ts](../../apps/worker/src/doc-compactor.ts#L37)
   - Chạy dưới role tối thiểu `worker_system_user` (chỉ đọc/xoá `doc_yjs_updates`, thêm `doc_snapshots`, cập nhật 2 cột `documents`; bị `permission denied` khi chạm `doc_acls`/`doc_named_versions`), khoá giao dịch theo tài liệu rồi **chỉ xoá đúng các ID vừa merge (`id = ANY($3::bigint[])`)**.
5. **`DocsService.restoreNamedVersion`** — [docs.service.ts](../../apps/api/src/docs/docs.service.ts#L668)
   - Khôi phục một phiên bản đặt tên bằng cách tính toán biến đổi trên `Y.Doc` để sinh ra **bản cập nhật Yjs mới** (giữ nguyên toàn bộ lịch sử trước đó và đẩy ngay tới các client đang mở qua Redis), không ghi đè/xoá ngược dòng thời gian.
6. **`CollabDocEditor` (`TipTap MIT + y-indexeddb + ACK tracking`)** — [collab-doc-editor.tsx](../../apps/web/src/components/collab-doc-editor.tsx#L86)
   - Kết hợp `StarterKit (history: false)`, `Collaboration`, `CollaborationCursor`, `Link (isAllowedUri)`, lưu cục bộ bằng `IndexeddbPersistence`, đối chiếu `DOC_MSG_ACK` (`StateVector` clock) để theo dõi trạng thái `synced`/`syncing`/`offline`, tự gửi lại sửa offline khi có mạng, và gọi `persistence.clearData()` khi nhận `DOC_ACCESS_REVOKED`.
7. **`isAllowedDocLinkUrl` & `sanitizePastedDocHtml`** — [doc-sanitize.ts](../../packages/shared/src/doc-sanitize.ts#L1)
   - Whitelist chỉ `http:`, `https:`, `mailto:`, `/` (cấm `javascript:`, `data:`, `vbscript:`, `//`) và loại bỏ thẻ `<script>`, `<svg>`, `<img>`, thuộc tính `on*` khi người dùng dán HTML từ ngoài vào editor.

---

## 3. 8 Câu hỏi Tự kiểm tra Kiến thức (Self-Test Q&A)

1. **Tại sao bảng `doc_yjs_updates` BỎ cột `seq` tự cấp và compaction BẮT BUỘC phải xoá bằng `WHERE id = ANY($3::bigint[])` thay vì `WHERE id <= $maxId`?**
   - *Trả lời:* (1) Yjs CRDT định danh phần tử bằng Lamport clock nội tại `(clientID, clock)` nên không cần số thứ tự toàn cục `seq` (tránh tranh chấp row lock khi nhiều Gateway ghi đồng thời); (2) Trong PostgreSQL `READ COMMITTED`, `BIGSERIAL id` được cấp theo thứ tự gọi `nextval`, **không** đảm bảo thứ tự `COMMIT`: giao dịch T1 lấy `id=100` có thể commit **sau** giao dịch T2 lấy `id=101`. Nếu Worker đọc thấy tới `id=101`, merge rồi chạy `DELETE WHERE id <= 101`, nó có thể xoá nhầm dòng `id=100` vừa commit muộn mà chưa hề được merge (đây chính là lỗi thật ở Spike 02 Lượt 1). Dùng `pg_advisory_xact_lock` + chỉ xoá đúng tập ID đã đọc `id = ANY($mergedIds)` triệt tiêu hoàn toàn nguy cơ mất dữ liệu.

2. **Tại sao ngoài kiểm tra quyền lúc bắt tay WebSocket, Gateway vẫn phải kiểm tra ACL trên TỪNG frame `DOC_MSG_SYNC` đến từ client?**
   - *Trả lời:* Trong cộng tác thời gian thực, kết nối WebSocket có thể giữ mở hàng giờ. Nếu Owner hạ quyền một người từ `EDITOR` xuống `VIEWER` lúc kết nối đang mở (hoặc kẻ tấn công dùng client sửa UI tự gửi nhị phân dù giao diện khoá), nếu chỉ check lúc mở kết nối thì người đó vẫn tiếp tục ghi đè CRDT vào phòng. Kiểm tra `peer.role !== "OWNER" && peer.role !== "EDITOR"` cho từng frame ghi đảm bảo server từ chối và ghi log ngay lập tức (`4003 FORBIDDEN_WRITE`).

3. **Khi `VIEWER` mở một tài liệu từng có lịch sử xoá chữ (`backspace`), vì sao `yjs-docs.ts` cần kiểm tra `decoded.structs` & `decoded.ds` cho `SyncStep2` thay vì chặn cứng mọi `SyncStep2` dài hơn 2 byte?**
   - *Trả lời:* Đây là **lỗi thật bắt được qua Fuzz Test 250 vòng**! Trong Yjs, `Y.encodeStateAsUpdate(doc, remoteStateVector)` luôn tuần tự hoá cả `DeleteSet` của tài liệu ngay cả khi không có ký tự mới nào, làm payload `SyncStep2` > 2 byte. Nếu chặn ngây thơ theo độ dài, mọi `VIEWER` mở tài liệu từng có thao tác xoá chữ sẽ bị tưởng nhầm là đang ghi lậu và bị ngắt `4003`. Vì vậy Gateway giải mã `SyncStep2` để phân biệt rõ ràng: chỉ chặn khi `hasNewStructs || hasNewDeletes` vượt quá `room.ydoc` hiện có (và ở client chỉ cho `OWNER`/`EDITOR` gửi `SyncStep2`).

4. **Khi user vừa paste/gõ nội dung rồi bấm ngay "Lưu mốc" hoặc "Khôi phục phiên bản" trong `< 400 ms`, chuyện gì xảy ra nếu Gateway chưa kịp flush bộ đệm xuống PostgreSQL?**
   - *Trả lời:* Lỗi thật này đã lộ diện ngay khi chạy E2E hai trình duyệt: API đọc DB nên chưa thấy dòng gõ cuối vẫn nằm trong bộ đệm 400 ms trên RAM Gateway, làm bản restore bỏ sót thao tác vừa gõ. Giải pháp giữ batch 400 ms cho gõ phím bình thường nhưng gửi khung `DOC_MSG_FLUSH` (`3`) ngay trước khi gọi REST `POST /versions` hoặc `POST .../restore` để Gateway ép `flushRoom` xuống PostgreSQL trước.

5. **Nếu Gateway thứ 1 đang giữ update chưa flush trong RAM (`< 400 ms`) mà Gateway thứ 2 mới mở phòng cùng lúc, làm sao Gateway thứ 2 không bị thiếu phần buffer đó?**
   - *Trả lời:* Trong `getOrLoadRoom`: Gateway thứ 2 **subscribe topic Redis `ws:{wsId}:doc:{docId}` trước**, sau đó mới đọc snapshot + updates từ PostgreSQL, và **cuối cùng phát `gw_sync_step1` (kèm StateVector hiện có của mình) qua Redis**. Gateway thứ 1 nhận được `gw_sync_step1` sẽ trả về `gw_sync_step2` chứa phần chênh lệch đang nằm trên RAM (`Y.encodeStateAsUpdate(room.ydoc, sv)`)!

6. **Ranh giới bảo mật của `y-indexeddb` khi người dùng bị thu hồi quyền lúc đang mất mạng (offline) là gì?**
   - *Trả lời:* Dữ liệu đã từng sync về máy trước khi mất quyền vẫn nằm vật lý trong `IndexedDB` của trình duyệt khi thiết bị còn offline (không ứng dụng web nào xoá từ xa được khi thiết bị không có mạng). Tuy nhiên ngay khi kết nối lại Gateway và nhận `DOC_ACCESS_REVOKED`, client tự gọi `persistence.clearData()` xoá bộ đệm cục bộ, còn phía server từ chối toàn bộ REST & WS update nên mọi thay đổi offline sau khi bị thu hồi đều vô hiệu trên hệ thống.

7. **Tại sao ở GĐ4a ta chọn **không** tự ý gắn `@tiptap-pro/*` và phải cấu hình cả `transformPastedHTML`, `Link.isAllowedUri` lẫn `Content-Security-Policy`?**
   - *Trả lời:* Gói Pro có giấy phép thương mại đóng (`RSK-013`, bị chặn bởi `pnpm audit:deps` — toàn bộ 51 gói Yjs/TipTap/ProseMirror cài đặt đều xác minh giấy phép `MIT`). Về bảo mật, kết hợp nhiều lớp phòng thủ chiều sâu (`RSK-006`): schema TipTap cố định (không HTML thô), lọc sự kiện `on*`/tag nguy hiểm khi dán (`sanitizePastedDocHtml`), whitelist giao thức URI (`http:`, `https:`, `mailto:`, `/`) chống `javascript:`, và header CSP `object-src 'none'`, `frame-ancestors 'none'` chặn thực thi script lạ kể cả khi phát sinh lỗi render.

8. **Tốc độ mở tài liệu ở `10.000` updates trước vs sau compaction cho thấy điều gì?**
   - *Trả lời:* Khi không nén (`10.000` dòng rời rạc trong `doc_yjs_updates`), mỗi lần mở tài liệu API + Yjs phải đọc và giải mã-hợp nhất tuần tự cả vạn bản cập nhật nhỏ (độ phức tạp tăng phi tuyến — đo thật **`2.365,45 ms`** ở `10.000` updates); sau khi Worker nén thành `1` bản `doc_snapshots`, thời gian mở giảm hơn trăm lần về mức **`16,74 ms`** ổn định.
