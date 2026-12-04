"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type {
  WikiPageStatus,
  WikiSpaceAclMode,
  WikiSpaceRole,
  WorkspaceRole,
} from "@nexushub/shared";
import { GlobalSearchModal } from "../../../../components/global-search-modal";
import { apiRequest, ensureAccessToken } from "../../../../lib/api-client";

interface WikiSpace {
  id: string;
  slug: string;
  name: string;
  description: string;
  aclMode: WikiSpaceAclMode;
  verifyIntervalDays: number;
  mySpaceRole: WikiSpaceRole | null;
  canAdmin: boolean;
  canEdit: boolean;
  pageCount: number;
}

interface WikiPageItem {
  id: string;
  spaceId: string;
  title: string;
  parentDocumentId: string | null;
  sortOrder: number;
  childCount: number;
  status: WikiPageStatus;
  ownerId: string;
  ownerName: string;
  isStale: boolean;
  verifyDueAt: string | null;
}

interface WikiTreeResponse {
  pages: WikiPageItem[];
  totalCount: number;
  hasMore: boolean;
  nextOffset: number | null;
}

interface VerificationItem {
  id: string;
  spaceId: string;
  spaceName: string;
  title: string;
  ownerName: string;
  verifyDueAt: string | null;
  isStale: boolean;
}

interface MemberItem {
  userId: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
}

interface TreeRenderProps {
  parentKey: string;
  nodesByParent: Record<string, WikiPageItem[]>;
  hasMoreByParent: Record<string, boolean>;
  expandedIds: Record<string, boolean>;
  loadingParents: Record<string, boolean>;
  workspaceId: string;
  depth?: number;
  onToggleExpand: (pageId: string) => void;
  onLoadMore: (parentKey: string) => void;
}

function renderTreeNodes({
  parentKey,
  nodesByParent,
  hasMoreByParent,
  expandedIds,
  loadingParents,
  workspaceId,
  depth = 0,
  onToggleExpand,
  onLoadMore,
}: TreeRenderProps): ReactNode {
  const children = nodesByParent[parentKey] ?? [];
  const hasMore = Boolean(hasMoreByParent[parentKey]);
  const isLoading = Boolean(loadingParents[parentKey]);

  if (children.length === 0 && !isLoading) return null;

  return (
    <ul
      className={depth === 0 ? "space-y-1.5" : "mt-1.5 space-y-1.5 border-l border-slate-200 pl-4"}
    >
      {children.map((page) => {
        const isExpanded = Boolean(expandedIds[page.id]);
        const isChildLoading = Boolean(loadingParents[page.id]);
        return (
          <li key={page.id} data-testid={`wiki-tree-item-${page.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 bg-white px-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {page.childCount > 0 ? (
                  <button
                    type="button"
                    data-testid={`wiki-toggle-children-${page.id}`}
                    onClick={() => onToggleExpand(page.id)}
                    className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    {isChildLoading ? "..." : `${isExpanded ? "▼" : "▶"} ${page.childCount} con`}
                  </button>
                ) : null}
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/workspaces/${workspaceId}/wiki/${page.id}`}
                    data-testid={`wiki-page-link-${page.title}`}
                    className="font-medium text-slate-900 hover:text-blue-600 hover:underline"
                  >
                    {page.title}
                  </Link>
                  <p className="text-[11px] text-slate-500">
                    Chủ sở hữu: {page.ownerName} · Thứ tự: {page.sortOrder}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    page.status === "PUBLISHED"
                      ? "bg-emerald-50 text-emerald-700"
                      : page.status === "ARCHIVED"
                        ? "bg-slate-200 text-slate-700"
                        : "bg-amber-50 text-amber-700"
                  }`}
                >
                  {page.status}
                </span>
                {page.isStale ? (
                  <span
                    data-testid={`wiki-stale-badge-${page.id}`}
                    className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700"
                  >
                    Cần xác minh (Quá hạn)
                  </span>
                ) : null}
              </div>
            </div>
            {isExpanded
              ? renderTreeNodes({
                  parentKey: page.id,
                  nodesByParent,
                  hasMoreByParent,
                  expandedIds,
                  loadingParents,
                  workspaceId,
                  depth: depth + 1,
                  onToggleExpand,
                  onLoadMore,
                })
              : null}
          </li>
        );
      })}
      {hasMore ? (
        <li>
          <button
            type="button"
            data-testid={`wiki-load-more-${parentKey}`}
            disabled={isLoading}
            onClick={() => onLoadMore(parentKey)}
            className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {isLoading ? "Đang tải..." : "Tải thêm trang..."}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

export default function WikiHomePage() {
  const params = useParams<{ workspaceId: string }>();
  const router = useRouter();
  const { workspaceId } = params;

  const [spaces, setSpaces] = useState<WikiSpace[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>("");
  const [nodesByParent, setNodesByParent] = useState<Record<string, WikiPageItem[]>>({});
  const [hasMoreByParent, setHasMoreByParent] = useState<Record<string, boolean>>({});
  const [nextOffsetByParent, setNextOffsetByParent] = useState<Record<string, number>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [loadingParents, setLoadingParents] = useState<Record<string, boolean>>({});
  const [totalRootCount, setTotalRootCount] = useState(0);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [queue, setQueue] = useState<VerificationItem[]>([]);
  const [members, setMembers] = useState<MemberItem[]>([]);

  const [newSpaceName, setNewSpaceName] = useState("");
  const [newSpaceAcl, setNewSpaceAcl] = useState<WikiSpaceAclMode>("WORKSPACE");
  const [newSpaceInterval, setNewSpaceInterval] = useState(90);

  const [newPageTitle, setNewPageTitle] = useState("");
  const [newPageParentId, setNewPageParentId] = useState("");
  const [newPageStatus, setNewPageStatus] = useState<"DRAFT" | "PUBLISHED">("DRAFT");

  const [aclMemberId, setAclMemberId] = useState("");
  const [aclRole, setAclRole] = useState<WikiSpaceRole>("EDITOR");

  const [transferFromId, setTransferFromId] = useState("");
  const [transferToId, setTransferToId] = useState("");

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSpacesAndQueue = useCallback(async () => {
    const [spRes, qRes] = await Promise.all([
      apiRequest<{ items: WikiSpace[] }>(`/api/v1/workspaces/${workspaceId}/wiki/spaces`),
      apiRequest<{ items: VerificationItem[] }>(
        `/api/v1/workspaces/${workspaceId}/wiki/verification-queue`,
      ),
    ]);
    setSpaces(spRes.items);
    setQueue(qRes.items);
    if (spRes.items[0]) {
      const firstId = spRes.items[0].id;
      setSelectedSpaceId((prev) => prev || firstId);
    }
  }, [workspaceId]);

  const loadTreeBranch = useCallback(
    async (spaceId: string, archived: boolean, parentKey: string, offset = 0, append = false) => {
      if (!spaceId) {
        setNodesByParent({});
        setHasMoreByParent({});
        setTotalRootCount(0);
        return;
      }
      setLoadingParents((prev) => ({ ...prev, [parentKey]: true }));
      try {
        const treeRes = await apiRequest<WikiTreeResponse>(
          `/api/v1/workspaces/${workspaceId}/wiki/spaces/${spaceId}/tree?includeArchived=${archived ? "true" : "false"}&parentId=${encodeURIComponent(parentKey)}&limit=50&offset=${offset}`,
        );
        setNodesByParent((prev) => ({
          ...prev,
          [parentKey]: append ? [...(prev[parentKey] ?? []), ...treeRes.pages] : treeRes.pages,
        }));
        setHasMoreByParent((prev) => ({ ...prev, [parentKey]: treeRes.hasMore }));
        if (treeRes.nextOffset !== null) {
          setNextOffsetByParent((prev) => ({ ...prev, [parentKey]: treeRes.nextOffset! }));
        }
        if (parentKey === "root") {
          setTotalRootCount(treeRes.totalCount);
        }
      } finally {
        setLoadingParents((prev) => ({ ...prev, [parentKey]: false }));
      }
    },
    [workspaceId],
  );

  const loadTree = useCallback(
    async (spaceId: string, archived: boolean) => {
      setNodesByParent({});
      setHasMoreByParent({});
      setNextOffsetByParent({});
      setExpandedIds({});
      await loadTreeBranch(spaceId, archived, "root", 0, false);
    },
    [loadTreeBranch],
  );

  const handleToggleExpand = useCallback(
    (pageId: string) => {
      const nextExpanded = !expandedIds[pageId];
      setExpandedIds((prev) => ({ ...prev, [pageId]: nextExpanded }));
      if (nextExpanded && !nodesByParent[pageId] && selectedSpaceId) {
        void loadTreeBranch(selectedSpaceId, includeArchived, pageId, 0, false).catch((err) => {
          setError(err instanceof Error ? err.message : "Không tải được nhánh trang con");
        });
      }
    },
    [expandedIds, includeArchived, loadTreeBranch, nodesByParent, selectedSpaceId],
  );

  const handleLoadMoreBranch = useCallback(
    (parentKey: string) => {
      if (!selectedSpaceId) return;
      const offset = nextOffsetByParent[parentKey] ?? nodesByParent[parentKey]?.length ?? 0;
      void loadTreeBranch(selectedSpaceId, includeArchived, parentKey, offset, true).catch(
        (err) => {
          setError(err instanceof Error ? err.message : "Không tải thêm được trang");
        },
      );
    },
    [includeArchived, loadTreeBranch, nextOffsetByParent, nodesByParent, selectedSpaceId],
  );

  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const token = await ensureAccessToken();
        if (!token) {
          if (active) router.replace("/login");
          return;
        }
        await loadSpacesAndQueue();
        try {
          const mRes = await apiRequest<{ members: MemberItem[] }>(
            `/api/v1/workspaces/${workspaceId}/members`,
          );
          if (active) {
            setMembers(mRes.members);
            if (mRes.members[0]) {
              setAclMemberId(mRes.members[0].userId);
              setTransferFromId(mRes.members[0].userId);
              setTransferToId((mRes.members[1] ?? mRes.members[0]).userId);
            }
          }
        } catch {
          // Guest không được đọc danh sách thành viên workspace
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Không thể tải Wiki");
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, [loadSpacesAndQueue, router, workspaceId]);

  useEffect(() => {
    if (selectedSpaceId) {
      void loadTree(selectedSpaceId, includeArchived).catch((err) => {
        setError(err instanceof Error ? err.message : "Không tải được cây trang wiki");
      });
    }
  }, [includeArchived, loadTree, selectedSpaceId]);

  async function handleCreateSpace(e: FormEvent) {
    e.preventDefault();
    if (!newSpaceName.trim()) return;
    setStatusMessage(null);
    const created = await apiRequest<WikiSpace>(`/api/v1/workspaces/${workspaceId}/wiki/spaces`, {
      method: "POST",
      body: {
        name: newSpaceName.trim(),
        aclMode: newSpaceAcl,
        verifyIntervalDays: Number(newSpaceInterval),
      },
    });
    setNewSpaceName("");
    await loadSpacesAndQueue();
    setSelectedSpaceId(created.id);
    setStatusMessage(`Đã tạo Space "${created.name}".`);
  }

  async function handleCreatePage(e: FormEvent) {
    e.preventDefault();
    if (!selectedSpaceId || !newPageTitle.trim()) return;
    setStatusMessage(null);
    const created = await apiRequest<{ id: string }>(
      `/api/v1/workspaces/${workspaceId}/wiki/pages`,
      {
        method: "POST",
        body: {
          spaceId: selectedSpaceId,
          title: newPageTitle.trim(),
          parentDocumentId: newPageParentId || null,
          status: newPageStatus,
        },
      },
    );
    setNewPageTitle("");
    await loadTree(selectedSpaceId, includeArchived);
    router.push(`/workspaces/${workspaceId}/wiki/${created.id}`);
  }

  async function handleVerifyQueueItem(pageId: string) {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/wiki/pages/${pageId}/verify`, {
      method: "POST",
    });
    await loadSpacesAndQueue();
    if (selectedSpaceId) await loadTree(selectedSpaceId, includeArchived);
    setStatusMessage("Đã xác minh trang.");
  }

  async function handleSetSpaceMember(e: FormEvent) {
    e.preventDefault();
    if (!selectedSpaceId || !aclMemberId) return;
    await apiRequest(`/api/v1/workspaces/${workspaceId}/wiki/spaces/${selectedSpaceId}/members`, {
      method: "PUT",
      body: { userId: aclMemberId, role: aclRole },
    });
    setStatusMessage("Đã cập nhật quyền thành viên trong Space.");
  }

  async function handleTransferOwnership(e: FormEvent) {
    e.preventDefault();
    if (!transferFromId || !transferToId) return;
    const res = await apiRequest<{ transferredCount: number }>(
      `/api/v1/workspaces/${workspaceId}/wiki/transfer-ownership`,
      {
        method: "POST",
        body: { fromUserId: transferFromId, toUserId: transferToId },
      },
    );
    await loadSpacesAndQueue();
    if (selectedSpaceId) await loadTree(selectedSpaceId, includeArchived);
    setStatusMessage(`Đã chuyển quyền sở hữu ${res.transferredCount} trang wiki.`);
  }

  const activeSpace = spaces.find((s) => s.id === selectedSpaceId) ?? null;
  const loadedPages = Object.values(nodesByParent).flat();
  const rootPages = nodesByParent.root ?? [];

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-5 px-6 py-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4">
        <div>
          <Link
            href={`/workspaces/${workspaceId}`}
            className="text-xs font-medium text-blue-600 hover:underline"
          >
            ← Quay lại Workspace
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-slate-900">Wiki Workspace (GĐ4b)</h1>
          <p className="text-xs text-slate-500">
            Cây trang phân cấp cộng tác Yjs, vòng đời Draft / Published / Archived & xác minh định
            kỳ
          </p>
        </div>
        <GlobalSearchModal workspaceId={workspaceId} />
      </header>

      {error ? (
        <p role="alert" className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </p>
      ) : null}
      {statusMessage ? (
        <p className="rounded bg-blue-50 px-3 py-2 text-xs text-blue-800">{statusMessage}</p>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <section className="space-y-4 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-slate-600">Không gian:</span>
              {spaces.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  data-testid={`wiki-space-tab-${s.name}`}
                  onClick={() => setSelectedSpaceId(s.id)}
                  className={`rounded px-2.5 py-1 text-xs font-medium ${
                    s.id === selectedSpaceId
                      ? "bg-slate-900 text-white"
                      : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {s.name} ({s.aclMode === "RESTRICTED" ? "Kín" : "Workspace"})
                </button>
              ))}
            </div>
            <label className="flex items-center gap-1.5 text-xs text-slate-700">
              <input
                type="checkbox"
                data-testid="toggle-archived-pages"
                checked={includeArchived}
                onChange={(e) => setIncludeArchived(e.target.checked)}
              />
              Hiện trang đã lưu trữ (Archived)
            </label>
          </div>

          {activeSpace?.canEdit ? (
            <form
              onSubmit={(e) => void handleCreatePage(e)}
              className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-white p-3"
            >
              <input
                data-testid="new-wiki-page-title"
                type="text"
                value={newPageTitle}
                onChange={(e) => setNewPageTitle(e.target.value)}
                placeholder="Tiêu đề trang wiki mới"
                className="min-w-[180px] flex-1 rounded border border-slate-300 px-2.5 py-1.5 text-xs"
              />
              <select
                aria-label="Trang cha"
                value={newPageParentId}
                onChange={(e) => setNewPageParentId(e.target.value)}
                className="rounded border border-slate-300 bg-white px-2 py-1.5 text-xs"
              >
                <option value="">(Gốc Space)</option>
                {loadedPages.map((p) => (
                  <option key={p.id} value={p.id}>
                    Con của: {p.title}
                  </option>
                ))}
              </select>
              <select
                aria-label="Trạng thái khởi tạo"
                data-testid="new-wiki-page-status"
                value={newPageStatus}
                onChange={(e) => setNewPageStatus(e.target.value as "DRAFT" | "PUBLISHED")}
                className="rounded border border-slate-300 bg-white px-2 py-1.5 text-xs"
              >
                <option value="DRAFT">DRAFT (Nháp riêng)</option>
                <option value="PUBLISHED">PUBLISHED (Công khai)</option>
              </select>
              <button
                type="submit"
                data-testid="create-wiki-page-btn"
                className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
              >
                Tạo trang
              </button>
            </form>
          ) : null}

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-600">
              Cây trang Wiki ({totalRootCount} gốc · đã tải {loadedPages.length})
            </h2>
            {rootPages.length === 0 && !loadingParents.root ? (
              <p className="text-xs text-slate-500">Chưa có trang nào trong không gian này.</p>
            ) : (
              renderTreeNodes({
                parentKey: "root",
                nodesByParent,
                hasMoreByParent,
                expandedIds,
                loadingParents,
                workspaceId,
                onToggleExpand: handleToggleExpand,
                onLoadMore: handleLoadMoreBranch,
              })
            )}
          </div>
        </section>

        <aside className="space-y-4">
          <section className="rounded-lg border border-slate-200 bg-amber-50 p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-amber-900">
              Trang cần xác minh của tôi ({queue.length})
            </h2>
            <ul data-testid="verification-queue-list" className="mt-2 space-y-2">
              {queue.map((item) => (
                <li
                  key={item.id}
                  className="rounded border border-amber-200 bg-white p-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      href={`/workspaces/${workspaceId}/wiki/${item.id}`}
                      className="font-medium text-slate-900 hover:text-blue-600 hover:underline"
                    >
                      {item.title}
                    </Link>
                    {item.isStale ? (
                      <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700">
                        STALE
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    Space: {item.spaceName} · Hạn:{" "}
                    {item.verifyDueAt
                      ? new Date(item.verifyDueAt).toLocaleDateString("vi-VN")
                      : "-"}
                  </p>
                  <button
                    type="button"
                    data-testid={`verify-queue-btn-${item.title}`}
                    onClick={() => void handleVerifyQueueItem(item.id)}
                    className="mt-2 rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-700"
                  >
                    Đóng dấu đã xác minh
                  </button>
                </li>
              ))}
              {queue.length === 0 ? (
                <li className="text-[11px] text-amber-800">Không có trang cần xác minh.</li>
              ) : null}
            </ul>
          </section>

          <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Tạo Space Wiki mới
            </h2>
            <form onSubmit={(e) => void handleCreateSpace(e)} className="mt-2 space-y-2">
              <input
                data-testid="new-wiki-space-name"
                type="text"
                value={newSpaceName}
                onChange={(e) => setNewSpaceName(e.target.value)}
                placeholder="Tên không gian wiki"
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1 text-xs"
              />
              <div className="flex gap-2">
                <select
                  aria-label="Phân quyền Space"
                  data-testid="new-wiki-space-acl"
                  value={newSpaceAcl}
                  onChange={(e) => setNewSpaceAcl(e.target.value as WikiSpaceAclMode)}
                  className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  <option value="WORKSPACE">Mọi thành viên WS</option>
                  <option value="RESTRICTED">Không gian kín (Restricted)</option>
                </select>
                <input
                  aria-label="Chu kỳ xác minh (ngày)"
                  type="number"
                  min={1}
                  max={3650}
                  value={newSpaceInterval}
                  onChange={(e) => setNewSpaceInterval(Number(e.target.value))}
                  className="w-20 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                />
              </div>
              <button
                type="submit"
                data-testid="create-wiki-space-btn"
                className="w-full rounded bg-slate-900 px-3 py-1.5 text-xs font-medium text-white"
              >
                Tạo Space
              </button>
            </form>
          </section>

          {activeSpace?.canAdmin && members.length > 0 ? (
            <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Phân quyền Space: {activeSpace.name}
              </h2>
              <form onSubmit={(e) => void handleSetSpaceMember(e)} className="mt-2 space-y-2">
                <select
                  aria-label="Thành viên Space"
                  value={aclMemberId}
                  onChange={(e) => setAclMemberId(e.target.value)}
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  {members.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.displayName} ({m.role})
                    </option>
                  ))}
                </select>
                <div className="flex gap-2">
                  <select
                    aria-label="Vai trò trong Space"
                    value={aclRole}
                    onChange={(e) => setAclRole(e.target.value as WikiSpaceRole)}
                    className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                  >
                    <option value="ADMIN">ADMIN</option>
                    <option value="EDITOR">EDITOR</option>
                    <option value="VIEWER">VIEWER</option>
                  </select>
                  <button
                    type="submit"
                    className="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white"
                  >
                    Cấp quyền
                  </button>
                </div>
              </form>
            </section>
          ) : null}

          {members.length >= 2 ? (
            <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Chuyển quyền sở hữu hàng loạt
              </h2>
              <form onSubmit={(e) => void handleTransferOwnership(e)} className="mt-2 space-y-2">
                <select
                  aria-label="Từ chủ sở hữu"
                  value={transferFromId}
                  onChange={(e) => setTransferFromId(e.target.value)}
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  {members.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      Từ: {m.displayName}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Sang chủ sở hữu mới"
                  value={transferToId}
                  onChange={(e) => setTransferToId(e.target.value)}
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  {members.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      Sang: {m.displayName}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="w-full rounded border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-800 hover:bg-slate-100"
                >
                  Chuyển toàn bộ trang
                </button>
              </form>
            </section>
          ) : null}
        </aside>
      </div>
    </main>
  );
}
