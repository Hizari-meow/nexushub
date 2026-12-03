import { Controller, Get, Inject, Param, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { DEFAULT_SEARCH_LIMIT, type SearchResponseDto } from "@nexushub/shared";
import { AuthGuard, type AuthenticatedRequest } from "../auth/auth.guards.js";
import { SearchService } from "./search.service.js";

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
    try {
      return await this.searchService.search({
        workspaceId: wsId,
        userId: req.auth!.sub,
        query: q ?? "",
        type: type ?? "ALL",
        includeArchived: includeArchived === "true" || includeArchived === "1",
        limit: parsedLimit,
        cursor,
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
