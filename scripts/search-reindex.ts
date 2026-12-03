import { assertNonBypassRlsConnection } from "@nexushub/db";
import { MeiliHttpClient, resolveWorkerMeiliIndexerAuth } from "@nexushub/shared/meili-client";
import {
  createSearchIndexerPoolFromEnv,
  reindexSearchFromPostgres,
} from "@nexushub/worker";

const args = process.argv.slice(2);
const wsFlagIdx = args.indexOf("--workspace");
const workspaceId = wsFlagIdx >= 0 ? args[wsFlagIdx + 1] : undefined;

const pool = createSearchIndexerPoolFromEnv();
try {
  await assertNonBypassRlsConnection(
    pool,
    process.env.PG_SEARCH_INDEXER_USER ?? "search_indexer_user",
  );
  const meiliAuth = await resolveWorkerMeiliIndexerAuth();
  const meiliClient = new MeiliHttpClient(meiliAuth.host, meiliAuth.indexerKey, 30_000);

  const result = await reindexSearchFromPostgres({
    searchIndexerPool: pool,
    meiliClient,
    workspaceId,
  });

  console.log(
    JSON.stringify(
      {
        command: "search:reindex",
        status: "ok",
        ...result,
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
