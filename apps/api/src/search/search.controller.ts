import { Controller, Get, Inject, Param, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { DEFAULT_SEARCH_LIMIT, type SearchResponseDto } from "@nexushub/shared";
import { AuthGuard, type AuthenticatedRequest } from "../auth/auth.guards.js";
import {
  SearchService,
  type SearchBatchMode,
  type SearchMeiliMode,
  type SearchPhaseTiming,
  type SearchSqlExecutionMode,
} from "./search.service.js";

@Controller("api/v1/workspaces/:wsId/search")
@UseGuards(AuthGuard)
export class SearchController {
  constructor(@Inject(SearchService) private readonly searchService: SearchService) {}

  @Get()
  async searchWorkspace(
    @Param("wsId") wsId: string,
    @Query("q") q: string | undefined,
    @Query("type") type: string | undefined,
    @Query("includeArchived") includeArchived: string | undefined,
    @Query("limit") limitRaw: string | undefined,
    @Query("cursor") cursor: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SearchResponseDto> {
    const parsedLimit =
      limitRaw !== undefined && limitRaw !== "" ? Number(limitRaw) : DEFAULT_SEARCH_LIMIT;
    let benchSqlMode: SearchSqlExecutionMode | undefined;
    let benchBatchMode: SearchBatchMode | undefined;
    let benchMeiliMode: SearchMeiliMode | undefined;
    let emitTimingHeader = false;
    const nodeEnvMode = (process.env.NODE_ENV ?? "").trim().toLowerCase();
    if (
      (nodeEnvMode === "development" || nodeEnvMode === "test") &&
      process.env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER === "true"
    ) {
      const hdr = req.headers["x-bench-sql-mode"];
      if (hdr === "legacy_multi_query" || hdr === "optimized") {
        benchSqlMode = hdr;
      }
      const batchHdr = req.headers["x-bench-batch-mode"];
      if (batchHdr === "legacy_3x" || batchHdr === "adaptive") {
        benchBatchMode = batchHdr;
      }
      const meiliHdr = req.headers["x-bench-meili-mode"];
      if (meiliHdr === "legacy_fetch_crop" || meiliHdr === "optimized_nodelay_slim") {
        benchMeiliMode = meiliHdr;
      }
      if (req.headers["x-bench-timing"] === "true") {
        emitTimingHeader = true;
      }
    }
    try {
      return await this.searchService.search({
        workspaceId: wsId,
        userId: req.auth!.sub,
        query: q ?? "",
        type: type ?? "ALL",
        includeArchived: includeArchived === "true" || includeArchived === "1",
        limit: parsedLimit,
        cursor,
        sqlMode: benchSqlMode,
        batchMode: benchBatchMode,
        meiliMode: benchMeiliMode,
        onTiming: emitTimingHeader
          ? (timing: SearchPhaseTiming) => {
              res.setHeader("x-search-phase-ms", JSON.stringify(timing));
            }
          : undefined,
      });
    } catch (err) {
      const maybeRateLimit = err as {
        status?: number;
        response?: { retryAfterSeconds?: number };
      };
      if (maybeRateLimit?.status === 429 && maybeRateLimit.response?.retryAfterSeconds) {
        res.setHeader("Retry-After", String(maybeRateLimit.response.retryAfterSeconds));
      }
      throw err;
    }
  }

  /**
   * Gợi ý nhanh (Typeahead / Autocomplete) dùng CHUNG 100% pipeline lọc quyền + hậu kiểm PostgreSQL fail-closed
   * của `SearchService.search` — không bao giờ trả gợi ý, snippet hay số đếm thô chưa qua hậu kiểm.
   */
  @Get("suggest")
  async suggestWorkspace(
    @Param("wsId") wsId: string,
    @Query("q") q: string | undefined,
    @Query("type") type: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SearchResponseDto> {
    try {
      return await this.searchService.search({
        workspaceId: wsId,
        userId: req.auth!.sub,
        query: q ?? "",
        type: type ?? "ALL",
        includeArchived: false,
        limit: 8,
      });
    } catch (err) {
      const maybeRateLimit = err as {
        status?: number;
        response?: { retryAfterSeconds?: number };
      };
      if (maybeRateLimit?.status === 429 && maybeRateLimit.response?.retryAfterSeconds) {
        res.setHeader("Retry-After", String(maybeRateLimit.response.retryAfterSeconds));
      }
      throw err;
    }
  }
}
