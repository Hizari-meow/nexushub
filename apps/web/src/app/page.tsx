import { LARGE_CHANNEL_THRESHOLD, MAX_WORKSPACE_MEMBERS } from "@nexushub/shared";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-6 px-6 py-12">
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-6">
        <p className="text-xs font-semibold uppercase tracking-wider text-blue-600">
          NexusHub — GĐ2a Nền tảng Kỹ thuật
        </p>
        <h1 className="mt-2 text-2xl font-bold text-slate-900">
          Nền tảng Cộng tác Nội bộ Doanh nghiệp
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          Khung Next.js App Router đã kết nối với <code>@nexushub/shared</code>. Phần giao diện đăng
          ký, tạo workspace và đăng nhập sẽ được triển khai ở GĐ2b.
        </p>
        <dl className="mt-4 grid grid-cols-2 gap-4 border-t border-slate-200 pt-4 text-sm">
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
