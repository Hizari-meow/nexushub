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
let sharedRefreshBroadcast: { token: string; at: number } | null = null;
let authChannel: globalThis.BroadcastChannel | null = null;

function getAuthBroadcastChannel(): globalThis.BroadcastChannel | null {
  if (typeof globalThis === "undefined" || typeof globalThis.BroadcastChannel !== "function") {
    return null;
  }
  if (!authChannel) {
    authChannel = new globalThis.BroadcastChannel("nexushub_auth_sync");
    authChannel.onmessage = (event) => {
      const payload = event.data as { type?: string; token?: string; at?: number } | null;
      if (!payload) return;
      if (payload.type === "refreshed" && typeof payload.token === "string") {
        inMemoryAccessToken = payload.token;
        sharedRefreshBroadcast = { token: payload.token, at: payload.at ?? Date.now() };
      } else if (payload.type === "cleared") {
        inMemoryAccessToken = null;
        sharedRefreshBroadcast = null;
      } else if (payload.type === "invalidate_cache") {
        sharedRefreshBroadcast = null;
      }
    };
  }
  return authChannel;
}

if (typeof window !== "undefined") {
  getAuthBroadcastChannel();
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function setAccessToken(token: string): void {
  inMemoryAccessToken = token;
  sharedRefreshBroadcast = null;
  getAuthBroadcastChannel()?.postMessage({ type: "invalidate_cache" });
}

export function clearAccessToken(): void {
  inMemoryAccessToken = null;
  sharedRefreshBroadcast = null;
  getAuthBroadcastChannel()?.postMessage({ type: "cleared" });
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

async function runWithCrossTabRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const nav = typeof globalThis !== "undefined" ? globalThis.navigator : undefined;
  const locks = nav && "locks" in nav ? nav.locks : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request("nexushub_auth_refresh", fn);
  }
  return fn();
}

/**
 * Làm mới Access Token bằng Refresh cookie HttpOnly:
 * - Khử trùng trong cùng tab (`refreshInFlight`)
 * - Phối hợp đa tab cùng origin bằng Web Locks API (`navigator.locks`) + BroadcastChannel RAM (0 Web Storage),
 *   kết hợp cửa sổ ân hạn ngắn phía server giúp hai tab hết hạn cùng lúc không kích hoạt nhầm reuse revocation.
 */
export async function refreshAccessToken(rejectedToken?: string | null): Promise<string | null> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = runWithCrossTabRefreshLock(async () => {
    try {
      // Nếu một tab khác vừa hoàn tất refresh trước đó < 1.5s trong khi tab này chờ khoá (và khác token vừa bị 401), tái sử dụng ngay
      if (
        sharedRefreshBroadcast &&
        Date.now() - sharedRefreshBroadcast.at <= 1_500 &&
        sharedRefreshBroadcast.token !== rejectedToken
      ) {
        inMemoryAccessToken = sharedRefreshBroadcast.token;
        return sharedRefreshBroadcast.token;
      }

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
        sharedRefreshBroadcast = null;
        return null;
      }
      const data = (await res.json()) as { accessToken?: string };
      if (!data.accessToken) {
        inMemoryAccessToken = null;
        sharedRefreshBroadcast = null;
        return null;
      }
      const now = Date.now();
      inMemoryAccessToken = data.accessToken;
      getAuthBroadcastChannel()?.postMessage({
        type: "refreshed",
        token: data.accessToken,
        at: now,
      });
      return data.accessToken;
    } catch {
      return null;
    }
  }).finally(() => {
    refreshInFlight = null;
  });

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

  for (let retry = 0; retry < 2; retry += 1) {
    if (
      res.status !== 401 ||
      options.token !== undefined ||
      path.startsWith("/api/v1/auth/refresh") ||
      path.startsWith("/api/v1/auth/login") ||
      path.startsWith("/api/v1/auth/register")
    ) {
      break;
    }
    // Nếu một request/tab song song vừa cập nhật accessToken xong thì tái sử dụng ngay, tránh xoay vòng refresh dư thừa
    const refreshed =
      inMemoryAccessToken && inMemoryAccessToken !== activeToken
        ? inMemoryAccessToken
        : await refreshAccessToken(activeToken);
    if (!refreshed) {
      break;
    }
    activeToken = refreshed;
    res = await fetch(path, {
      method: options.method ?? "GET",
      headers: buildHeaders(activeToken),
      credentials: "include",
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  }

  const data = (await res.json().catch((err) => {
    if (options.signal?.aborted) {
      throw err;
    }
    return {};
  })) as { message?: string; code?: string };
  if (!res.ok) {
    throw new Error(data.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}
