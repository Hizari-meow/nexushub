"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { DocRole, WikiPageStatus } from "@nexushub/shared";
import { CollabDocEditor } from "../../../../../components/collab-doc-editor";
import { GlobalSearchModal } from "../../../../../components/global-search-modal";
import { apiRequest, ensureAccessToken } from "../../../../../lib/api-client";

interface WikiPageDetail {
  id: string;
  workspaceId: string;
  spaceId: string;
  spaceName: string;
  title: string;
  parentDocumentId: string | null;
  sortOrder: number;
  status: WikiPageStatus;
  ownerId: string;
  ownerName: string;
  myRole: DocRole;
  canManage: boolean;
  publishedAt: string | null;
  verifiedAt: string | null;
  verifiedByName: string | null;
  verifyDueAt: string | null;
  isStale: boolean;
  archivedAt: string | null;
  stateBase64: string;
  breadcrumbs: Array<{ id: string; title: string }>;
  backlinks: Array<{
    sourceDocumentId: string;
    sourceSpaceId: string;
    sourceSpaceName: string;
    sourceTitle: string;
    sourceStatus: WikiPageStatus;
  }>;
  backlinksCount: number;
}

interface TreeCandidate {
  id: string;
  title: string;
  parentDocumentId: string | null;
}

interface VersionItem {
  id: string;
  name: string;
  createdBy: string;
  createdAt: string;
}

function parseSubFromJwt(token: string): string | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const json = window.atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = JSON.parse(json) as { sub?: string };
    return typeof parsed.sub === "string" ? parsed.sub : null;
  } catch {
    return null;
  }
}

export default function WikiPageDetailView() {
  const params = useParams<{ workspaceId: string; pageId: string }>();
  const router = useRouter();
  const { workspaceId, pageId } = params;

  const [page, setPage] = useState<WikiPageDetail | null>(null);
  const [myRole, setMyRole] = useState<DocRole>("VIEWER");
  const [displayName, setDisplayName] = useState("Người dùng");
  const [siblings, setSiblings] = useState<TreeCandidate[]>([]);
  const [moveParentId, setMoveParentId] = useState("");
  const [linkTargetId, setLinkTargetId] = useState("");
  const [versions, setVersions] = useState<VersionItem[]>([]);
  const [versionName, setVersionName] = useState("");
  const [previewVersion, setPreviewVersion] = useState<{
    id: string;
    name: string;
    createdByName: string;
    createdAt: string;
    plainText: string;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const flushRef = useRef<(() => Promise<void>) | null>(null);

  const loadVersions = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: VersionItem[] }>(
        `/api/v1/workspaces/${workspaceId}/docs/${pageId}/versions`,
      );
      setVersions(res.items);
    } catch {
      // ignore
    }
  }, [pageId, workspaceId]);

  const loadPage = useCallback(async () => {
    const res = await apiRequest<WikiPageDetail>(
      `/api/v1/workspaces/${workspaceId}/wiki/pages/${pageId}`,
    );
    setPage(res);
    setMyRole(res.myRole);
    setMoveParentId(res.parentDocumentId ?? "");
    try {
      const tree = await apiRequest<{ pages: TreeCandidate[] }>(
        `/api/v1/workspaces/${workspaceId}/wiki/spaces/${res.spaceId}/tree?limit=200`,
      );
      const others = tree.pages.filter((p) => p.id !== pageId);
      setSiblings(others);
      if (others[0]) {
        const firstOtherId = others[0].id;
        setLinkTargetId((prev) => prev || firstOtherId);
      }
    } catch {
      // ignore if guest
    }
  }, [pageId, workspaceId]);

  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const token = await ensureAccessToken();
        if (!token) {
          if (active) router.replace("/login");
          return;
        }
        const myId = parseSubFromJwt(token);
        await Promise.all([loadPage(), loadVersions()]);
        try {
          const mRes = await apiRequest<{
            members: Array<{ userId: string; displayName: string }>;
          }>(`/api/v1/workspaces/${workspaceId}/members`);
          if (active && myId) {
            const me = mRes.members.find((m) => m.userId === myId);
            if (me) setDisplayName(me.displayName);
          }
        } catch {
          // Guest cannot read member list
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Không thể tải trang wiki");
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, [loadPage, loadVersions, router, workspaceId]);

  const handleRoleChanged = useCallback((newRole: DocRole) => {
    setMyRole(newRole);
    setStatusMessage(`Quyền sửa trang vừa được cập nhật sang ${newRole}.`);
  }, []);

  const handleAccessRevoked = useCallback(() => {
    setMyRole("NONE");
    setError("Quyền truy cập trang wiki này đã bị thu hồi.");
  }, []);

  async function handleAction(action: "publish" | "verify" | "archive" | "unarchive") {
    setStatusMessage(null);
    await apiRequest(`/api/v1/workspaces/${workspaceId}/wiki/pages/${pageId}/${action}`, {
      method: "POST",
    });
    await loadPage();
    setStatusMessage(`Đã thực hiện thao tác: ${action}.`);
  }

  async function handleMoveParent(e: FormEvent) {
    e.preventDefault();
    setStatusMessage(null);
    await apiRequest(`/api/v1/workspaces/${workspaceId}/wiki/pages/${pageId}/move`, {
      method: "PATCH",
      body: { parentDocumentId: moveParentId || null },
    });
    await loadPage();
    setStatusMessage("Đã cập nhật vị trí trang trong cây wiki.");
  }

  async function handleAddBacklink(e: FormEvent) {
    e.preventDefault();
    if (!linkTargetId) return;
    await apiRequest(`/api/v1/workspaces/${workspaceId}/wiki/pages/${pageId}/links`, {
      method: "PUT",
      body: { targetDocumentIds: [linkTargetId] },
    });
    setStatusMessage("Đã lưu liên kết tới trang đích.");
  }

  async function handleCreateVersion(e: FormEvent) {
    e.preventDefault();
    if (!versionName.trim()) return;
    await flushRef.current?.();
    await apiRequest(`/api/v1/workspaces/${workspaceId}/docs/${pageId}/versions`, {
      method: "POST",
      body: { name: versionName.trim() },
    });
    setVersionName("");
    await loadVersions();
    setStatusMessage("Đã lưu phiên bản đặt tên.");
  }

  async function handlePreviewVersion(versionId: string) {
    const preview = await apiRequest<{
      id: string;
      name: string;
      createdByName: string;
      createdAt: string;
      plainText: string;
    }>(`/api/v1/workspaces/${workspaceId}/docs/${pageId}/versions/${versionId}`);
    setPreviewVersion(preview);
  }

  async function handleRestoreVersion(versionId: string) {
    await flushRef.current?.();
    await apiRequest(
      `/api/v1/workspaces/${workspaceId}/docs/${pageId}/versions/${versionId}/restore`,
      { method: "POST" },
    );
    setStatusMessage("Đã khôi phục phiên bản.");
  }

  if (error) {
    return (
      <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-4 px-6">
        <p role="alert" className="rounded bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
        <Link
          href={`/workspaces/${workspaceId}/wiki`}
          className="text-sm font-medium text-blue-600 hover:underline"
        >
          ← Quay lại Wiki
        </Link>
      </main>
    );
  }

  if (!page) {
    return (
      <main className="mx-auto flex min-h-screen max-w-3xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Đang tải trang wiki...</p>
      </main>
    );
  }

  const canEdit = (myRole === "OWNER" || myRole === "EDITOR") && page.status !== "ARCHIVED";

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-4 px-6 py-6">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
        <div>
          <nav className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <Link
              href={`/workspaces/${workspaceId}/wiki`}
              className="font-medium text-blue-600 hover:underline"
            >
              Wiki ({page.spaceName})
            </Link>
            {page.breadcrumbs.map((b) => (
              <span key={b.id} className="flex items-center gap-1.5">
                <span>/</span>
                <Link href={`/workspaces/${workspaceId}/wiki/${b.id}`} className="hover:underline">
                  {b.title}
                </Link>
              </span>
            ))}
          </nav>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <h1 data-testid="wiki-page-title" className="text-2xl font-bold text-slate-900">
              {page.title}
            </h1>
            <span
              data-testid="wiki-page-status-badge"
              className={`rounded px-2 py-0.5 text-xs font-semibold ${
                page.status === "PUBLISHED"
                  ? "bg-emerald-100 text-emerald-800"
                  : page.status === "ARCHIVED"
                    ? "bg-slate-200 text-slate-800"
                    : "bg-amber-100 text-amber-800"
              }`}
            >
              {page.status}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Chủ sở hữu: <strong>{page.ownerName}</strong> · Quyền của bạn: {myRole}
            {page.verifiedAt
              ? ` · Xác minh gần nhất: ${new Date(page.verifiedAt).toLocaleDateString("vi-VN")}`
              : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <GlobalSearchModal workspaceId={workspaceId} />
          {page.canManage ? (
            <div className="flex flex-wrap gap-2">
              {page.status === "DRAFT" ? (
                <button
                  type="button"
                  data-testid="wiki-publish-btn"
                  onClick={() => void handleAction("publish")}
                  className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
                >
                  Xuất bản (Publish)
                </button>
              ) : null}
              {page.status === "PUBLISHED" ? (
                <button
                  type="button"
                  data-testid="wiki-verify-btn"
                  onClick={() => void handleAction("verify")}
                  className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                >
                  Xác minh nội dung
                </button>
              ) : null}
              {page.status !== "ARCHIVED" ? (
                <button
                  type="button"
                  data-testid="wiki-archive-btn"
                  onClick={() => void handleAction("archive")}
                  className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Lưu trữ (Archive)
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="wiki-unarchive-btn"
                  onClick={() => void handleAction("unarchive")}
                  className="rounded bg-slate-900 px-3 py-1.5 text-xs font-medium text-white"
                >
                  Khôi phục từ lưu trữ
                </button>
              )}
            </div>
          ) : null}
        </div>
      </header>

      {page.isStale ? (
        <div
          data-testid="wiki-stale-warning"
          role="status"
          className="rounded border border-red-300 bg-red-50 px-4 py-2.5 text-xs text-red-800"
        >
          <strong>Cảnh báo nội dung quá hạn xác minh (Stale):</strong> trang này chưa được xác minh
          lại sau hạn{" "}
          {page.verifyDueAt ? new Date(page.verifyDueAt).toLocaleDateString("vi-VN") : ""}.
        </div>
      ) : null}

      {page.status === "ARCHIVED" ? (
        <div className="rounded border border-slate-300 bg-slate-100 px-4 py-2 text-xs text-slate-700">
          Trang đã được lưu trữ (chỉ đọc). Toàn bộ lịch sử phiên bản vẫn được giữ nguyên.
        </div>
      ) : null}

      {statusMessage ? (
        <p className="rounded bg-blue-50 px-3 py-2 text-xs text-blue-800">{statusMessage}</p>
      ) : null}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <section className="lg:col-span-2">
          <CollabDocEditor
            docId={page.id}
            initialStateBase64={page.stateBase64}
            initialRole={page.status === "ARCHIVED" ? "VIEWER" : myRole}
            displayName={displayName}
            flushRef={flushRef}
            onRoleChanged={handleRoleChanged}
            onAccessRevoked={handleAccessRevoked}
          />
        </section>

        <aside className="space-y-4">
          <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Backlinks ({page.backlinksCount})
            </h2>
            <ul data-testid="wiki-backlinks-list" className="mt-2 space-y-1.5">
              {page.backlinks.map((b) => (
                <li
                  key={b.sourceDocumentId}
                  className="rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                >
                  <Link
                    href={`/workspaces/${workspaceId}/wiki/${b.sourceDocumentId}`}
                    className="font-medium text-blue-600 hover:underline"
                  >
                    {b.sourceTitle}
                  </Link>
                  <p className="text-[11px] text-slate-500">
                    Space: {b.sourceSpaceName} · {b.sourceStatus}
                  </p>
                </li>
              ))}
              {page.backlinks.length === 0 ? (
                <li className="text-[11px] text-slate-500">Chưa có backlink khả kiến nào.</li>
              ) : null}
            </ul>

            {canEdit && siblings.length > 0 ? (
              <form onSubmit={(e) => void handleAddBacklink(e)} className="mt-3 flex gap-1.5">
                <select
                  aria-label="Liên kết tới trang"
                  value={linkTargetId}
                  onChange={(e) => setLinkTargetId(e.target.value)}
                  className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  {siblings.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Gắn link
                </button>
              </form>
            ) : null}
          </section>

          {canEdit ? (
            <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Di chuyển trong cây (Reparent)
              </h2>
              <form onSubmit={(e) => void handleMoveParent(e)} className="mt-2 flex gap-2">
                <select
                  aria-label="Chọn trang cha mới"
                  value={moveParentId}
                  onChange={(e) => setMoveParentId(e.target.value)}
                  className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  <option value="">(Gốc Space)</option>
                  {siblings.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white"
                >
                  Di chuyển
                </button>
              </form>
            </section>
          ) : null}

          <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Lịch sử phiên bản ({versions.length})
            </h2>
            {canEdit ? (
              <form onSubmit={(e) => void handleCreateVersion(e)} className="mt-2 flex gap-2">
                <input
                  data-testid="wiki-version-name-input"
                  type="text"
                  value={versionName}
                  onChange={(e) => setVersionName(e.target.value)}
                  placeholder="Tên mốc phiên bản"
                  className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                />
                <button
                  type="submit"
                  className="rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white"
                >
                  Lưu mốc
                </button>
              </form>
            ) : null}
            <ul className="mt-2 space-y-1.5">
              {versions.map((v) => (
                <li
                  key={v.id}
                  className="flex items-center justify-between rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                >
                  <div>
                    <p className="font-medium text-slate-800">{v.name}</p>
                    <p className="text-[11px] text-slate-500">
                      {new Date(v.createdAt).toLocaleString("vi-VN")}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handlePreviewVersion(v.id)}
                      className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100"
                    >
                      Xem trước
                    </button>
                    {canEdit ? (
                      <button
                        type="button"
                        onClick={() => void handleRestoreVersion(v.id)}
                        className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100"
                      >
                        Khôi phục
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            {previewVersion ? (
              <div className="mt-3 rounded border border-indigo-200 bg-indigo-50 p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-indigo-900">{previewVersion.name}</span>
                  <button
                    type="button"
                    onClick={() => setPreviewVersion(null)}
                    className="text-[11px] text-indigo-700 hover:underline"
                  >
                    Đóng
                  </button>
                </div>
                <p className="mt-1 whitespace-pre-wrap rounded bg-white p-2 text-slate-800">
                  {previewVersion.plainText || "(Phiên bản trống)"}
                </p>
              </div>
            ) : null}
          </section>
        </aside>
      </div>
    </main>
  );
}
