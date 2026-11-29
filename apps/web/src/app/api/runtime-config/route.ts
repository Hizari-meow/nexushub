import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export function GET(): NextResponse {
  const wsUrl =
    process.env.GATEWAY_PUBLIC_URL ??
    process.env.NEXT_PUBLIC_WS_URL ??
    `ws://127.0.0.1:${process.env.GATEWAY_PORT ?? "3101"}`;
  return NextResponse.json({ wsUrl });
}
