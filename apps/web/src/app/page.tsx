import Link from "next/link";
import { LARGE_CHANNEL_THRESHOLD, MAX_WORKSPACE_MEMBERS } from "@nexushub/shared";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-6 px-6 py-12">
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-6">
        <p className="text-xs font-semibold uppercase tracking-wider text-blue-600">
          NexusHub — Identity &amp; Workspace (GĐ2b)
        </p>
        <h1 className="mt-2 text-2xl font-bold text-slate-900">
          Nền tảng Cộng tác Nội bộ Doanh nghiệp
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          Xác thực Argon2id, Pre-auth Workspace Picker, JWT 15 phút + Refresh Token xoay vòng, RBAC
          đa-tenant với PostgreSQL FORCE RLS và WebSocket Ticket một lần.
        </p>

        <div className="mt-5 flex flex-wrap gap-3">
          <Link
            href="/register"
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            Đăng ký tài khoản
          </Link>
          <Link
            href="/login"
            className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Đăng nhập
          </Link>
          <Link
            href="/workspaces"
            className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Chọn Workspace
          </Link>
        </div>

        <dl className="mt-6 grid grid-cols-2 gap-4 border-t border-slate-200 pt-4 text-sm">
          <div>
            <dt className="text-slate-500">Giới hạn Workspace</dt>
            <dd className="font-mono font-semibold text-slate-900">
              {MAX_WORKSPACE_MEMBERS.toLocaleString("en-US")} thành viên
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">Ngưỡng kênh lớn</dt>
            <dd className="font-mono font-semibold text-slate-900">
              {LARGE_CHANNEL_THRESHOLD} thành viên
            </dd>
          </div>
        </dl>
      </div>
    </main>
  );
}
