"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  apiRequest,
  clearAccessToken,
  getAccessToken,
  setAccessToken,
  type WorkspaceSummary,
} from "../../lib/api-client";

export default function WorkspacesPage() {
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [newName, setNewName] = useState("");
  const [loading, setLoading] = useState(true);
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
        const data = await apiRequest<{ workspaces: WorkspaceSummary[] }>(
          "/api/v1/auth/workspaces",
          { token },
        );
        if (active) {
          setWorkspaces(data.workspaces);
        }
      } catch {
        if (active) {
          router.replace("/login");
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [router]);

  async function handleSelect(workspaceId: string) {
    setError(null);
    try {
      const res = await apiRequest<{ accessToken: string }>("/api/v1/auth/select-workspace", {
        method: "POST",
        body: { workspaceId },
      });
      setAccessToken(res.accessToken);
      router.push(`/workspaces/${workspaceId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể vào workspace");
    }
  }

  async function handleCreate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiRequest<{ accessToken: string; workspace: WorkspaceSummary }>(
        "/api/v1/workspaces",
        {
          method: "POST",
          body: { name: newName },
        },
      );
      setAccessToken(res.accessToken);
      router.push(`/workspaces/${res.workspace.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tạo workspace");
    }
  }

  async function handleLogout() {
    try {
      await apiRequest("/api/v1/auth/logout", {
        method: "POST",
        includeCsrf: true,
      });
    } catch {
      // Bỏ qua lỗi phụ khi xoá phiên cục bộ
    } finally {
      clearAccessToken();
      router.push("/login");
    }
  }

  if (loading) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Đang tải danh sách Workspace...</p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-8 px-6 py-12">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Chọn Workspace</h1>
          <p className="text-sm text-slate-600">
            Mỗi phiên làm việc được cô lập theo đúng một Workspace.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleLogout()}
          className="rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100"
        >
          Đăng xuất
        </button>
      </div>

      {error ? (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
          Workspace của bạn ({workspaces.length})
        </h2>
        {workspaces.length === 0 ? (
          <p className="rounded-md border border-dashed border-slate-300 p-4 text-sm text-slate-600">
            Bạn chưa tham gia Workspace nào. Hãy tạo Workspace mới bên dưới.
          </p>
        ) : (
          <ul className="space-y-2">
            {workspaces.map((ws) => (
              <li
                key={ws.id}
                className="flex items-center justify-between rounded-md border border-slate-200 bg-white p-4"
              >
                <div>
                  <p className="font-medium text-slate-900">{ws.name}</p>
                  <p className="text-xs text-slate-500">
                    /{ws.slug} · Vai trò: {ws.role}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleSelect(ws.id)}
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
                >
                  Mở Workspace
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-lg border border-slate-200 bg-slate-50 p-5">
        <h2 className="text-base font-semibold text-slate-900">Tạo Workspace mới</h2>
        <form onSubmit={(e) => void handleCreate(e)} className="mt-3 flex gap-3">
          <input
            name="workspaceName"
            type="text"
            required
            minLength={2}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Tên workspace (vd: Acme Engineering)"
            className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm"
          />
          <button
            type="submit"
            className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
          >
            Tạo mới
          </button>
        </form>
      </section>
    </main>
  );
}
