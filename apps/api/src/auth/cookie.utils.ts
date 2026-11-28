import type { Response } from "express";
import type { SessionCookiesOutput } from "./auth.service.js";

export function isCookieSecure(): boolean {
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  return (process.env.NODE_ENV ?? "development") === "production";
}

export function getCookieNames(secure = isCookieSecure()): {
  refreshName: string;
  refreshPath: string;
  csrfName: string;
} {
  // RFC 6265bis: tiền tố __Host- bắt buộc Secure=true, Path=/ và KHÔNG đặt Domain
  if (secure) {
    return {
      refreshName: "__Host-nexushub_refresh",
      refreshPath: "/",
      csrfName: "__Host-nexushub_csrf",
    };
  }
  return {
    refreshName: "nexushub_refresh",
    refreshPath: "/api/v1/auth",
    csrfName: "nexushub_csrf",
  };
}

export function setAuthCookies(res: Response, cookies: SessionCookiesOutput): void {
  const secure = isCookieSecure();
  const { refreshName, refreshPath, csrfName } = getCookieNames(secure);

  res.cookie(refreshName, cookies.refreshToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: refreshPath,
    maxAge: cookies.maxAgeSeconds * 1000,
  });
  res.cookie(csrfName, cookies.csrfToken, {
    httpOnly: false,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: cookies.maxAgeSeconds * 1000,
  });
}

export function clearAuthCookies(res: Response): void {
  const secure = isCookieSecure();
  const { refreshName, refreshPath, csrfName } = getCookieNames(secure);

  res.clearCookie(refreshName, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: refreshPath,
  });
  res.clearCookie(csrfName, {
    httpOnly: false,
    secure,
    sameSite: "lax",
    path: "/",
  });
}

export function readRefreshCookie(
  cookies?: Record<string, string | undefined>,
): string | undefined {
  return cookies?.["__Host-nexushub_refresh"] ?? cookies?.nexushub_refresh;
}

export function readCsrfCookie(cookies?: Record<string, string | undefined>): string | undefined {
  return cookies?.["__Host-nexushub_csrf"] ?? cookies?.nexushub_csrf;
}
