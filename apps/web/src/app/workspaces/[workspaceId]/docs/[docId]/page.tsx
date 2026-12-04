"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { DocRole, WorkspaceRole } from "@nexushub/shared";
import { CollabDocEditor } from "../../../../../components/collab-doc-editor";
import { GlobalSearchModal } from "../../../../../components/global-search-modal";
import { apiRequest, ensureAccessToken } from "../../../../../lib/api-client";

interface DocDetail {
  id: string;
  workspaceId: string;
  title: string;
  aclMode: "WORKSPACE" | "RESTRICTED" | "INHERIT_SPACE";
  defaultRole: "EDITOR" | "COMMENTER" | "VIEWER";
  ownerId: string;
  snapshotVersion: number;
  myRole: DocRole;
  stateBase64: string;
  acls: Array<{ userId: string; role: Exclude<DocRole, "NONE"> }>;
}

interface MemberItem {
  userId: string;
  id?: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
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

export default function CollabDocPage() {
  const params = useParams<{ workspaceId: string; docId: string }>();
  const router = useRouter();
  const { workspaceId, docId } = params;

  const [doc, setDoc] = useState<DocDetail | null>(null);
  const [myRole, setMyRole] = useState<DocRole>("VIEWER");
  const [displayName, setDisplayName] = useState("Người dùng");
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [versions, setVersions] = useState<VersionItem[]>([]);
  const [previewVersion, setPreviewVersion] = useState<{
    id: string;
    name: string;
    createdByName: string;
    createdAt: string;
    plainText: string;
  } | null>(null);
  const [versionName, setVersionName] = useState("");
  const [shareUserId, setShareUserId] = useState("");
  const [shareRole, setShareRole] = useState<"OWNER" | "EDITOR" | "COMMENTER" | "VIEWER" | "NONE">(
    "VIEWER",
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const flushRef = useRef<(() => Promise<void>) | null>(null);

  const loadVersions = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: VersionItem[] }>(
        `/api/v1/workspaces/${workspaceId}/docs/${docId}/versions`,
      );
      setVersions(res.items);
    } catch {
      // ignore if access revoked
    }
  }, [docId, workspaceId]);

  const loadDoc = useCallback(async () => {
    const res = await apiRequest<DocDetail>(`/api/v1/workspaces/${workspaceId}/docs/${docId}`);
    setDoc(res);
    setMyRole(res.myRole);
  }, [docId, workspaceId]);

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
        const [docRes, memRes] = await Promise.all([
          apiRequest<DocDetail>(`/api/v1/workspaces/${workspaceId}/docs/${docId}`, { token }),
          apiRequest<{ members: MemberItem[] }>(`/api/v1/workspaces/${workspaceId}/members`, {
            token,
          }).catch(() => ({ members: [] as MemberItem[] })),
        ]);
        if (!active) return;

        const me = myId ? memRes.members.find((m) => (m.userId ?? m.id) === myId) : undefined;
        setDisplayName(me?.displayName ?? "Cộng tác viên");
        setMembers(memRes.members);
        const other = memRes.members.find((m) => (m.userId ?? m.id) !== myId) ?? memRes.members[0];
        if (other) setShareUserId(other.userId ?? other.id ?? "");
        setMyRole(docRes.myRole);
        setDoc(docRes);

        await loadVersions();
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Không thể tải tài liệu");
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, [docId, loadVersions, router, workspaceId]);

  const handleRoleChanged = useCallback((newRole: DocRole) => {
    setMyRole(newRole);
  }, []);

  const handleAccessRevoked = useCallback(() => {
    setMyRole("NONE");
    setError("Quyền truy cập tài liệu này đã bị thu hồi.");
  }, []);

  async function handleSaveAcl(e: FormEvent) {
    e.preventDefault();
    if (!shareUserId) return;
    setStatusMessage(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/docs/${docId}/acls`, {
        method: "PUT",
        body: { userId: shareUserId, role: shareRole },
      });
      await loadDoc();
      setStatusMessage("Đã cập nhật phân quyền tài liệu.");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Không thể cập nhật quyền");
    }
  }

  async function handleCreateVersion(e: FormEvent) {
    e.preventDefault();
    if (!versionName.trim()) return;
    setStatusMessage(null);
    try {
      await flushRef.current?.();
      await apiRequest(`/api/v1/workspaces/${workspaceId}/docs/${docId}/versions`, {
        method: "POST",
        body: { name: versionName.trim() },
      });
      setVersionName("");
      await loadVersions();
      setStatusMessage("Đã lưu phiên bản đặt tên.");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Không thể tạo phiên bản");
    }
  }

  async function handleRestoreVersion(versionId: string) {
    setStatusMessage(null);
    try {
      await flushRef.current?.();
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/docs/${docId}/versions/${versionId}/restore`,
        { method: "POST" },
      );
      setStatusMessage("Đã khôi phục phiên bản (cập nhật CRDT đồng bộ tới các máy).");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Không thể khôi phục");
    }
  }

  async function handlePreviewVersion(versionId: string) {
    setStatusMessage(null);
    try {
      const preview = await apiRequest<{
        id: string;
        name: string;
        createdByName: string;
        createdAt: string;
        plainText: string;
      }>(`/api/v1/workspaces/${workspaceId}/docs/${docId}/versions/${versionId}`);
      setPreviewVersion(preview);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Không thể xem trước phiên bản");
    }
  }

  if (error) {
    return (
      <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-4 px-6">
        <p role="alert" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
        <Link
          href={`/workspaces/${workspaceId}`}
          className="text-sm font-medium text-blue-600 hover:underline"
        >
          Quay lại Workspace
        </Link>
      </main>
    );
  }

  if (!doc) {
    return (
      <main className="mx-auto flex min-h-screen max-w-3xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Đang tải tài liệu cộng tác...</p>
      </main>
    );
  }

  const canManageAcl = myRole === "OWNER";
  const canEdit = myRole === "OWNER" || myRole === "EDITOR";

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
          <h1 data-testid="doc-title" className="mt-1 text-2xl font-bold text-slate-900">
            {doc.title}
          </h1>
          <p className="text-xs text-slate-500">
            Phân quyền: {doc.aclMode} · Vai trò của bạn: {myRole}
          </p>
        </div>
        <GlobalSearchModal workspaceId={workspaceId} />
      </header>

      {statusMessage ? (
        <p className="rounded bg-blue-50 px-3 py-2 text-xs text-blue-800">{statusMessage}</p>
      ) : null}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <section className="lg:col-span-2">
          <CollabDocEditor
            docId={doc.id}
            initialStateBase64={doc.stateBase64}
            initialRole={myRole}
            displayName={displayName}
            flushRef={flushRef}
            onRoleChanged={handleRoleChanged}
            onAccessRevoked={handleAccessRevoked}
          />
        </section>

        <aside className="space-y-4">
          <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Phiên bản đã lưu ({versions.length})
            </h2>
            {canEdit ? (
              <form onSubmit={(e) => void handleCreateVersion(e)} className="mt-2 flex gap-2">
                <input
                  data-testid="version-name-input"
                  type="text"
                  value={versionName}
                  onChange={(e) => setVersionName(e.target.value)}
                  placeholder="VD: Chốt nháp v1"
                  className="flex-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs"
                />
                <button
                  data-testid="create-version-btn"
                  type="submit"
                  className="rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white"
                >
                  Lưu mốc
                </button>
              </form>
            ) : null}
            <ul data-testid="versions-list" className="mt-3 space-y-2">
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
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`preview-version-${v.name}`}
                      onClick={() => void handlePreviewVersion(v.id)}
                      className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100"
                    >
                      Xem trước
                    </button>
                    {canEdit ? (
                      <button
                        type="button"
                        data-testid={`restore-version-${v.name}`}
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
              <div
                data-testid="version-preview-box"
                className="mt-3 rounded border border-indigo-200 bg-indigo-50 p-3 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-indigo-900">
                    Xem trước: {previewVersion.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPreviewVersion(null)}
                    className="text-[11px] text-indigo-700 hover:underline"
                  >
                    Đóng
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-indigo-700">
                  {previewVersion.createdByName} ·{" "}
                  {new Date(previewVersion.createdAt).toLocaleString("vi-VN")}
                </p>
                <p className="mt-2 whitespace-pre-wrap rounded bg-white p-2 text-slate-800">
                  {previewVersion.plainText || "(Phiên bản trống)"}
                </p>
              </div>
            ) : null}
          </section>

          {canManageAcl && members.length > 0 ? (
            <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Chia sẻ & phân quyền
              </h2>
              <form onSubmit={(e) => void handleSaveAcl(e)} className="mt-2 space-y-2">
                <select
                  aria-label="Thành viên tài liệu"
                  data-testid="acl-user-select"
                  value={shareUserId}
                  onChange={(e) => setShareUserId(e.target.value)}
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  {members.map((m) => {
                    const memberId = m.userId ?? m.id ?? "";
                    return (
                      <option key={memberId} value={memberId}>
                        {m.displayName} ({m.email})
                      </option>
                    );
                  })}
                </select>
                <div className="flex gap-2">
                  <select
                    aria-label="Vai trò tài liệu"
                    data-testid="acl-role-select"
                    value={shareRole}
                    onChange={(e) =>
                      setShareRole(
                        e.target.value as "OWNER" | "EDITOR" | "COMMENTER" | "VIEWER" | "NONE",
                      )
                    }
                    className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                  >
                    <option value="EDITOR">EDITOR (Sửa)</option>
                    <option value="COMMENTER">COMMENTER (Đọc/Bình luận)</option>
                    <option value="VIEWER">VIEWER (Chỉ đọc)</option>
                    <option value="OWNER">OWNER (Chủ sở hữu)</option>
                    <option value="NONE">NONE (Thu hồi)</option>
                  </select>
                  <button
                    data-testid="acl-save-btn"
                    type="submit"
                    className="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700"
                  >
                    Cập nhật
                  </button>
                </div>
              </form>
            </section>
          ) : null}
        </aside>
      </div>
    </main>
  );
}
