import type { Pool } from "pg";
import type { Logger } from "@nexushub/observability";

export const DEFAULT_WIKI_STALE_SCAN_INTERVAL_MS = 60_000;

export interface MarkStaleResult {
  markedCount: number;
  pages: Array<{ workspaceId: string; documentId: string }>;
}

/**
 * Quét & đánh dấu quá hạn xác minh (`is_stale = true`) cho các trang wiki đang `PUBLISHED`
 * có `verify_due_at <= now` dưới quyền tối thiểu của `worker_system_user`.
 * Hỗ trợ truyền đồng hồ giả lập `now` cho integration test.
 */
export async function markStaleWikiPages(
  workerPool: Pool,
  now: Date = new Date(),
): Promise<MarkStaleResult> {
  const res = await workerPool.query<{ workspace_id: string; document_id: string }>(
    `UPDATE wiki_pages
     SET is_stale = TRUE,
         updated_at = $1
     WHERE status = 'PUBLISHED'
       AND is_stale = FALSE
       AND verify_due_at IS NOT NULL
       AND verify_due_at <= $1
     RETURNING workspace_id, document_id`,
    [now.toISOString()],
  );
  return {
    markedCount: res.rows.length,
    pages: res.rows.map((r) => ({
      workspaceId: r.workspace_id,
      documentId: r.document_id,
    })),
  };
}

export function startWikiStaleLoop(deps: {
  workerPool: Pool;
  logger: Logger;
  intervalMs?: number;
}): { triggerNow: () => Promise<MarkStaleResult>; stop: () => void } {
  const intervalMs =
    deps.intervalMs ??
    Number(process.env.WIKI_STALE_SCAN_INTERVAL_MS ?? DEFAULT_WIKI_STALE_SCAN_INTERVAL_MS);
  let stopped = false;
  let busy = false;

  const runOnce = async (): Promise<MarkStaleResult> => {
    if (stopped || busy) return { markedCount: 0, pages: [] };
    busy = true;
    try {
      const res = await markStaleWikiPages(deps.workerPool);
      if (res.markedCount > 0) {
        deps.logger.info({ markedCount: res.markedCount }, "Marked overdue wiki pages as stale");
      }
      return res;
    } catch (err) {
      deps.logger.error({ err }, "Wiki stale scan pass failed");
      return { markedCount: 0, pages: [] };
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);

  return {
    triggerNow: runOnce,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
