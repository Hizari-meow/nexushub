import crypto from "node:crypto";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { createApiApp, WikiService } from "@nexushub/api";
import { markStaleWikiPages } from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
} from "../tests/integration/helpers/containers.ts";

function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  return Number(s[Math.floor((s.length - 1) / 2)]!.toFixed(2));
}

function rangeOf(nums: number[]): [number, number] {
  return [Number(Math.min(...nums).toFixed(2)), Number(Math.max(...nums).toFixed(2))];
}

async function main() {
  const [pgEnv, redisEnv] = await Promise.all([startPostgresTestEnv(), startRedisTestContainer()]);
  const pgHost = pgEnv.container.getHost();
  const pgPort = pgEnv.container.getPort();
  const pgDb = pgEnv.container.getDatabase();

  const apiAppPool = new Pool({
    connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 10,
  });
  const apiAuthPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const apiRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });

  const app = await createApiApp({
    authPool: apiAuthPool,
    appPool: apiAppPool,
    redis: apiRedis,
    allowedOrigins: ["http://127.0.0.1:3005"],
  });
  await app.init();
  const wikiService = app.get(WikiService);

  const wsId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const guestId = crypto.randomUUID();
  const spacePublicId = crypto.randomUUID();
  const spaceRestrictedId = crypto.randomUUID();
  const space10kId = crypto.randomUUID();

  try {
    await pgEnv.ownerPool.query(
      `INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'Bench Wiki WS')`,
      [wsId, `bench-wiki-${wsId.slice(0, 8)}`],
    );
    await pgEnv.ownerPool.query(
      `INSERT INTO users (id, email, password_hash, display_name)
       VALUES ($1, 'bench-owner@acme.local', 'hash', 'Bench Owner'),
              ($2, 'bench-guest@acme.local', 'hash', 'Bench Guest')`,
      [ownerId, guestId],
    );

    const client = await pgEnv.appPool.connect();
    let targetPageId = "";
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsId]);
      await client.query(
        `INSERT INTO workspace_memberships (id, workspace_id, user_id, role, status)
         VALUES ($1, $2, $3, 'OWNER', 'ACTIVE'), ($4, $2, $5, 'GUEST', 'ACTIVE')`,
        [crypto.randomUUID(), wsId, ownerId, crypto.randomUUID(), guestId],
      );
      await client.query(
        `INSERT INTO wiki_spaces (id, workspace_id, slug, name, acl_mode, verify_interval_days, created_by)
         VALUES ($1, $2, 'bench-1k', 'Bench 1K Space', 'WORKSPACE', 30, $3),
                ($4, $2, 'bench-secret', 'Bench Restricted Space', 'RESTRICTED', 30, $3),
                ($5, $2, 'bench-10k', 'Bench 10K Space', 'WORKSPACE', 30, $3)`,
        [spacePublicId, wsId, ownerId, spaceRestrictedId, space10kId],
      );
      await client.query(
        `INSERT INTO wiki_space_members (workspace_id, space_id, user_id, role, granted_by)
         VALUES ($1, $2, $3, 'ADMIN', $3)`,
        [wsId, spaceRestrictedId, ownerId],
      );

      // Seed 1.000 pages (cây 3 tầng) + backlinks tới targetPageId
      const seedTree = async (spaceId: string, total: number, staleRatio: number) => {
        const ids = Array.from({ length: total }, () => crypto.randomUUID());
        await client.query(
          `INSERT INTO documents (id, workspace_id, title, type, owner_id, acl_mode, default_role)
           SELECT x.id, $1, 'Page ' || x.ord, 'WIKI_PAGE', $2, 'INHERIT_SPACE', 'EDITOR'
           FROM UNNEST($3::uuid[]) WITH ORDINALITY AS x(id, ord)`,
          [wsId, ownerId, ids],
        );
        await client.query(
          `INSERT INTO wiki_pages (
             document_id, workspace_id, space_id, parent_document_id, sort_order,
             status, published_at, verified_at, verified_by, verify_due_at, is_stale
           )
           SELECT
             x.id,
             $1,
             $2,
             CASE WHEN x.ord <= 20 THEN NULL ELSE ($4::uuid[])[(x.ord - 1) / 5 + 1] END,
             x.ord::int,
             'PUBLISHED',
             now(),
             now(),
             $3,
             CASE WHEN x.ord <= $5 THEN now() - interval '2 days' ELSE now() + interval '25 days' END,
             FALSE
           FROM UNNEST($4::uuid[]) WITH ORDINALITY AS x(id, ord)`,
          [wsId, spaceId, ownerId, ids, Math.floor(total * staleRatio)],
        );
        return ids;
      };

      const ids1k = await seedTree(spacePublicId, 1000, 0);
      targetPageId = ids1k[0]!;
      await client.query(
        `INSERT INTO guest_resource_grants (workspace_id, user_id, resource_type, resource_id, granted_by)
         VALUES ($1, $2, 'DOC', $3, $4)`,
        [wsId, guestId, targetPageId, ownerId],
      );

      // 500 public backlinks + 500 restricted backlinks -> targetPageId
      const restrictedIds = await seedTree(spaceRestrictedId, 500, 0);
      await client.query(
        `INSERT INTO wiki_page_links (workspace_id, source_document_id, target_document_id)
         SELECT $1, src_id, $2 FROM UNNEST($3::uuid[]) AS src_id
         ON CONFLICT DO NOTHING`,
        [wsId, targetPageId, [...ids1k.slice(1, 501), ...restrictedIds]],
      );

      // Seed 10.000 pages (5.000 quá hạn cho Worker stale scan)
      await seedTree(space10kId, 10_000, 0.5);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    // 1) Đo tải cây 1.000 và 10.000 trang (5 vòng/mốc)
    const tree1kMs: number[] = [];
    const tree10kMs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const res1k = await wikiService.getSpaceTree({
        workspaceId: wsId,
        spaceId: spacePublicId,
        userId: ownerId,
        wsRole: "OWNER",
      });
      tree1kMs.push(performance.now() - t0);
      if (res1k.pages.length !== 1000) throw new Error(`Expected 1000 pages, got ${res1k.pages.length}`);

      const t1 = performance.now();
      const res10k = await wikiService.getSpaceTree({
        workspaceId: wsId,
        spaceId: space10kId,
        userId: ownerId,
        wsRole: "OWNER",
      });
      tree10kMs.push(performance.now() - t1);
      if (res10k.pages.length !== 10_000) throw new Error(`Expected 10000 pages, got ${res10k.pages.length}`);
    }

    // 2) Đo truy vấn backlinks 1.000 liên kết (Owner vs Guest ACL filter, 5 vòng)
    const backlinksOwnerMs: number[] = [];
    const backlinksGuestMs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const o = await wikiService.getBacklinks({
        workspaceId: wsId,
        pageId: targetPageId,
        userId: ownerId,
        wsRole: "OWNER",
      });
      backlinksOwnerMs.push(performance.now() - t0);
      if (o.visibleCount !== 1000) throw new Error(`Expected 1000 owner backlinks, got ${o.visibleCount}`);

      const t1 = performance.now();
      const g = await wikiService.getBacklinks({
        workspaceId: wsId,
        pageId: targetPageId,
        userId: guestId,
        wsRole: "GUEST",
      });
      backlinksGuestMs.push(performance.now() - t1);
      if (g.visibleCount !== 0) throw new Error(`Expected 0 guest backlinks, got ${g.visibleCount}`);
    }

    // 3) Đo Worker stale scan trên 10.000 trang (reset lại cờ giữa 3 vòng đo thật)
    const workerScanMs: number[] = [];
    for (let i = 0; i < 3; i++) {
      await pgEnv.ownerPool.query(
        `UPDATE wiki_pages SET is_stale = FALSE WHERE workspace_id = $1 AND space_id = $2`,
        [wsId, space10kId],
      );
      const t0 = performance.now();
      const scan = await markStaleWikiPages(pgEnv.workerPool, new Date());
      workerScanMs.push(performance.now() - t0);
      if (scan.markedCount !== 5000) {
        throw new Error(`Expected 5000 stale pages marked, got ${scan.markedCount}`);
      }
    }

    console.log(
      JSON.stringify(
        {
          machine: {
            platform: `${os.platform()} ${os.release()}`,
            arch: os.arch(),
            cpu: os.cpus()[0]?.model ?? "unknown",
            cpus: os.cpus().length,
            ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
            node: process.version,
          },
          treeLoad1kMs: { median: median(tree1kMs), range: rangeOf(tree1kMs) },
          treeLoad10kMs: { median: median(tree10kMs), range: rangeOf(tree10kMs) },
          backlinks1kOwnerMs: { median: median(backlinksOwnerMs), range: rangeOf(backlinksOwnerMs) },
          backlinks1kGuestFilteredMs: { median: median(backlinksGuestMs), range: rangeOf(backlinksGuestMs) },
          workerStaleScan10kPages5kDueMs: { median: median(workerScanMs), range: rangeOf(workerScanMs) },
        },
        null,
        2,
      ),
    );
  } finally {
    await app.close();
    await apiRedis.quit().catch(() => undefined);
    await Promise.allSettled([redisEnv.stop(), pgEnv.stop()]);
  }
}

void main();
