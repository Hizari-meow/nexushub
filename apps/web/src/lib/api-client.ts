"use client";

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
}

export interface WorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  role: "OWNER" | "ADMIN" | "MEMBER" | "GUEST";
}

/**
 * Chỉ lưu Access Token 15 phút trong bộ nhớ JS của tab hiện tại (KHÔNG lưu localStorage/sessionStorage)
 * để triệt tiêu nguy cơ đánh cắp JWT qua Web Storage (đóng RSK-025).
 * Khi người dùng reload trang, cookie HttpOnly `nexushub_refresh` được dùng để cấp lại token thầm lặng.
 */
let inMemoryAccessToken: string | null = null;
let refreshInFlight: Promise<string | null> | null = null;

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function setAccessToken(token: string): void {
  inMemoryAccessToken = token;
}

export function clearAccessToken(): void {
  inMemoryAccessToken = null;
}

export function getCsrfCookie(): string | null {
  if (typeof document === "undefined") return null;
  const entry = document.cookie
    .split("; ")
    .find((row) => row.startsWith("__Host-nexushub_csrf=") || row.startsWith("nexushub_csrf="));
  if (!entry) return null;
  const eqIdx = entry.indexOf("=");
  return eqIdx === -1 ? null : decodeURIComponent(entry.slice(eqIdx + 1));
}

/**
 * Làm mới Access Token bằng Refresh cookie HttpOnly (khử trùng đồng thời cho React StrictMode / đa widget).
 */
export async function refreshAccessToken(): Promise<string | null> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async () => {
    try {
      const headers: Record<string, string> = {};
      const csrf = getCsrfCookie();
      if (csrf) {
        headers["X-CSRF-Token"] = csrf;
      }
      const res = await fetch("/api/v1/auth/refresh", {
        method: "POST",
        headers,
        credentials: "include",
      });
      if (!res.ok) {
        inMemoryAccessToken = null;
        return null;
      }
      const data = (await res.json()) as { accessToken?: string };
      if (!data.accessToken) {
        inMemoryAccessToken = null;
        return null;
      }
      inMemoryAccessToken = data.accessToken;
      return data.accessToken;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

export async function ensureAccessToken(): Promise<string | null> {
  if (inMemoryAccessToken) return inMemoryAccessToken;
  return refreshAccessToken();
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string | null;
    includeCsrf?: boolean;
    signal?: globalThis.AbortSignal;
  } = {},
): Promise<T> {
  const buildHeaders = (bearerToken: string | null) => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
    }
    if (options.includeCsrf) {
      const csrf = getCsrfCookie();
      if (csrf) {
        headers["X-CSRF-Token"] = csrf;
      }
    }
    return headers;
  };

  let activeToken = options.token === undefined ? await ensureAccessToken() : options.token;

  let res = await fetch(path, {
    method: options.method ?? "GET",
    headers: buildHeaders(activeToken),
    credentials: "include",
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  if (
    res.status === 401 &&
    options.token === undefined &&
    !path.startsWith("/api/v1/auth/refresh") &&
    !path.startsWith("/api/v1/auth/login") &&
    !path.startsWith("/api/v1/auth/register")
  ) {
    // Nếu một request song song vừa cập nhật accessToken xong thì tái sử dụng ngay, tránh xoay vòng refresh dư thừa
    const refreshed =
      inMemoryAccessToken && inMemoryAccessToken !== activeToken
        ? inMemoryAccessToken
        : await refreshAccessToken();
    if (refreshed) {
      activeToken = refreshed;
      res = await fetch(path, {
        method: options.method ?? "GET",
        headers: buildHeaders(activeToken),
        credentials: "include",
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: options.signal,
      });
    }
  }

  const data = (await res.json().catch(() => ({}))) as { message?: string; code?: string };
  if (!res.ok) {
    throw new Error(data.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}
