"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { apiRequest } from "../../../lib/api-client";

export default function AcceptInvitePage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleAccept() {
    setError(null);
    try {
      const res = await apiRequest<{ workspaceId: string; role: string }>(
        "/api/v1/invites/accept",
        {
          method: "POST",
          body: { token: params.token },
        },
      );
      setStatus(`Đã tham gia Workspace với vai trò ${res.role}`);
      router.push("/workspaces");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể chấp nhận lời mời");
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-6">
      <h1 className="text-2xl font-bold text-slate-900">Chấp nhận lời mời Workspace</h1>
      <p className="text-sm text-slate-600">
        Đăng nhập trước rồi bấm nút bên dưới để tham gia Workspace (link chỉ dùng 1 lần).
      </p>
      {status ? <p className="text-sm text-green-700">{status}</p> : null}
      {error ? (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        onClick={() => void handleAccept()}
        className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
      >
        Tham gia Workspace
      </button>
      <Link href="/login" className="text-sm text-blue-600 hover:underline">
        Đi tới trang Đăng nhập
      </Link>
    </main>
  );
}
