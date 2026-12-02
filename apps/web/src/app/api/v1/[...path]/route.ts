import { type NextRequest, NextResponse } from "next/server";
import { isDisallowedProxyPath } from "../../../../lib/proxy-guard";

export const dynamic = "force-dynamic";

function resolveApiOrigin(): string {
  return process.env.API_INTERNAL_ORIGIN ?? `http://127.0.0.1:${process.env.API_PORT ?? "3100"}`;
}

async function proxyRequest(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  if (isDisallowedProxyPath(path)) {
    return NextResponse.json(
      { code: "NOT_FOUND", message: "Route không tồn tại" },
      { status: 404 },
    );
  }
  const targetUrl = new URL(`/api/v1/${path.join("/")}`, resolveApiOrigin());
  targetUrl.search = req.nextUrl.search;

  const forwardHeaders = new Headers();
  for (const headerName of [
    "content-type",
    "authorization",
    "cookie",
    "x-csrf-token",
    "origin",
    "referer",
    "x-forwarded-for",
    "x-real-ip",
  ]) {
    const val = req.headers.get(headerName);
    if (val) {
      forwardHeaders.set(headerName, val);
    }
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const body = hasBody ? await req.arrayBuffer() : undefined;

  const upstream = await fetch(targetUrl, {
    method: req.method,
    headers: forwardHeaders,
    body,
    redirect: "manual",
  });

  const responseHeaders = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) {
    responseHeaders.set("content-type", contentType);
  }
  const setCookies =
    typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
  for (const cookieVal of setCookies) {
    responseHeaders.append("set-cookie", cookieVal);
  }

  const resBody = await upstream.arrayBuffer();
  return new NextResponse(resBody, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const PATCH = proxyRequest;
export const DELETE = proxyRequest;
export const OPTIONS = proxyRequest;
