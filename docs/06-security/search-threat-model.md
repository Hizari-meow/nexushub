# Mô hình Đe dọa Cho Phân hệ Tìm kiếm (Search Threat Model — GĐ5)

**Người lập:** `[VAI: Security Engineer]`, `[VAI: Solution Architect]`  
**Phạm vi:** Chuỗi tìm kiếm Hybrid Fail-Closed (`Browser/Cmd+K -> apps/web -> apps/api SearchService -> Meilisearch v1.12 -> PostgreSQL FORCE RLS` và `PostgreSQL Triggers -> search_outbox_events -> apps/worker search-indexer -> Meilisearch`).  
**Tài liệu liên quan:** [ADR-0010](../03-architecture/adr/ADR-0010-unified-authorization-and-search-acl-sync.md) · [ADR-0012](../03-architecture/adr/ADR-0012-deleted-message-retention.md) · [pre-deploy-checklist.md §3.3](../07-operations/pre-deploy-checklist.md#3-đối-chiếu-giới-hạn-bộ-nhớ-mem_limit-với-thiết-kế-phòng-cộng-tác--hành-vi-sát-trần) · [code-tour-GD5.md](../09-learning/code-tour-GD5.md)

---

## 1. Sơ đồ Ranh giới Tin cậy (Trust Boundaries)

```mermaid
flowchart LR
  subgraph TB1["Miền Ngoài (Untrusted Client)"]
    User["Trình duyệt / Cmd+K<br/>(Chỉ giữ Access JWT 15p trong RAM<br/>KHÔNG bao giờ thấy Meili Key/Tenant Token)"]
  end

  subgraph TB2["Miền Ứng dụng Edge / API"]
    Web["Web Proxy / Caddy"]
    API["apps/api (SearchService)<br/>Giữ: MEILI_SEARCH_KEY + MEILI_SEARCH_KEY_UID<br/>+ app_rls_user (PG FORCE RLS)"]
  end

  subgraph TB3["Miền Nội bộ Docker (internal: true, 0 ports host)"]
    Worker["apps/worker (search-indexer)<br/>Giữ: MEILI_INDEXER_KEY<br/>+ search_indexer_user (PG FORCE RLS)"]
    Init["meili-init (chạy 1 lần rồi thoát)<br/>Chỉ nơi này có MEILI_MASTER_KEY"]
    Meili["Meilisearch v1.12<br/>Volume LMDB /meili_data (VĂN BẢN THUẦN)"]
    PG[("PostgreSQL 16 (Nguồn chân lý FORCE RLS)")]
  end

  User -->|"HTTPS + Bearer JWT"| Web --> API
  API -->|"1. SQL đọc scope + 2. Hậu kiểm Fail-Closed"| PG
  API -->|"HTTP internal + Tenant Token HS256 (ttl 60s)"| Meili
  Worker -->|"Đọc cột chỉ mục tối thiểu"| PG
  Worker -->|"Batch upsert/delete (MEILI_INDEXER_KEY)"| Meili
  Init -.->|"Bootstrap khoá lúc dựng cụm"| Meili
```

---

## 2. Những Gì Khoá Chỉ-tìm (`MEILI_SEARCH_KEY`) & Tenant Token HS256 BẢO VỆ vs KHÔNG BẢO VỆ

> [!WARNING]
> **Nguyên tắc trung thực về giới hạn kiểm soát:** Tuyệt đối không coi Tenant Token HS256 hay khoá chỉ-tìm `MEILI_SEARCH_KEY` là cơ chế mã hoá hay cô lập tuyệt đối trước một container `api` đã bị chiếm quyền!

### 2.1. Những gì `MEILI_SEARCH_KEY`, `MEILI_INDEXER_KEY` & Tenant Token **CÓ BẢO VỆ**

1. **Giới hạn hành động khi lộ đơn lẻ từng khoá (Blast-Radius Limiting Between Operations):**
   - Nếu lộ `MEILI_SEARCH_KEY` (hoặc `api` gặp lỗi logic ghi nhầm): Meilisearch từ chối `HTTP 403` mọi thao tác **ghi/sửa/xoá tài liệu, đổi settings hoặc đọc/sinh khoá mới (`/keys`)** vì khoá này chỉ có `actions: ["search"]` trên `indexes: ["nexushub_search*"]`.
   - Nếu lộ `MEILI_INDEXER_KEY` (ở `worker`): không thể tạo thêm khoá mới hoặc nâng quyền lên `*` (`POST /keys` trả `403`); chỉ `MEILI_MASTER_KEY` (được `assertProductionSecurityConfig` chặn trên cả `api` lẫn `worker` ngoài `dev/test`) mới quản trị được khoá.
2. **Khoá cứng `workspace_id` theo từng request khi Tenant Token rời sang tầng phụ trợ/Client hoặc bị truyền filter sai:**
   - Khi ký Tenant Token HS256 (`createMeiliWorkspaceTenantToken`, `ttlSeconds = 60`), Meilisearch bắt buộc giao mọi kết quả với biểu thức `workspace_id = "<wsId>"` được nhúng trong JWT đã ký, chặn việc sử dụng chính Tenant Token đó để truy vấn chéo sang workspace khác dù filter body có cố truyền `workspace_id` khác (`search.test.ts` đã kiểm chứng).
3. **Chặn Filter Injection & XSS đầu ra từ người dùng:**
   - `buildServerEnforcedFilter` chỉ dựng chuỗi `filter` từ UUID và regex token xác thực ở server (`STRICT_UUID_RE`, `STRICT_ACL_TOKEN_RE`), không bao giờ nội suy chuỗi `q` hay `cursor` do user gửi vào `filter`.
   - Mọi HTML đầu ra đều escape qua sentinel nonce + React `<span>`/`<mark>` (`0` `dangerouslySetInnerHTML`).
4. **Đảm bảo ACL tức thời & Xoá mềm khi chưa đồng bộ xong (qua Hậu kiểm PostgreSQL):**
   - Lớp `postCheckHitsTx` chạy trên PostgreSQL live (`FORCE RLS`) loại 100% kết quả vừa bị thu hồi quyền, vừa xoá mềm (`ADR-0012`), `DRAFT`, `ARCHIVED` ngay cả khi Meilisearch trễ đồng bộ; và trả **`HTTP 503` (Fail-Closed)** nếu DB lỗi.

### 2.2. Những gì Tenant Token & `MEILI_SEARCH_KEY` **KHÔNG BẢO VỆ**

1. **Container `api` bị chiếm quyền (RCE hoặc đọc biến môi trường / bộ nhớ của `api`):**
   - **Thất bại kiểm soát hoàn toàn đối với tính bí mật của chỉ mục:** Vì bản thân `api` **nắm giữ cả `MEILI_SEARCH_KEY` lẫn `MEILI_SEARCH_KEY_UID`** để thực hiện tìm kiếm và ký Tenant Token, kẻ tấn công chiếm được `api` có thể:
     - Gọi thẳng `http://meilisearch:7700/indexes/nexushub_search/search` bằng chính `MEILI_SEARCH_KEY` **mà không cần gắn Tenant Token hay filter `workspace_id`**, đọc được **toàn bộ chỉ mục của mọi workspace** (mọi tin nhắn, tên kênh, tiêu đề tài liệu/Wiki đã lập chỉ mục).
     - Hoặc dùng `MEILI_SEARCH_KEY` + `MEILI_SEARCH_KEY_UID` tự ký Tenant Token HS256 hợp lệ cho **bất kỳ `workspace_id` nào**.
   - **Biện pháp đi kèm bắt buộc:** Tenant Token chỉ là lớp phòng thủ bổ sung chống lỗi nhầm `workspace_id` giữa các request — **không thay thế** việc bảo vệ container `api` (`read_only: true`, non-root `uid=100`, cô lập Secret, vá lỗ hổng app/dependency `pnpm audit`).
2. **Meilisearch lưu dữ liệu DẠNG VĂN BẢN THUẦN (Plaintext) trong volume `/meili_data`:**
   - Cơ sở dữ liệu LMDB bên trong volume `nexushub_meili_data` lưu nguyên vẹn `title`, `content`, `title_folded`, `content_folded`, tên kênh/space và `acl_tokens` ở dạng **không mã hoá cấp ứng dụng**.
   - Ai đọc được thư mục volume trên host Docker (host bị root compromise, phân quyền thư mục lỏng `world-readable`, hoặc bản snapshot/backup ổ đĩa chưa mã hoá) đều đọc được toàn bộ nội dung văn bản đã index mà **không cần bất kỳ khoá API hay Tenant Token nào**.
3. **Bản ghi trên máy khách trình duyệt & log:**
   - Nếu `MEILI_SEARCH_KEY` hoặc Tenant Token từng bị trả nhầm ra trình duyệt thì client có thể truy vấn trực tiếp nếu endpoint Meilisearch mở ra Internet. Vì vậy hệ thống **tuyệt đối chỉ dùng `MEILI_SEARCH_KEY` & Tenant Token ở server-to-server phía sau `api`** và **không bao giờ mở cổng Meilisearch ra host hay Internet**.
4. **Thu hồi quyền mức kênh/space/tài liệu trong khoảng trễ bất đồng bộ nếu bỏ qua hậu kiểm:**
   - Tenant Token HS256 chỉ khoá theo **`workspace_id`**, không chứa danh sách `acl_tokens` chi tiết và cũng không biết việc user vừa bị đá khỏi kênh riêng tư hoặc một trang Wiki vừa chuyển sang `DRAFT` nếu PostgreSQL post-check (`postCheckHitsTx`) không chạy.

---

## 3. Ma trận Đe dọa & Biện pháp Đối ứng Bắt buộc

| Bề mặt Tấn công | Khả năng Kẻ tấn công | Lỗ hổng nếu Thiếu Kiểm soát | Biện pháp Thực thi & Checklist Triển khai |
|---|---|---|---|
| **RCE / Lộ Env của `api`** | Có `MEILI_SEARCH_KEY`, `MEILI_SEARCH_KEY_UID`, `app_rls_user` | Đọc toàn bộ chỉ mục Meilisearch mọi workspace (Tenant Token không chặn được). | Không cấp `MEILI_MASTER_KEY` hay `MEILI_INDEXER_KEY` cho `api` (`prod-env.ts`); `read_only: true`, non-root `uid=100`, giữ `postgres`/`meilisearch` trong mạng `internal: true`. |
| **Truy cập Đĩa / Host Volume `/meili_data`** | Đọc trực tiếp tệp LMDB `data.mdb` | Đọc văn bản thuần toàn bộ tin nhắn, tài liệu, wiki đang xuất bản. | **[pre-deploy-checklist.md §3.3](../07-operations/pre-deploy-checklist.md#3-đối-chiếu-giới-hạn-bộ-nhớ-mem_limit-với-thiết-kế-phòng-cộng-tác--hành-vi-sát-trần):** quyền thư mục `chmod 700` theo uid container, **mã hoá toàn bộ đĩa/volume (LUKS2 / Cloud KMS)**, không đẩy `/meili_data` unencrypted lên backup công cộng. |
| **Mở nhầm cổng Meilisearch (`7700`) qua Docker** | Truy cập trực tiếp HTTP Meilisearch từ Internet | Docker bypass quy tắc `ufw`; brute-force/tấn công trực tiếp API tìm kiếm. | **0** khai báo `ports:` cho `meilisearch` trong [docker-compose.prod.yml](../../docker-compose.prod.yml); chỉ gắn mạng `internal: true`; quét `nmap`/`ss` từ ngoài ở bước release gate. |
| **Thu hồi quyền giữa chừng / Lệch chỉ mục** | Gửi `/search` hoặc `/suggest` trong lúc Worker chưa xả xong outbox | Đọc sót nội dung kênh/space/doc vừa mất quyền hoặc tin vừa xoá mềm. | `postCheckHitsTx` live trên PG `FORCE RLS` + Fail-Closed `HTTP 503` khi PG lỗi; `search_index_state` tombstone chống zombie (`ADR-0012`); `search:check-consistency` & `search:reindex` sau mọi khôi phục DB. |
| **Filter Injection & XSS trong `q` / Snippet** | Tiêm ngoặc kép/toán tử vào `q`, chèn `<script>` / `<img>` | Vượt filter kênh hoặc thực thi JS trên người dùng khác. | `buildServerEnforcedFilter` tách biệt hoàn toàn khỏi `q`; escape HTML + sentinel nonce + React `<mark>`. |
