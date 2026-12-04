"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import {
  MAX_SEARCH_QUERY_CHARS,
  type SearchEntityType,
  type SearchHighlightSegment,
  type SearchResponseDto,
  type SearchResultItem,
  type SearchResultKind,
} from "@nexushub/shared";
import { apiRequest } from "../lib/api-client";

export interface GlobalSearchModalProps {
  workspaceId: string;
  onSelectChannel?: (channelId: string) => void;
}

const SEARCH_TABS: Array<{ type: SearchEntityType; label: string }> = [
  { type: "ALL", label: "Tất cả" },
  { type: "MESSAGE", label: "Tin nhắn" },
  { type: "WIKI_PAGE", label: "Trang Wiki" },
  { type: "DOC", label: "Tài liệu" },
  { type: "CHANNEL", label: "Kênh" },
  { type: "MEMBER", label: "Thành viên" },
];

const KIND_BADGE_LABELS: Record<SearchResultKind, string> = {
  MESSAGE: "Tin nhắn",
  WIKI_PAGE: "Wiki",
  DOC: "Tài liệu",
  CHANNEL: "Kênh",
  MEMBER: "Thành viên",
};

function renderSafeSegments(segments: SearchHighlightSegment[], fallback: string) {
  if (!segments || segments.length === 0) {
    return <span>{fallback}</span>;
  }
  return segments.map((seg, idx) =>
    seg.match ? (
      <mark key={idx} className="rounded bg-amber-200 px-0.5 font-semibold text-slate-900">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

export function GlobalSearchModal({ workspaceId, onSelectChannel }: GlobalSearchModalProps) {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedType, setSelectedType] = useState<SearchEntityType>("ALL");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [items, setItems] = useState<SearchResultItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const inputRef = useRef<globalThis.HTMLInputElement | null>(null);
  const reqSeqRef = useRef(0);
  const abortControllerRef = useRef<globalThis.AbortController | null>(null);
  const loadMoreControllerRef = useRef<globalThis.AbortController | null>(null);

  const openModal = useCallback(() => {
    setIsOpen(true);
    setErrorMessage(null);
  }, []);

  const closeModal = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoading(false);
    setLoadingMore(false);
    setIsOpen(false);
  }, []);

  useEffect(() => {
    function handleGlobalKeyDown(e: globalThis.KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setIsOpen((prev) => {
          if (prev) {
            abortControllerRef.current?.abort();
            abortControllerRef.current = null;
            loadMoreControllerRef.current?.abort();
            loadMoreControllerRef.current = null;
            setLoading(false);
            setLoadingMore(false);
          }
          return !prev;
        });
        setErrorMessage(null);
        return;
      }
      if (e.key === "Escape" && isOpen) {
        e.preventDefault();
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = null;
        setLoading(false);
        setLoadingMore(false);
        setIsOpen(false);
      }
    }
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => {
        inputRef.current?.focus();
      }, 15);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      setLoadingMore(false);
      return undefined;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      reqSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      setItems([]);
      setNextCursor(null);
      setHasMore(false);
      setActiveIndex(0);
      setLoading(false);
      setLoadingMore(false);
      setErrorMessage(null);
      return undefined;
    }

    const seq = ++reqSeqRef.current;
    // Huỷ ngay request HTTP tìm kiếm & phân trang cũ đang bay nếu người dùng tiếp tục gõ / đổi bộ lọc
    abortControllerRef.current?.abort();
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoadingMore(false);
    const controller = new globalThis.AbortController();
    abortControllerRef.current = controller;

    setLoading(true);
    setErrorMessage(null);

    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      void (async () => {
        try {
          const params = new globalThis.URLSearchParams({
            q: trimmed,
            type: selectedType,
            limit: "20",
          });
          if (includeArchived) {
            params.set("includeArchived", "true");
          }
          const res = await apiRequest<SearchResponseDto>(
            `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/search?${params.toString()}`,
            { signal: controller.signal },
          );
          if (controller.signal.aborted || reqSeqRef.current !== seq) return;
          setItems(res.items);
          setNextCursor(res.nextCursor);
          setHasMore(res.hasMore);
          setActiveIndex(0);
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err instanceof Error && err.name === "AbortError") ||
            reqSeqRef.current !== seq
          ) {
            return;
          }
          setItems([]);
          setNextCursor(null);
          setHasMore(false);
          setErrorMessage(err instanceof Error ? err.message : "Không thể thực hiện tìm kiếm");
        } finally {
          if (!controller.signal.aborted && reqSeqRef.current === seq) {
            setLoading(false);
          }
        }
      })();
    }, 200);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [includeArchived, isOpen, query, selectedType, workspaceId]);

  const handleLoadMore = useCallback(async () => {
    const trimmed = query.trim();
    if (!trimmed || !hasMore || !nextCursor || loadingMore) return;
    const seq = reqSeqRef.current;
    loadMoreControllerRef.current?.abort();
    const controller = new globalThis.AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);
    setErrorMessage(null);
    try {
      const params = new globalThis.URLSearchParams({
        q: trimmed,
        type: selectedType,
        limit: "20",
        cursor: nextCursor,
      });
      if (includeArchived) {
        params.set("includeArchived", "true");
      }
      const res = await apiRequest<SearchResponseDto>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/search?${params.toString()}`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || reqSeqRef.current !== seq) return;
      setItems((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const merged = [...prev];
        for (const item of res.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
      setNextCursor(res.nextCursor);
      setHasMore(res.hasMore);
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError") ||
        reqSeqRef.current !== seq
      ) {
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : "Không thể tải thêm kết quả");
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [hasMore, includeArchived, loadingMore, nextCursor, query, selectedType, workspaceId]);

  const openResult = useCallback(
    (item: SearchResultItem) => {
      setIsOpen(false);
      if (item.kind === "WIKI_PAGE") {
        router.push(`/workspaces/${workspaceId}/wiki/${item.entityId}`);
        return;
      }
      if (item.kind === "DOC") {
        router.push(`/workspaces/${workspaceId}/docs/${item.entityId}`);
        return;
      }
      if (item.kind === "CHANNEL" || item.kind === "MESSAGE") {
        const targetChannelId = item.kind === "CHANNEL" ? item.entityId : item.channelId;
        if (targetChannelId && onSelectChannel) {
          onSelectChannel(targetChannelId);
          return;
        }
        if (targetChannelId) {
          router.push(
            `/workspaces/${workspaceId}?channelId=${encodeURIComponent(targetChannelId)}`,
          );
          return;
        }
        router.push(`/workspaces/${workspaceId}`);
        return;
      }
      if (!onSelectChannel) {
        router.push(`/workspaces/${workspaceId}`);
      }
    },
    [onSelectChannel, router, workspaceId],
  );

  function handleModalKeyDown(e: KeyboardEvent<globalThis.HTMLDivElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (items.length === 0 ? 0 : (prev + 1) % items.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (items.length === 0 ? 0 : (prev - 1 + items.length) % items.length));
      return;
    }
    if (e.key === "Enter" && items.length > 0) {
      const selected = items[activeIndex];
      if (selected) {
        e.preventDefault();
        openResult(selected);
      }
    }
  }

  return (
    <>
      <button
        type="button"
        data-testid="global-search-trigger"
        onClick={openModal}
        className="flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-600 shadow-xs hover:bg-slate-50"
      >
        <span>Tìm kiếm...</span>
        <kbd className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-500">
          ⌘K
        </kbd>
      </button>

      {isOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/50 px-4 pt-16"
          onClick={closeModal}
          role="presentation"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Tìm kiếm toàn cục trong Workspace"
            data-testid="global-search-modal"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalKeyDown}
            className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl"
          >
            <div className="border-b border-slate-200 p-3">
              <div className="flex items-center gap-2">
                <input
                  ref={inputRef}
                  type="search"
                  data-testid="global-search-input"
                  value={query}
                  maxLength={MAX_SEARCH_QUERY_CHARS}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Tìm tin nhắn, trang Wiki, tài liệu, kênh, thành viên (có dấu hoặc không dấu)..."
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-hidden"
                />
                <button
                  type="button"
                  data-testid="global-search-close"
                  onClick={closeModal}
                  className="rounded border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
                >
                  Esc
                </button>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {SEARCH_TABS.map((tab) => (
                    <button
                      key={tab.type}
                      type="button"
                      data-testid={`global-search-tab-${tab.type}`}
                      onClick={() => setSelectedType(tab.type)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        selectedType === tab.type
                          ? "bg-blue-600 text-white"
                          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                <label className="flex items-center gap-1.5 text-xs text-slate-600">
                  <input
                    type="checkbox"
                    data-testid="global-search-include-archived"
                    checked={includeArchived}
                    onChange={(e) => setIncludeArchived(e.target.checked)}
                  />
                  <span>Bao gồm lưu trữ</span>
                </label>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-3">
              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="global-search-error"
                  className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  {errorMessage}
                </p>
              ) : null}

              {!query.trim() ? (
                <p className="py-8 text-center text-xs text-slate-500">
                  Nhập từ khoá để tìm kiếm. Dùng phím ↑ / ↓ để chọn và Enter để mở.
                </p>
              ) : loading ? (
                <p
                  data-testid="global-search-loading"
                  className="py-8 text-center text-xs text-slate-500"
                >
                  Đang tìm kiếm...
                </p>
              ) : items.length === 0 && !errorMessage ? (
                <p
                  data-testid="global-search-empty"
                  className="py-8 text-center text-xs text-slate-500"
                >
                  Không tìm thấy kết quả phù hợp trong phạm vi quyền của bạn.
                </p>
              ) : (
                <ul data-testid="global-search-results" className="space-y-1.5">
                  {items.map((item, idx) => {
                    const isActive = idx === activeIndex;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          data-testid={`global-search-result-${item.kind}-${item.entityId}`}
                          data-search-result-item="true"
                          data-active={isActive ? "true" : "false"}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => openResult(item)}
                          className={`flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors ${
                            isActive
                              ? "border-blue-400 bg-blue-50"
                              : "border-slate-200 bg-white hover:bg-slate-50"
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                                {KIND_BADGE_LABELS[item.kind]}
                              </span>
                              <span className="truncate text-sm font-medium text-slate-900">
                                {renderSafeSegments(item.titleSegments, item.title)}
                              </span>
                              {item.isArchived ? (
                                <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                  ARCHIVED
                                </span>
                              ) : null}
                            </div>
                            <span className="shrink-0 text-[11px] text-slate-400">
                              {item.channelName
                                ? `#${item.channelName}`
                                : item.spaceName
                                  ? item.spaceName
                                  : ""}
                            </span>
                          </div>
                          {item.snippetSegments.length > 0 ? (
                            <p className="line-clamp-2 text-xs text-slate-600">
                              {renderSafeSegments(item.snippetSegments, "")}
                            </p>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              {hasMore && nextCursor ? (
                <div className="mt-3 flex justify-center">
                  <button
                    type="button"
                    data-testid="global-search-load-more"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {loadingMore ? "Đang tải thêm..." : "Tải thêm kết quả"}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
