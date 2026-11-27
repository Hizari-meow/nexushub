import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "NexusHub — Enterprise Collaboration Platform",
  description: "Chat thời gian thực, Soạn thảo cộng tác, Wiki đáng tin cậy & Tìm kiếm theo quyền",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="vi">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
