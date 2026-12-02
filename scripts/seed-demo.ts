import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { createApiApp } from "@nexushub/api";
import { assertSeedDemoAllowed } from "@nexushub/shared";

async function registerOrLogin(
  apiBaseUrl: string,
  email: string,
  password: string,
  displayName: string,
) {
  const regRes = await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, displayName }),
  });
  if (regRes.ok) {
    return (await regRes.json()) as { accessToken: string; user: { id: string } };
  }
  const loginRes = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!loginRes.ok) {
    throw new Error(`Failed login/register for ${email}: ${loginRes.status}`);
  }
  return (await loginRes.json()) as { accessToken: string; user: { id: string } };
}

async function main() {
  assertSeedDemoAllowed(process.env, process.argv.slice(2));

  const pgHost = process.env.PG_HOST ?? "127.0.0.1";
  const pgPort = Number(process.env.PG_PORT ?? 5436);
  const pgDb = process.env.PG_DB ?? "nexushub";
  const redisHost = process.env.REDIS_HOST ?? "127.0.0.1";
  const redisPort = Number(process.env.REDIS_PORT ?? 6382);

  const appPool = new Pool({
    connectionString: `postgres://app_rls_user:${process.env.PG_APP_PASS ?? "app_rls_dev_pass"}@${pgHost}:${pgPort}/${pgDb}`,
    max: 10,
  });
  const authPool = new Pool({
    connectionString: `postgres://auth_lookup_user:${process.env.PG_AUTH_PASS ?? "auth_lookup_dev_pass"}@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const apiRedis = new Redis({ host: redisHost, port: redisPort });

  const apiApp = await createApiApp({
    appPool,
    authPool,
    redis: apiRedis,
    allowedOrigins: ["http://127.0.0.1:3005", "http://localhost:3005"],
  });
  await apiApp.listen(0, "127.0.0.1");
  const apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

  const aliceEmail = "alice.demo@nexushub.local";
  const bobEmail = "bob.demo@nexushub.local";
  const demoPass = "nexushub demo passphrase";

  const aliceAuth = await registerOrLogin(apiBaseUrl, aliceEmail, demoPass, "Alice Nguyen (Owner)");
  const bobAuth = await registerOrLogin(apiBaseUrl, bobEmail, demoPass, "Bob Tran (Engineer)");

  // Tìm hoặc tạo workspace demo
  const wsListRes = (await (
    await fetch(`${apiBaseUrl}/api/v1/auth/workspaces`, {
      headers: { Authorization: `Bearer ${aliceAuth.accessToken}` },
    })
  ).json()) as { workspaces: Array<{ id: string; slug: string; name: string }> };

  let wsId = wsListRes.workspaces.find((w) => w.slug === "nexushub-demo")?.id;
  let aliceWsJwt: string;

  if (!wsId) {
    const wsCreated = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`,
        },
        body: JSON.stringify({ name: "NexusHub Demo", slug: "nexushub-demo" }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    wsId = wsCreated.workspace.id;
    aliceWsJwt = wsCreated.accessToken;
  } else {
    const sel = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${aliceAuth.accessToken}`,
        },
        body: JSON.stringify({ workspaceId: wsId }),
      })
    ).json()) as { accessToken: string };
    aliceWsJwt = sel.accessToken;
  }

  // Bảo đảm Bob đã tham gia workspace
  const bobWsSel = await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${bobAuth.accessToken}`,
    },
    body: JSON.stringify({ workspaceId: wsId }),
  });
  let bobWsJwt: string;
  if (!bobWsSel.ok) {
    const inv = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${aliceWsJwt}` },
        body: JSON.stringify({ role: "MEMBER" }),
      })
    ).json()) as { token: string };
    await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${bobAuth.accessToken}`,
      },
      body: JSON.stringify({ token: inv.token }),
    });
    const retrySel = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${bobAuth.accessToken}`,
        },
        body: JSON.stringify({ workspaceId: wsId }),
      })
    ).json()) as { accessToken: string };
    bobWsJwt = retrySel.accessToken;
  } else {
    bobWsJwt = ((await bobWsSel.json()) as { accessToken: string }).accessToken;
  }

  // Tạo kênh #engineering nếu chưa có
  const chList = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
      headers: { Authorization: `Bearer ${aliceWsJwt}` },
    })
  ).json()) as { channels: Array<{ id: string; name: string }> };

  const generalCh = chList.channels.find((c) => c.name === "general")!;
  let engCh = chList.channels.find((c) => c.name === "engineering");
  if (!engCh) {
    engCh = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${aliceWsJwt}` },
        body: JSON.stringify({ name: "engineering", type: "PUBLIC" }),
      })
    ).json()) as { id: string; name: string };
  }
  await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${engCh.id}/join`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bobWsJwt}` },
  });

  // Seed dữ liệu mẫu ban đầu nếu kênh #general chưa có tin
  const existingMsgs = (await (
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${generalCh.id}/messages`, {
      headers: { Authorization: `Bearer ${aliceWsJwt}` },
    })
  ).json()) as { items: Array<{ id: string }> };

  if (existingMsgs.items.length === 0) {
    const rootMsg = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${generalCh.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${aliceWsJwt}` },
        body: JSON.stringify({
          content: "Chào mừng tới NexusHub Demo! @Bob Tran hãy kiểm tra thread kiến trúc bên phải.",
          clientMessageId: crypto.randomUUID(),
          mentionedUserIds: [bobAuth.user.id],
        }),
      })
    ).json()) as { messageId: string };

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${generalCh.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${bobWsJwt}` },
      body: JSON.stringify({
        content: "Đã xem! Hệ thống Outbox Relay + FORCE RLS chạy mượt.",
        clientMessageId: crypto.randomUUID(),
        parentMessageId: rootMsg.messageId,
      }),
    });

    await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${generalCh.id}/messages/${rootMsg.messageId}/reactions`,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${bobWsJwt}` },
        body: JSON.stringify({ emoji: "👍" }),
      },
    );

    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/channels/${engCh.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${aliceWsJwt}` },
      body: JSON.stringify({
        content: "Kênh #engineering đã sẵn sàng — badge unread của Bob sẽ hiển thị số tin mới.",
        clientMessageId: crypto.randomUUID(),
      }),
    });
  }

  console.log(
    JSON.stringify(
      {
        workspaceId: wsId,
        workspaceSlug: "nexushub-demo",
        demoAccounts: [
          { email: aliceEmail, password: demoPass, role: "OWNER" },
          { email: bobEmail, password: demoPass, role: "MEMBER" },
        ],
        channels: [
          { id: generalCh.id, name: generalCh.name },
          { id: engCh.id, name: engCh.name },
        ],
      },
      null,
      2,
    ),
  );

  await apiApp.close();
  await Promise.allSettled([apiRedis.quit(), appPool.end(), authPool.end()]);
}

void main();
