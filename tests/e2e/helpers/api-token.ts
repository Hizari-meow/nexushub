/**
 * Cấp Access Token cho bước dàn dựng/kiểm tra API trong E2E qua phiên đăng nhập độc lập
 * (không gọi `/api/v1/auth/refresh` chung cookie với tab trình duyệt để tránh xung đột token rotation).
 */
export async function issueIsolatedWorkspaceAccessToken(input: {
  baseOrigin: string;
  email: string;
  password: string;
  workspaceId: string;
}): Promise<string> {
  const loginRes = await fetch(`${input.baseOrigin}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: input.email, password: input.password }),
  });
  if (!loginRes.ok) {
    throw new Error(`E2E isolated login failed with status ${loginRes.status}`);
  }
  const loginData = (await loginRes.json()) as { accessToken?: string };
  if (!loginData.accessToken) {
    throw new Error("E2E isolated login response missing accessToken");
  }

  const selectRes = await fetch(`${input.baseOrigin}/api/v1/auth/select-workspace`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${loginData.accessToken}`,
    },
    body: JSON.stringify({ workspaceId: input.workspaceId }),
  });
  if (!selectRes.ok) {
    throw new Error(`E2E select-workspace failed with status ${selectRes.status}`);
  }
  const selectData = (await selectRes.json()) as { accessToken?: string };
  if (!selectData.accessToken) {
    throw new Error("E2E select-workspace response missing accessToken");
  }
  return selectData.accessToken;
}
