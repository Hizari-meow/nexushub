"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  apiRequest,
  clearAccessToken,
  getAccessToken,
  setAccessToken,
} from "../../../lib/api-client";

interface WorkspaceDetail {
  id: string;
  slug: string;
  name: string;
  maxMembers: number;
  myRole: "OWNER" | "ADMIN" | "MEMBER" | "GUEST";
}

interface ChannelItem {
  id: string;
  name: string;
  type: string;
}

export default function WorkspaceDetailPage() {
  const params = useParams<{ workspaceId: string }>();
  const router = useRouter();
  const workspaceId = params.workspaceId;

  const [workspace, setWorkspace] = useState<WorkspaceDetail | null>(null);
  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        let token = getAccessToken();
        if (!token) {
          const refreshed = await apiRequest<{ accessToken: string }>("/api/v1/auth/refresh", {
            method: "POST",
            includeCsrf: true,
            token: null,
          });
          token = refreshed.accessToken;
          setAccessToken(token);
        }

        const [wsRes, chRes] = await Promise.all([
          apiRequest<WorkspaceDetail>(`/api/v1/workspaces/${workspaceId}`, { token }),
          apiRequest<{ channels: ChannelItem[] }>(`/api/v1/workspaces/${workspaceId}/channels`, {
            token,
          }),
        ]);
        if (active) {
          setWorkspace(wsRes);
          setChannels(chRes.channels);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : "Không thể tải Workspace");
        }
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [workspaceId]);

  async function handleCreateInvite() {
    setError(null);
    try {
      const res = await apiRequest<{ token: string }>(`/api/v1/workspaces/${workspaceId}/invites`, {
        method: "POST",
        body: { role: "MEMBER", expiresInHours: 48 },
      });
      setInviteToken(res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tạo link mời");
    }
  }

  async function handleLogout() {
    try {
      await apiRequest("/api/v1/auth/logout", {
        method: "POST",
        includeCsrf: true,
      });
    } finally {
      clearAccessToken();
      router.push("/login");
    }
  }

  if (error) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-6">
        <p role="alert" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
        <Link href="/workspaces" className="text-sm font-medium text-blue-600 hover:underline">
          Quay lại danh sách Workspace
        </Link>
      </main>
    );
  }

  if (!workspace) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Đang tải thông tin Workspace...</p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-6 px-6 py-12">
      <header className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-blue-600">
            Workspace · {workspace.myRole}
          </p>
          <h1 className="text-2xl font-bold text-slate-900">{workspace.name}</h1>
          <p className="text-xs text-slate-500">
            /{workspace.slug} · ID: {workspace.id}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Link
            href="/workspaces"
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100"
          >
            Đổi Workspace
          </Link>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <h2 className="text-base font-semibold text-slate-900">
          Kênh khả dụng ({channels.length})
        </h2>
        <ul className="mt-3 space-y-2">
          {channels.map((ch) => (
            <li
              key={ch.id}
              className="flex items-center justify-between rounded-md bg-slate-50 px-3 py-2 text-sm"
            >
              <span className="font-medium text-slate-800">#{ch.name}</span>
              <span className="text-xs text-slate-500">{ch.type}</span>
            </li>
          ))}
        </ul>
      </section>

      {workspace.myRole === "OWNER" || workspace.myRole === "ADMIN" ? (
        <section className="rounded-lg border border-slate-200 bg-slate-50 p-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Mời thành viên</h2>
              <p className="text-xs text-slate-600">
                Link mời dùng 1 lần, lưu dạng SHA-256 ở server.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleCreateInvite()}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
            >
              Tạo link mời
            </button>
          </div>
          {inviteToken ? (
            <p className="mt-3 break-all rounded-md bg-white p-2 font-mono text-xs text-slate-800">
              /invite/{inviteToken}
            </p>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}
