/**
 * Tạo tài khoản Quản trị viên (Owner) & Workspace đầu tiên cho môi trường Production thật.
 * TUYỆT ĐỐI không dùng `seed:demo` trên production!
 *
 * Cách dùng:
 *   BASE_URL=https://chat.example.com \
 *   ADMIN_EMAIL=admin@company.com \
 *   ADMIN_NAME="Company Admin" \
 *   ADMIN_PASSWORD="<16+ char strong secret>" \
 *   WORKSPACE_NAME="Company HQ" \
 *   WORKSPACE_SLUG="company-hq" \
 *   node --experimental-strip-types scripts/bootstrap-admin.ts
 */

const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, "");
const email = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
const displayName = (process.env.ADMIN_NAME ?? "").trim();
const password = process.env.ADMIN_PASSWORD ?? "";
const workspaceName = (process.env.WORKSPACE_NAME ?? "").trim();
const workspaceSlug = (process.env.WORKSPACE_SLUG ?? "").trim().toLowerCase();

if (!email || !displayName || !workspaceName || !workspaceSlug) {
  console.error(
    "Missing required env: ADMIN_EMAIL, ADMIN_NAME, ADMIN_PASSWORD, WORKSPACE_NAME, WORKSPACE_SLUG",
  );
  process.exit(1);
}
if (password.length < 12 || password.toLowerCase().includes("demo")) {
  console.error("ADMIN_PASSWORD must be >= 12 characters and not a demo password.");
  process.exit(1);
}
if (email.endsWith("@nexushub.local")) {
  console.error("Refusing demo domain @nexushub.local for production admin bootstrap.");
  process.exit(1);
}

async function run() {
  const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, displayName }),
  });

  let preauthToken: string;
  let userId: string;
  if (regRes.status === 201 || regRes.status === 200) {
    const data = (await regRes.json()) as { accessToken: string; user: { id: string } };
    preauthToken = data.accessToken;
    userId = data.user.id;
  } else if (regRes.status === 409) {
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (!loginRes.ok) {
      throw new Error(`Admin already exists and login failed: HTTP ${loginRes.status}`);
    }
    const data = (await loginRes.json()) as { accessToken: string; user: { id: string } };
    preauthToken = data.accessToken;
    userId = data.user.id;
  } else {
    throw new Error(`Failed registering bootstrap admin: HTTP ${regRes.status} ${await regRes.text()}`);
  }

  const wsRes = await fetch(`${baseUrl}/api/v1/workspaces`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${preauthToken}`,
    },
    body: JSON.stringify({ name: workspaceName, slug: workspaceSlug }),
  });
  if (!wsRes.ok) {
    throw new Error(`Failed creating workspace '${workspaceSlug}': HTTP ${wsRes.status} ${await wsRes.text()}`);
  }
  const wsData = (await wsRes.json()) as { workspace: { id: string; slug: string; name: string } };

  console.log(
    JSON.stringify(
      {
        status: "ok",
        adminUserId: userId,
        adminEmail: email,
        workspace: wsData.workspace,
      },
      null,
      2,
    ),
  );
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
