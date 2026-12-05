import crypto from "node:crypto";
import { InternalHttpClient } from "./internal-http.js";
import { isLocalDevOrTestEnv, type EnvMap } from "./prod-env.js";

export const MEILI_SEARCH_INDEX_UID = "nexushub_search";
export const MEILI_SEARCH_KEY_FIXED_UID = "00000000-0000-4000-8800-000000000001";
export const MEILI_INDEXER_KEY_FIXED_UID = "00000000-0000-4000-8800-000000000002";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MeiliIndexedDocument {
  id: string;
  entity_id: string;
  workspace_id: string;
  kind: "MESSAGE" | "WIKI_PAGE" | "DOC" | "CHANNEL" | "MEMBER";
  acl_tokens: string[];
  title: string;
  title_folded: string;
  content: string;
  content_folded: string;
  channel_id: string | null;
  channel_name: string | null;
  space_id: string | null;
  space_name: string | null;
  seq: number | null;
  updated_at: string;
  updated_at_ms: number;
}

export interface MeiliSearchHit extends MeiliIndexedDocument {
  _formatted?: Partial<Record<"title" | "content", string>>;
}

export interface MeiliSearchRequest {
  q: string;
  filter: string;
  offset?: number;
  limit?: number;
  attributesToRetrieve?: string[];
  attributesToHighlight?: string[];
  highlightPreTag?: string;
  highlightPostTag?: string;
  attributesToCrop?: string[];
  cropLength?: number;
}

export interface MeiliSearchRawResponse {
  hits: MeiliSearchHit[];
  offset: number;
  limit: number;
  processingTimeMs: number;
}

export interface MeiliKeyRecord {
  uid: string;
  key: string;
  name: string | null;
  actions: string[];
  indexes: string[];
}

export class MeiliHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "MeiliHttpError";
  }
}

export interface MeiliHttpClientOptions {
  timeoutMs?: number;
  useFetch?: boolean;
}

export class MeiliHttpClient {
  private readonly baseUrl: string;
  private readonly httpClient: InternalHttpClient;

  constructor(
    host: string,
    private readonly apiKey: string,
    timeoutOrOptions: number | MeiliHttpClientOptions = 8_000,
  ) {
    this.baseUrl = host.replace(/\/+$/, "");
    const opts =
      typeof timeoutOrOptions === "number" ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
    this.httpClient = new InternalHttpClient(this.baseUrl, {
      timeoutMs: opts.timeoutMs ?? 8_000,
      useFetch: opts.useFetch,
      maxSockets: 64,
    });
  }

  close(): void {
    this.httpClient.close();
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    bearerOverride?: string,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const token = bearerOverride ?? this.apiKey;
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    if (bodyStr !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await this.httpClient.request(method, path, { headers, body: bodyStr });

    if (res.status < 200 || res.status >= 300) {
      let errMsg = `Meilisearch HTTP ${res.status} on ${method} ${path}`;
      let errCode: string | undefined;
      try {
        const errJson = JSON.parse(res.bodyText) as { message?: string; code?: string };
        if (errJson.message) errMsg = errJson.message;
        errCode = errJson.code;
      } catch {
        // ignore non-json error body
      }
      throw new MeiliHttpError(errMsg, res.status, errCode);
    }

    if (res.status === 204 || !res.bodyText) {
      return undefined as T;
    }
    return JSON.parse(res.bodyText) as T;
  }

  async health(): Promise<boolean> {
    try {
      const res = await this.request<{ status: string }>("GET", "/health");
      return res.status === "available";
    } catch {
      return false;
    }
  }

  async waitForTask(taskUid: number, maxWaitMs = 30_000, pollMs = 20): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const task = await this.request<{
        uid: number;
        status: "enqueued" | "processing" | "succeeded" | "failed" | "canceled";
        error?: { message?: string; code?: string };
      }>("GET", `/tasks/${taskUid}`);
      if (task.status === "succeeded") return;
      if (task.status === "failed" || task.status === "canceled") {
        throw new MeiliHttpError(
          `Meilisearch task ${taskUid} ${task.status}: ${task.error?.message ?? "unknown"}`,
          500,
          task.error?.code,
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`Timed out waiting for Meilisearch task ${taskUid} after ${maxWaitMs}ms`);
  }

  async ensureIndexSettings(indexUid = MEILI_SEARCH_INDEX_UID): Promise<void> {
    try {
      await this.request("GET", `/indexes/${encodeURIComponent(indexUid)}`);
    } catch (err) {
      if (err instanceof MeiliHttpError && err.status === 404) {
        const createTask = await this.request<{ taskUid: number }>("POST", "/indexes", {
          uid: indexUid,
          primaryKey: "id",
        });
        await this.waitForTask(createTask.taskUid);
      } else {
        throw err;
      }
    }

    const expectedFilterable = ["acl_tokens", "kind", "workspace_id"];
    const expectedSearchable = ["title", "content", "title_folded", "content_folded"];
    const expectedSortable = ["updated_at_ms"];

    const currentSettings = await this.request<{
      filterableAttributes?: string[];
      searchableAttributes?: string[];
      sortableAttributes?: string[];
    }>("GET", `/indexes/${encodeURIComponent(indexUid)}/settings`);

    const curFilterable = [...(currentSettings.filterableAttributes ?? [])].sort();
    const curSortable = [...(currentSettings.sortableAttributes ?? [])].sort();
    const curSearchable = currentSettings.searchableAttributes ?? [];

    const sameSettings =
      JSON.stringify(curFilterable) === JSON.stringify(expectedFilterable) &&
      JSON.stringify(curSortable) === JSON.stringify(expectedSortable) &&
      JSON.stringify(curSearchable) === JSON.stringify(expectedSearchable);

    if (!sameSettings) {
      const task = await this.request<{ taskUid: number }>(
        "PATCH",
        `/indexes/${encodeURIComponent(indexUid)}/settings`,
        {
          filterableAttributes: expectedFilterable,
          searchableAttributes: expectedSearchable,
          sortableAttributes: expectedSortable,
        },
      );
      await this.waitForTask(task.taskUid);
    }
  }

  async addDocuments(
    docs: MeiliIndexedDocument[],
    indexUid = MEILI_SEARCH_INDEX_UID,
  ): Promise<number | null> {
    if (docs.length === 0) return null;
    const task = await this.request<{ taskUid: number }>(
      "POST",
      `/indexes/${encodeURIComponent(indexUid)}/documents?primaryKey=id`,
      docs,
    );
    return task.taskUid;
  }

  async getDocumentOrNull(
    docId: string,
    indexUid = MEILI_SEARCH_INDEX_UID,
  ): Promise<MeiliIndexedDocument | null> {
    try {
      return await this.request<MeiliIndexedDocument>(
        "GET",
        `/indexes/${encodeURIComponent(indexUid)}/documents/${encodeURIComponent(docId)}`,
      );
    } catch (err) {
      if (err instanceof MeiliHttpError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async deleteDocument(docId: string, indexUid = MEILI_SEARCH_INDEX_UID): Promise<number> {
    const task = await this.request<{ taskUid: number }>(
      "DELETE",
      `/indexes/${encodeURIComponent(indexUid)}/documents/${encodeURIComponent(docId)}`,
    );
    return task.taskUid;
  }

  async deleteDocumentsBatch(
    docIds: string[],
    indexUid = MEILI_SEARCH_INDEX_UID,
  ): Promise<number | null> {
    if (docIds.length === 0) return null;
    const task = await this.request<{ taskUid: number }>(
      "POST",
      `/indexes/${encodeURIComponent(indexUid)}/documents/delete-batch`,
      docIds,
    );
    return task.taskUid;
  }

  async deleteAllDocuments(indexUid = MEILI_SEARCH_INDEX_UID): Promise<number> {
    const task = await this.request<{ taskUid: number }>(
      "DELETE",
      `/indexes/${encodeURIComponent(indexUid)}/documents`,
    );
    return task.taskUid;
  }

  async listDocumentIdsAndMeta(
    indexUid = MEILI_SEARCH_INDEX_UID,
    batchSize = 1000,
  ): Promise<Array<{ id: string; workspace_id: string; kind: string }>> {
    const out: Array<{ id: string; workspace_id: string; kind: string }> = [];
    let offset = 0;
    while (true) {
      const page = await this.request<{
        results: Array<{ id: string; workspace_id: string; kind: string }>;
        total: number;
      }>(
        "GET",
        `/indexes/${encodeURIComponent(indexUid)}/documents?offset=${offset}&limit=${batchSize}&fields=id,workspace_id,kind`,
      );
      out.push(...page.results);
      offset += page.results.length;
      if (page.results.length < batchSize || offset >= page.total) {
        break;
      }
    }
    return out;
  }

  async getGlobalStats(): Promise<{
    databaseSize: number;
    indexes: Record<string, { numberOfDocuments: number }>;
  }> {
    return this.request("GET", "/stats");
  }

  async search(
    req: MeiliSearchRequest,
    options: { indexUid?: string; bearerTokenOverride?: string } = {},
  ): Promise<MeiliSearchRawResponse> {
    const indexUid = options.indexUid ?? MEILI_SEARCH_INDEX_UID;
    return this.request<MeiliSearchRawResponse>(
      "POST",
      `/indexes/${encodeURIComponent(indexUid)}/search`,
      req,
      options.bearerTokenOverride,
    );
  }

  async getOrCreateKey(spec: {
    uid: string;
    name: string;
    description: string;
    actions: string[];
    indexes: string[];
  }): Promise<MeiliKeyRecord> {
    try {
      return await this.request<MeiliKeyRecord>("GET", `/keys/${encodeURIComponent(spec.uid)}`);
    } catch (err) {
      if (err instanceof MeiliHttpError && err.status === 404) {
        return this.request<MeiliKeyRecord>("POST", "/keys", {
          uid: spec.uid,
          name: spec.name,
          description: spec.description,
          actions: spec.actions,
          indexes: spec.indexes,
          expiresAt: null,
        });
      }
      throw err;
    }
  }
}

/**
 * Khởi tạo idempotent 2 khóa quyền tối thiểu từ `MEILI_MASTER_KEY` (chỉ chạy ở bước bootstrap/init hoặc dev/test):
 * 1) `searchKey`: chỉ có đúng quyền `["search"]` trên `nexushub_search*` (cấp cho `apps/api`).
 * 2) `indexerKey`: chỉ có quyền ghi/đọc tài liệu & cấu hình chỉ mục `nexushub_search*` (cấp cho `apps/worker` & CLI `reindex`), KHÔNG có quyền `/keys`.
 */
export async function bootstrapMeiliScopedKeys(options: {
  host: string;
  masterKey: string;
  indexUid?: string;
}): Promise<{
  indexUid: string;
  searchKeyUid: string;
  searchKey: string;
  indexerKeyUid: string;
  indexerKey: string;
}> {
  const indexUid = options.indexUid ?? MEILI_SEARCH_INDEX_UID;
  const adminClient = new MeiliHttpClient(options.host, options.masterKey);
  try {
    await adminClient.ensureIndexSettings(indexUid);

    const searchKeyRec = await adminClient.getOrCreateKey({
      uid: MEILI_SEARCH_KEY_FIXED_UID,
      name: "NexusHub API Search-Only Key",
      description: "Read-only search key for apps/api (no document write, no key admin)",
      actions: ["search"],
      indexes: [`${indexUid}*`],
    });

    const indexerKeyRec = await adminClient.getOrCreateKey({
      uid: MEILI_INDEXER_KEY_FIXED_UID,
      name: "NexusHub Worker Indexer Write Key",
      description: "Scoped index/document write key for apps/worker and reindex CLI (no key admin)",
      actions: [
        "documents.add",
        "documents.get",
        "documents.delete",
        "indexes.create",
        "indexes.get",
        "indexes.update",
        "indexes.delete",
        "settings.get",
        "settings.update",
        "tasks.get",
        "stats.get",
      ],
      indexes: [`${indexUid}*`],
    });

    return {
      indexUid,
      searchKeyUid: searchKeyRec.uid,
      searchKey: searchKeyRec.key,
      indexerKeyUid: indexerKeyRec.uid,
      indexerKey: indexerKeyRec.key,
    };
  } finally {
    adminClient.close();
  }
}

/**
 * Tạo Meilisearch Tenant Token (JWT HS256 ký cục bộ `< 0.05 ms` bằng `searchKey`) khoá cứng `workspace_id`
 * ngay ở tầng động cơ Meilisearch như lớp phòng thủ chiều sâu bổ sung cho `API -> Meilisearch` (ADR-0010 §2.3).
 */
export function createMeiliWorkspaceTenantToken(input: {
  searchKey: string;
  searchKeyUid: string;
  workspaceId: string;
  indexUid?: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  if (!UUID_REGEX.test(input.workspaceId)) {
    throw new Error("Invalid workspaceId UUID for Meilisearch tenant token");
  }
  if (!UUID_REGEX.test(input.searchKeyUid)) {
    throw new Error("Invalid searchKeyUid UUID for Meilisearch tenant token");
  }
  if (!input.searchKey) {
    throw new Error("Missing searchKey for Meilisearch tenant token");
  }

  const indexUid = input.indexUid ?? MEILI_SEARCH_INDEX_UID;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const exp = nowSec + Math.max(10, input.ttlSeconds ?? 60);

  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "HS256" }), "utf8").toString(
    "base64url",
  );
  const payloadB64 = Buffer.from(
    JSON.stringify({
      searchRules: {
        [indexUid]: {
          filter: `workspace_id = "${input.workspaceId}"`,
        },
      },
      apiKeyUid: input.searchKeyUid,
      exp,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto
    .createHmac("sha256", Buffer.from(input.searchKey, "utf8"))
    .update(signingInput)
    .digest("base64url");

  return `${signingInput}.${sigB64}`;
}

export function resolveMeiliUrlFromEnv(env: EnvMap = process.env): string {
  if (env.MEILI_URL && env.MEILI_URL.trim().length > 0) {
    return env.MEILI_URL.trim();
  }
  const host = env.MEILI_HOST ?? "127.0.0.1";
  const port = Number(env.MEILI_PORT ?? 7702);
  return `http://${host}:${port}`;
}

/**
 * Trả về cấu hình khóa tìm kiếm cho `apps/api`:
 * - Ngoài dev/test: BẮT BUỘC dùng `MEILI_SEARCH_KEY` (khóa chỉ-tìm), từ chối nếu truyền `MEILI_MASTER_KEY` hoặc `MEILI_INDEXER_KEY`.
 * - Trong dev/test: nếu chưa đặt sẵn `MEILI_SEARCH_KEY`, tự động gọi một lần `bootstrapMeiliScopedKeys` bằng dev master key
 *   để ngay cả môi trường dev/test cũng chạy đúng khóa chỉ-tìm (`actions: ["search"]`) và `searchKeyUid`!
 */
export async function resolveApiMeiliSearchAuth(
  env: EnvMap = process.env,
): Promise<{ host: string; searchKey: string; searchKeyUid: string | null }> {
  const host = resolveMeiliUrlFromEnv(env);
  if (env.MEILI_SEARCH_KEY && env.MEILI_SEARCH_KEY.trim().length > 0) {
    return {
      host,
      searchKey: env.MEILI_SEARCH_KEY.trim(),
      searchKeyUid: env.MEILI_SEARCH_KEY_UID?.trim() || null,
    };
  }
  if (!isLocalDevOrTestEnv(env)) {
    throw new Error("Missing required MEILI_SEARCH_KEY outside development/test");
  }
  const devMaster = env.MEILI_MASTER_KEY ?? "nexushub_meili_dev_key_12345";
  const scoped = await bootstrapMeiliScopedKeys({ host, masterKey: devMaster });
  return {
    host,
    searchKey: scoped.searchKey,
    searchKeyUid: scoped.searchKeyUid,
  };
}

/**
 * Trả về cấu hình khóa ghi chỉ mục cho `apps/worker` & CLI:
 * - Ngoài dev/test: BẮT BUỘC dùng `MEILI_INDEXER_KEY`, từ chối nếu truyền `MEILI_MASTER_KEY`.
 * - Trong dev/test: nếu chưa đặt sẵn `MEILI_INDEXER_KEY`, tự động gọi `bootstrapMeiliScopedKeys` để lấy đúng khóa ghi giới hạn quyền.
 */
export async function resolveWorkerMeiliIndexerAuth(
  env: EnvMap = process.env,
): Promise<{ host: string; indexerKey: string }> {
  const host = resolveMeiliUrlFromEnv(env);
  if (env.MEILI_INDEXER_KEY && env.MEILI_INDEXER_KEY.trim().length > 0) {
    return {
      host,
      indexerKey: env.MEILI_INDEXER_KEY.trim(),
    };
  }
  if (!isLocalDevOrTestEnv(env)) {
    throw new Error("Missing required MEILI_INDEXER_KEY outside development/test");
  }
  const devMaster = env.MEILI_MASTER_KEY ?? "nexushub_meili_dev_key_12345";
  const scoped = await bootstrapMeiliScopedKeys({ host, masterKey: devMaster });
  return {
    host,
    indexerKey: scoped.indexerKey,
  };
}
