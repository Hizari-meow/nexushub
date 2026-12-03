import { assertProductionSecurityConfig } from "@nexushub/shared";
import { bootstrapMeiliScopedKeys, resolveMeiliUrlFromEnv } from "@nexushub/shared/meili-client";

/**
 * Bước khởi tạo một lần cho Meilisearch (chỉ bước này dùng `MEILI_MASTER_KEY`):
 * - Tạo/cập nhật chỉ mục `nexushub_search` với đúng `filterableAttributes` & `searchableAttributes`.
 * - Tạo idempotent 2 khóa quyền tối thiểu:
 *   + `MEILI_SEARCH_KEY` (+ `MEILI_SEARCH_KEY_UID`): chỉ có quyền `["search"]` cho `apps/api`.
 *   + `MEILI_INDEXER_KEY`: chỉ có quyền ghi/đọc tài liệu chỉ mục cho `apps/worker` & CLI `reindex`.
 */
assertProductionSecurityConfig("meili-bootstrap");

const host = resolveMeiliUrlFromEnv();
const masterKey = process.env.MEILI_MASTER_KEY ?? "nexushub_meili_dev_key_12345";

const result = await bootstrapMeiliScopedKeys({ host, masterKey });
console.log(
  JSON.stringify(
    {
      status: "ok",
      indexUid: result.indexUid,
      MEILI_SEARCH_KEY_UID: result.searchKeyUid,
      MEILI_SEARCH_KEY: result.searchKey,
      MEILI_INDEXER_KEY_UID: result.indexerKeyUid,
      MEILI_INDEXER_KEY: result.indexerKey,
    },
    null,
    2,
  ),
);
