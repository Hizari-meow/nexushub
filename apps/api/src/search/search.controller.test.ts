import { afterEach, describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import type { AuthenticatedRequest } from "../auth/auth.guards.js";
import { SearchController } from "./search.controller.js";
import type { SearchService } from "./search.service.js";

describe("SearchController benchmark header gate", () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origAllowBench = process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER;

  afterEach(() => {
    if (origNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = origNodeEnv;
    }
    if (origAllowBench === undefined) {
      delete process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER;
    } else {
      process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER = origAllowBench;
    }
  });

  function makeControllerAndMocks() {
    const searchMock = vi.fn().mockResolvedValue({
      items: [],
      nextCursor: null,
      hasMore: false,
      queryFolded: "test",
    });
    const controller = new SearchController({ search: searchMock } as unknown as SearchService);
    const req = {
      auth: { sub: "00000000-0000-4000-8000-000000000001" },
      headers: {
        "x-bench-sql-mode": "legacy_multi_query",
        "x-bench-batch-mode": "legacy_3x",
        "x-bench-meili-mode": "legacy_fetch_crop",
        "x-bench-timing": "true",
      },
    } as unknown as AuthenticatedRequest;
    const setHeader = vi.fn();
    const res = { setHeader } as unknown as Response;
    return { controller, searchMock, req, res, setHeader };
  }

  it("ignores x-bench-* headers completely when NODE_ENV=production even if SEARCH_BENCH_ALLOW_SQL_MODE_HEADER=true", async () => {
    process.env.NODE_ENV = "production";
    process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER = "true";
    const { controller, searchMock, req, res } = makeControllerAndMocks();

    await controller.searchWorkspace(
      "00000000-0000-4000-8000-000000000002",
      "test",
      "ALL",
      undefined,
      undefined,
      undefined,
      req,
      res,
    );

    expect(searchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sqlMode: undefined,
        batchMode: undefined,
        meiliMode: undefined,
        onTiming: undefined,
      }),
    );
  });

  it("fails closed and ignores x-bench-* headers when NODE_ENV is unset", async () => {
    delete process.env.NODE_ENV;
    process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER = "true";
    const { controller, searchMock, req, res } = makeControllerAndMocks();

    await controller.searchWorkspace(
      "00000000-0000-4000-8000-000000000002",
      "test",
      "ALL",
      undefined,
      undefined,
      undefined,
      req,
      res,
    );

    expect(searchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sqlMode: undefined,
        batchMode: undefined,
        meiliMode: undefined,
        onTiming: undefined,
      }),
    );
  });

  it("allows x-bench-* headers only when NODE_ENV is development or test and flag is true", async () => {
    process.env.NODE_ENV = "test";
    process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER = "true";
    const { controller, searchMock, req, res } = makeControllerAndMocks();

    await controller.searchWorkspace(
      "00000000-0000-4000-8000-000000000002",
      "test",
      "ALL",
      undefined,
      undefined,
      undefined,
      req,
      res,
    );

    expect(searchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sqlMode: "legacy_multi_query",
        batchMode: "legacy_3x",
        meiliMode: "legacy_fetch_crop",
        onTiming: expect.any(Function),
      }),
    );
  });
});
