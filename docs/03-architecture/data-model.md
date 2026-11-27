# Mô hình Dữ liệu (Data Model) — NexusHub (MVP Lõi)

**Phiên bản:** 1.1.0 (Cập nhật sau Review độc lập GĐ1: DB Roles, Partitioned FK, Safe Yjs Compaction, Joined Channels)  
**Người lập:** `[VAI: Solution Architect]`  
**Hệ quản trị:** PostgreSQL 16 (truy cập qua Drizzle ORM + SQL migrations theo `ADR-0007`)  
**Liên kết:** [ADR-0005](./adr/ADR-0005-multi-tenant-rls-and-partitioning.md), [ADR-0004](./adr/ADR-0004-crdt-yjs-vs-ot-and-tiptap-mit.md), [ADR-0010](./adr/ADR-0010-unified-authorization-and-search-acl-sync.md), [ADR-0011](./adr/ADR-0011-channel-sequence-and-unread-accounting.md)

---

## 1. Nguyên tắc Cô lập, DB Roles & Ràng buộc Chung

1. **Multi-tenant bắt buộc (`workspace_id`):** Ngoại trừ bảng hệ thống (`users`, `auth_identities`, `workspaces`), **100% bảng nghiệp vụ đều có `workspace_id UUID NOT NULL REFERENCES workspaces(id)`** cùng PostgreSQL **RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`)** kiểm tra `workspace_id = current_setting('app.workspace_id', true)::uuid`.
2. **Hai Database Roles tách biệt (`F-02`):**
   - **`app_rls_user` (Application API Role):** Không có `SUPERUSER`, không có `BYPASSRLS`; mọi truy vấn HTTP/Internal RPC đều chạy trong transaction bọc `SET LOCAL app.workspace_id = '<uuid>'`.
   - **`worker_system_user` (Least-Privilege System Role):** Đặt **`NOBYPASSRLS`** (KHÔNG cấp `BYPASSRLS` toàn cục). Chỉ được `GRANT` tối thiểu các bảng/hàm hệ thống thực sự cần: `SELECT` + `UPDATE (status, retry_count, next_retry_at, sent_at)` trên `outbox_events` dưới policy hẹp chỉ thấy/sửa dòng `status = 'PENDING'` (cấm sửa `payload`, cấm `INSERT`/`DELETE`), và `EXECUTE` hàm `SECURITY DEFINER` `ensure_messages_partitions(INT)` (sở hữu bởi role không phải superuser `nexushub_schema_owner`); bị PostgreSQL từ chối đọc trực tiếp các bảng nghiệp vụ khác (`messages`, `channels`, v.v.). Mọi luồng worker/pre-auth mới ở các giai đoạn sau phải xin cấp quyền rõ ràng theo từng bảng hoặc hàm kiểm soát.
   - **CI Schema Assertion (`NFR-05`):** Mọi migration đều bị kiểm tra tự động trong CI: bất kỳ bảng nào có cột `workspace_id` bắt buộc phải có `relrowsecurity = true AND relforcerowsecurity = true` trong `pg_class`.
3. **Soft-delete & Audit:** `messages`, `documents`, `wiki_pages` có `deleted_at TIMESTAMPTZ NULL`; `audit_logs` chỉ cấp quyền `INSERT` cho `app_rls_user` (không `UPDATE`/`DELETE`).

---

## 2. Sơ đồ Quan hệ Thực thể Tổng quát (ERD Mermaid)

```mermaid
erDiagram
  users ||--o{ workspace_memberships : "joins"
  workspaces ||--o{ workspace_memberships : "has"
  workspaces ||--o{ channels : "owns"
  channels ||--|| channel_sequences : "tracks_seq"
  channels ||--o{ channel_members : "joined_by"
  channels ||--o{ messages : "contains"
  messages ||--o{ message_reactions : "has_logical_ref"
  channels ||--o{ read_cursors : "tracks_unread"

  workspaces ||--o{ documents : "owns"
  documents ||--o{ doc_acls : "grants"
  documents ||--o{ doc_yjs_updates : "appends"
  documents ||--o{ doc_snapshots : "compacts"
  documents ||--o{ doc_named_versions : "tags"
  documents ||--o{ doc_comments : "annotates"

  workspaces ||--o{ wiki_spaces : "owns"
  wiki_spaces ||--o{ wiki_space_acls : "grants"
  wiki_spaces ||--o{ wiki_pages : "contains"
  wiki_pages ||--|| documents : "backed_by"
  wiki_pages ||--o{ wiki_links : "links"

  workspaces ||--o{ files : "stores"
  workspaces ||--o{ audit_logs : "audits"
  workspaces ||--o{ outbox_events : "emits"
```

---

## 3. Chi tiết Bảng, Index & Phân vùng

### 3.1 Identity & Workspace (`M1`)
| Bảng | Cột chính | Ràng buộc & Index đáng chú ý |
|---|---|---|
| `users` | `id (PK)`, `email`, `password_hash`, `display_name`, `avatar_url`, `status`, `created_at` | `UNIQUE(lower(email))` |
| `auth_identities` | `id (PK)`, `user_id`, `provider ('local'\|'google'\|'oidc')`, `provider_subject` | `UNIQUE(provider, provider_subject)` |
| `workspaces` | `id (PK)`, `slug`, `name`, `max_members (default 5000)`, `created_at` | `UNIQUE(slug)` |
| `workspace_memberships` | `id (PK)`, `workspace_id`, `user_id`, `role ('OWNER'\|'ADMIN'\|'MEMBER'\|'GUEST')`, `status ('ACTIVE'\|'DISABLED')`, `joined_at` | `UNIQUE(workspace_id, user_id)`; Index `(workspace_id, status, role)` |
| `workspace_invites` | `id (PK)`, `workspace_id`, `email`, `role`, `scoped_resource_grants (JSONB)`, `token_hash`, `expires_at`, `accepted_at` | `UNIQUE(token_hash)`; Index `(workspace_id, email)` |
| `refresh_sessions` | `id (PK)`, `workspace_id (NULLABLE cho pre-auth session)`, `user_id`, `token_family_id`, `token_hash`, `revoked_at`, `expires_at` | `UNIQUE(token_hash)`; Index `(token_family_id)`, `(user_id, revoked_at)` |

### 3.2 Chat Thời gian thực (`M2`)
| Bảng | Cột chính | Ràng buộc, Index & Phân vùng |
|---|---|---|
| `channels` | `id (PK)`, `workspace_id`, `type ('PUBLIC'\|'PRIVATE'\|'DM')`, `name`, `slug`, `dm_key`, `is_default BOOLEAN`, `member_count_cached`, `created_by`, `archived_at` | `UNIQUE(workspace_id, slug) WHERE slug IS NOT NULL`; `UNIQUE(workspace_id, dm_key) WHERE dm_key IS NOT NULL` |
| `channel_sequences` | `channel_id (PK)`, `workspace_id`, `last_seq BIGINT NOT NULL DEFAULT 0`, `last_message_at` | Tách bảng riêng giảm lock contention (`ADR-0011`) |
| `channel_members` | `workspace_id`, `channel_id`, `user_id`, `role ('ADMIN'\|'MEMBER')`, `muted_until`, `joined_at` | `PK(workspace_id, channel_id, user_id)`; Index `(workspace_id, user_id)` *(lưu các **Joined Channels**, gồm cả auto-join `#general` — `F-04`)* |
| **`messages` (Partitioned)** | `id`, `workspace_id`, `channel_id`, `seq BIGINT NOT NULL`, `client_message_id UUID NOT NULL`, `sender_id`, `parent_message_id (NULLABLE)`, `content_md`, `attachments_json`, `mentions_json`, `edited_at`, `deleted_at`, `created_at` | **Partition `RANGE (created_at)` theo tháng.** `PK(id, created_at)`. `UNIQUE(workspace_id, channel_id, seq, created_at)`. Index đọc lịch sử: `(workspace_id, channel_id, seq DESC)`. **Trade-off FK (`F-02`):** `parent_message_id` KHÔNG đặt FK vật lý tới `messages(id)` vì PostgreSQL bắt buộc FK vào bảng partitioned phải mang cả `created_at`; tính toàn vẹn kiểm tra trong transaction ứng dụng (`WHERE workspace_id = $ws AND channel_id = $ch AND id = $parentId`). |
| `message_idempotency_keys` | `workspace_id`, `channel_id`, `client_message_id`, `message_id`, `seq`, `created_at` | `PK(workspace_id, channel_id, client_message_id)` (bảng thường, dọn TTL 30 ngày) |
| `message_reactions` | `workspace_id`, `message_id`, `message_created_at`, `user_id`, `emoji`, `created_at` | `PK(workspace_id, message_id, user_id, emoji)`; bỏ FK vật lý tới `messages` (hoặc dùng composite FK `(message_id, message_created_at)` → chọn mang `message_created_at` + composite FK hoặc check ứng dụng, chốt chuẩn **mang `message_created_at` + `FOREIGN KEY (message_id, message_created_at) REFERENCES messages(id, created_at) ON DELETE CASCADE`**!) |
| `read_cursors` | `workspace_id`, `channel_id`, `user_id`, `last_read_seq BIGINT`, `unread_mention_count INT`, `updated_at` | `PK(workspace_id, channel_id, user_id)` (chỉ tạo/cập nhật cho Joined Channels) |

### 3.3 Soạn thảo Cộng tác (`M3`) — Safe Compaction (`F-05`)
| Bảng | Cột chính | Ràng buộc & Index |
|---|---|---|
| `documents` | `id (PK)`, `workspace_id`, `title`, `type ('STANDALONE'\|'WIKI_PAGE')`, `owner_id`, `acl_mode ('WORKSPACE'\|'RESTRICTED'\|'INHERIT_SPACE')`, `snapshot_version INT DEFAULT 0`, `deleted_at` | Index `(workspace_id, type)` |
| `doc_acls` | `workspace_id`, `document_id`, `subject_type ('USER'\|'ROLE')`, `subject_id`, `level ('VIEWER'\|'COMMENTER'\|'EDITOR'\|'ADMIN')` | `PK(workspace_id, document_id, subject_type, subject_id)` |
| `doc_yjs_updates` | `id BIGSERIAL`, `workspace_id`, `document_id`, `update_blob BYTEA`, `created_by`, `created_at` | `PK(id)`; Index `(workspace_id, document_id, id)`. **Quy tắc an toàn (`F-05`):** Không dùng cột `seq` tự cấp và **CẤM xoá theo khoảng `id <= K`**. Ghi batch và Compaction chạy dưới `pg_advisory_xact_lock(hashtext('doc:' \|\| document_id::text))` và Compactor chỉ `DELETE FROM doc_yjs_updates WHERE id = ANY($mergedIds)`. |
| `doc_snapshots` | `id (PK)`, `workspace_id`, `document_id`, `snapshot_version INT`, `merged_update_count INT`, `state_blob BYTEA`, `plain_text_extract TEXT`, `created_at` | `UNIQUE(workspace_id, document_id, snapshot_version)` |
| `doc_named_versions` | `id (PK)`, `workspace_id`, `document_id`, `name`, `snapshot_id REFERENCES doc_snapshots(id)`, `created_by`, `created_at` | Index `(workspace_id, document_id, created_at DESC)` |
| `doc_comments` | `id (PK)`, `workspace_id`, `document_id`, `thread_id UUID`, `parent_comment_id`, `author_id`, `body_md`, `resolved_at`, `resolved_by`, `created_at` | Index `(workspace_id, document_id, thread_id)` |

### 3.4 Wiki & Tri thức (`M4`)
| Bảng | Cột chính | Ràng buộc & Index |
|---|---|---|
| `wiki_spaces` | `id (PK)`, `workspace_id`, `key`, `name`, `visibility ('WORKSPACE'\|'RESTRICTED')`, `default_stale_days INT DEFAULT 90`, `created_by` | `UNIQUE(workspace_id, key)` |
| `wiki_space_acls` | `workspace_id`, `space_id`, `user_id`, `level ('VIEWER'\|'EDITOR'\|'ADMIN')` | `PK(workspace_id, space_id, user_id)` |
| `wiki_pages` | `id (PK)`, `workspace_id`, `space_id`, `document_id`, `parent_page_id`, `slug`, `title`, `status ('DRAFT'\|'PUBLISHED'\|'ARCHIVED')`, `owner_user_id UUID NOT NULL`, `verified_at`, `verified_by`, `verify_expires_at`, `is_stale BOOLEAN DEFAULT false`, `stale_notified_at`, `position INT` | `UNIQUE(workspace_id, space_id, slug)`; Index stale: `(workspace_id, status, verify_expires_at) WHERE status = 'PUBLISHED'`; Index tree: `(workspace_id, space_id, parent_page_id, position)` |
| `wiki_links` | `workspace_id`, `source_type ('WIKI_PAGE'\|'CHAT_MESSAGE')`, `source_id`, `target_page_id`, `created_at` | `PK(workspace_id, source_type, source_id, target_page_id)`; Index `(workspace_id, target_page_id)`. Mọi truy vấn Backlinks phải lọc ACL tài nguyên nguồn qua `AuthorizationFacade` (`F-08`). |

### 3.5 Tệp cơ bản, Thông báo In-App, Audit & Outbox
| Bảng | Cột chính | Ràng buộc & Index |
|---|---|---|
| `files` | `id (PK)`, `workspace_id`, `uploader_id`, `object_key`, `filename`, `mime_type`, `size_bytes`, `status ('PENDING'\|'READY'\|'DELETED')`, `entity_type`, `entity_id`, `created_at` | `UNIQUE(object_key)`; Index `(workspace_id, entity_type, entity_id)`. Chỉ chuyển `PENDING → READY` sau khi `POST /files/:id/complete` xác thực magic bytes & size từ MinIO (`F-07`). |
| `in_app_notifications` | `id (PK)`, `workspace_id`, `user_id`, `type ('WIKI_STALE'\|'MENTION'\|'WIKI_OWNER_TRANSFER')`, `payload JSONB`, `read_at`, `created_at` | Index `(workspace_id, user_id, read_at, created_at DESC)` |
| `audit_logs` | `id BIGSERIAL`, `workspace_id`, `actor_user_id`, `action`, `resource_type`, `resource_id`, `metadata JSONB`, `ip_address`, `created_at` | Chỉ `INSERT`; Index `(workspace_id, created_at DESC)` |
| `outbox_events` | `id (PK)`, `workspace_id`, `aggregate_type`, `aggregate_id`, `event_type`, `payload JSONB`, `trace_id`, `status ('PENDING'\|'SENT'\|'DLQ')`, `retry_count INT DEFAULT 0`, `next_retry_at`, `sent_at`, `created_at` | Index relay: `(status, next_retry_at, created_at) WHERE status = 'PENDING'`. **`payload` chỉ chứa ID (`channelId`, `messageId`, `seq`...) và loại sự kiện — KHÔNG chứa nội dung tin nhắn.** `worker_system_user` chỉ được `SELECT` dòng `PENDING` (`FOR UPDATE SKIP LOCKED`) và `UPDATE (status, retry_count, next_retry_at, sent_at)`. |
