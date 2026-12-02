import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { clearTimeout, setTimeout } from "node:timers";

/**
 * Smoke test triển khai Production từ phía ngoài Reverse Proxy (Caddy HTTPS/HTTP).
 * Không phụ thuộc gói npm ngoài — chạy trực tiếp bằng Node.js >= 22.
 * Kiểm tra:
 *  1. Header bảo mật trên trang web (CSP frame-ancestors 'none', X-Content-Type-Options, Referrer-Policy, HSTS nếu HTTPS).
 *  2. Chặn tuyệt đối các endpoint nội bộ (/internal/*, /api/v1/internal/*, /metrics) -> 404.
 *  3. /healthz và /readyz -> 200.
 *  4. Luồng đăng ký -> tạo workspace -> kiểm tra cookie __Host- khi HTTPS -> lấy ws-ticket -> kết nối WebSocket /ws/chat nhận ws.ready.
 *
 * Cách chạy:
 *   TARGET_BASE_URL=https://chat.example.com node scripts/smoke-test-prod.mjs
 */

const baseUrl = (process.env.TARGET_BASE_URL ?? "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("Usage: TARGET_BASE_URL=https://your-domain node scripts/smoke-test-prod.mjs");
  process.exit(1);
}

const parsedUrl = new URL(baseUrl);
const origin = parsedUrl.origin;
const isHttps = parsedUrl.protocol === "https:";

function verifyWsChatHandshake(ticket) {
  return new Promise((resolve, reject) => {
    const reqMod = isHttps ? https : http;
    const key = crypto.randomBytes(16).toString("base64");
    const req = reqMod.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
      path: `/ws/chat?ticket=${encodeURIComponent(ticket)}`,
      method: "GET",
      headers: {
        Host: parsedUrl.host,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        Origin: origin,
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error("WebSocket /ws/chat handshake timed out"));
    }, 8000);

    req.on("upgrade", (_res, socket, head) => {
      let buf = Buffer.from(head);
      const tryParseFrames = () => {
        while (buf.length >= 2) {
          const b1 = buf[1] & 0x7f;
          let offset = 2;
          let payloadLen = b1;
          if (b1 === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (b1 === 127) {
            if (buf.length < 10) return;
            payloadLen = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          if (buf.length < offset + payloadLen) return;
          const payload = buf.subarray(offset, offset + payloadLen).toString("utf8");
          buf = buf.subarray(offset + payloadLen);
          const msg = JSON.parse(payload);
          if (msg.type === "ws.ready") {
            clearTimeout(timer);
            socket.end();
            resolve();
            return;
          }
        }
      };

      tryParseFrames();
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        try {
          tryParseFrames();
        } catch (err) {
          clearTimeout(timer);
          socket.destroy();
          reject(err);
        }
      });
      socket.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    req.on("response", (res) => {
      clearTimeout(timer);
      reject(new Error(`Expected 101 Switching Protocols, got HTTP ${res.statusCode}`));
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

async function main() {
  // 1. Web root + security headers
  const webRes = await fetch(`${baseUrl}/login`, { redirect: "manual" });
  assert.ok([200, 307, 308].includes(webRes.status), `Unexpected web status: ${webRes.status}`);
  const csp = webRes.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("frame-ancestors 'none'"), `Missing CSP frame-ancestors: ${csp}`);
  assert.equal(webRes.headers.get("x-content-type-options"), "nosniff");
  assert.ok(webRes.headers.get("referrer-policy"), "Missing Referrer-Policy header");
  if (isHttps) {
    assert.ok(
      (webRes.headers.get("strict-transport-security") ?? "").includes("max-age="),
      "Missing HSTS header on HTTPS response",
    );
  }

  // 2. Internal routes MUST NOT be reachable externally
  for (const blockedPath of [
    "/internal/v1/chat/subscriptions/revalidate",
    "/api/v1/internal/v1/chat/subscriptions/revalidate",
    "/metrics",
  ]) {
    const blockedRes = await fetch(`${baseUrl}${blockedPath}`, { method: "GET" });
    assert.ok(
      blockedRes.status === 404 || blockedRes.status === 403,
      `Security breach: ${blockedPath} returned HTTP ${blockedRes.status}`,
    );
  }

  // 3. Health & readiness
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  const readyRes = await fetch(`${baseUrl}/readyz`);
  assert.equal(readyRes.status, 200);

  // 4. Register + create ephemeral workspace + check cookie attributes + WS /ws/chat handshake
  const suffix = crypto.randomUUID().slice(0, 8);
  const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({
      email: `smoke-${suffix}@example.com`,
      password: `Smoke-${crypto.randomUUID()}-Pass`,
      displayName: `Smoke ${suffix}`,
    }),
  });
  assert.equal(regRes.status, 201, `Register failed: ${regRes.status}`);
  const regJson = await regRes.json();

  if (isHttps) {
    const cookies = regRes.headers.getSetCookie?.() ?? [];
    assert.ok(
      cookies.some(
        (c) =>
          c.startsWith("__Host-nexushub_refresh=") &&
          c.includes("HttpOnly") &&
          c.includes("Secure"),
      ),
      `Expected __Host-nexushub_refresh Secure HttpOnly cookie over HTTPS, got: ${JSON.stringify(cookies)}`,
    );
  }

  const wsCreateRes = await fetch(`${baseUrl}/api/v1/workspaces`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${regJson.accessToken}`,
      Origin: origin,
    },
    body: JSON.stringify({ name: `Smoke WS ${suffix}`, slug: `smoke-ws-${suffix}` }),
  });
  assert.equal(wsCreateRes.status, 201, `Create workspace failed: ${wsCreateRes.status}`);
  const wsCreateJson = await wsCreateRes.json();

  const tkRes = await fetch(`${baseUrl}/api/v1/ws-ticket`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${wsCreateJson.accessToken}`,
      Origin: origin,
    },
  });
  assert.equal(tkRes.status, 200);
  const { ticket } = await tkRes.json();

  await verifyWsChatHandshake(ticket);

  console.log(
    JSON.stringify(
      {
        status: "ok",
        target: baseUrl,
        securityHeaders: "ok",
        internalEndpointsBlocked: true,
        httpsHostCookiesVerified: isHttps,
        wsChatHandshake: "ok",
      },
      null,
      2,
    ),
  );
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
