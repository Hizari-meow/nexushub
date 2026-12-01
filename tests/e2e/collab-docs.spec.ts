import { expect, test } from "@playwright/test";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import { WsClient } from "@nexushub/gateway";

test("two-browser collaborative TipTap editing, awareness, offline y-indexeddb merge, live downgrade, versions & XSS/CSP defense", async ({
  browser,
}) => {
  const uniqueSuffix = `${Date.now().toString(36)}-doc`;
  const aliceCtx = await browser.newContext();
  const bobCtx = await browser.newContext();
  const alicePage = await aliceCtx.newPage();
  const bobPage = await bobCtx.newPage();

  const cspErrors: string[] = [];
  alicePage.on("pageerror", (err) => cspErrors.push(err.message));
  bobPage.on("pageerror", (err) => cspErrors.push(err.message));

  try {
    // 1. Alice đăng ký, tạo workspace và tạo tài liệu mới
    await alicePage.goto("/register");
    await alicePage.locator("#displayName").fill("Alice Doc E2E");
    await alicePage.locator("#email").fill(`alice-doc-${uniqueSuffix}@example.com`);
    await alicePage.locator("#password").fill("alice doc strong passphrase");
    await alicePage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces$/);

    await alicePage.locator('input[name="workspaceName"]').fill(`Docs WS ${uniqueSuffix}`);
    await alicePage.getByRole("button", { name: "Tạo mới" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(alicePage.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    // Tạo link mời MEMBER trước khi rời trang workspace
    await alicePage.getByRole("button", { name: "Tạo link mời" }).click();
    const invitePath = (await alicePage.getByTestId("invite-link-output").textContent())!.trim();

    // 2. Bob đăng ký, tham gia workspace qua link mời
    await bobPage.goto("/register");
    await bobPage.locator("#displayName").fill("Bob Doc E2E");
    await bobPage.locator("#email").fill(`bob-doc-${uniqueSuffix}@example.com`);
    await bobPage.locator("#password").fill("bob doc strong passphrase");
    await bobPage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);

    await bobPage.goto(invitePath);
    await bobPage.getByRole("button", { name: "Tham gia Workspace" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);
    await bobPage.getByRole("button", { name: "Mở Workspace" }).first().click();
    await expect(bobPage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);

    // 3. Alice tạo Doc "Spec E2E" và kiểm tra header Content-Security-Policy chặt
    const docTitle = `Spec E2E ${uniqueSuffix}`;
    await alicePage.getByTestId("new-doc-title-input").fill(docTitle);
    await alicePage.getByTestId("create-doc-btn").click();
    await expect(alicePage).toHaveURL(/\/workspaces\/[0-9a-f-]+\/docs\/[0-9a-f-]+$/);
    await expect(alicePage.getByTestId("doc-sync-status")).toContainText("synced", {
      timeout: 15_000,
    });

    const docUrl = alicePage.url();
    const cspProbe = await alicePage.request.get(docUrl);
    const cspHeader = cspProbe.headers()["content-security-policy"] ?? "";
    expect(cspHeader).toContain("object-src 'none'");
    expect(cspHeader).toContain("frame-ancestors 'none'");

    // Bob mở cùng tài liệu từ sidebar workspace
    await bobPage.reload();
    await bobPage.getByRole("link", { name: new RegExp(docTitle) }).click();
    await expect(bobPage).toHaveURL(/\/workspaces\/[0-9a-f-]+\/docs\/[0-9a-f-]+$/);
    await expect(bobPage.getByTestId("doc-sync-status")).toContainText("synced", {
      timeout: 15_000,
    });

    // 4. Kiểm tra Awareness presence thấy tên người cộng tác kia
    await expect(alicePage.getByTestId("doc-presence-list")).toContainText("Bob Doc E2E", {
      timeout: 10_000,
    });
    await expect(bobPage.getByTestId("doc-presence-list")).toContainText("Alice Doc E2E", {
      timeout: 10_000,
    });

    // 5. Đồng thời soạn thảo & hội tụ thời gian thực
    const aliceEditor = alicePage.getByTestId("doc-prosemirror-editor");
    const bobEditor = bobPage.getByTestId("doc-prosemirror-editor");

    await aliceEditor.click();
    await alicePage.keyboard.type("AliceHello ");
    await expect(bobEditor).toContainText("AliceHello", { timeout: 10_000 });

    await bobEditor.click();
    await bobPage.keyboard.press("End");
    await bobPage.keyboard.type("BobHello ");
    await expect(aliceEditor).toContainText("BobHello", { timeout: 10_000 });

    // Lưu Named Version "V1" trước khi test XSS
    await alicePage.getByTestId("version-name-input").fill("V1");
    await alicePage.getByTestId("create-version-btn").click();
    await expect(alicePage.getByTestId("versions-list")).toContainText("V1", { timeout: 10_000 });

    // 6. Chế độ offline (y-indexeddb) -> online tự hợp nhất không mất chữ
    await bobCtx.setOffline(true);
    await expect(bobPage.getByTestId("doc-sync-status")).toContainText("offline", {
      timeout: 10_000,
    });

    await bobEditor.click();
    await bobPage.keyboard.type("BobOfflineNote ");
    await aliceEditor.click();
    await alicePage.keyboard.type("AliceOnlineNote ");

    await bobCtx.setOffline(false);
    await expect(bobPage.getByTestId("doc-sync-status")).toContainText("synced", {
      timeout: 15_000,
    });
    await expect(aliceEditor).toContainText("BobOfflineNote", { timeout: 15_000 });
    await expect(bobEditor).toContainText("AliceOnlineNote", { timeout: 15_000 });

    // 7. Chống XSS: từ chối javascript: URI & loại bỏ payload HTML độc hại khi paste
    await alicePage.getByTestId("doc-link-input").fill("javascript:alert(1)");
    await alicePage.getByTestId("doc-insert-link-btn").click();
    await expect(alicePage.getByTestId("doc-link-error")).toBeVisible();

    await aliceEditor.evaluate((el) => {
      const dt = new window.DataTransfer();
      dt.setData(
        "text/html",
        '<p><img src="x" onerror="window.__xss=1"><svg onload="window.__xss=2"><script>window.__xss=3</script>CleanPasteToken</p>',
      );
      el.dispatchEvent(
        new window.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    });
    await expect(aliceEditor).toContainText("CleanPasteToken", { timeout: 5_000 });
    const xssCheck = await alicePage.evaluate(() => ({
      flag: (window as unknown as { __xss?: unknown }).__xss ?? null,
      scripts: document.querySelectorAll('[data-testid="doc-prosemirror-editor"] script').length,
      svgs: document.querySelectorAll('[data-testid="doc-prosemirror-editor"] svg').length,
      imgs: document.querySelectorAll(
        '[data-testid="doc-prosemirror-editor"] img:not(.ProseMirror-separator)',
      ).length,
      eventAttrs: document.querySelectorAll(
        '[data-testid="doc-prosemirror-editor"] [onerror], [data-testid="doc-prosemirror-editor"] [onload]',
      ).length,
      badLinks: document.querySelectorAll(
        '[data-testid="doc-prosemirror-editor"] a[href^="javascript:"]',
      ).length,
    }));
    expect(xssCheck).toEqual({
      flag: null,
      scripts: 0,
      svgs: 0,
      imgs: 0,
      eventAttrs: 0,
      badLinks: 0,
    });

    // 8. Khôi phục Named Version "V1" -> xoá bỏ CleanPasteToken theo CRDT mới, không mất lịch sử
    await alicePage.getByTestId("restore-version-V1").click();
    await expect(aliceEditor).not.toContainText("CleanPasteToken", { timeout: 10_000 });
    await expect(bobEditor).not.toContainText("CleanPasteToken", { timeout: 10_000 });

    // 9. Hạ quyền Bob trực tiếp từ EDITOR -> VIEWER -> Bob khoá soạn thảo trong <= 2s
    const bobOptionValue = await alicePage
      .locator('[data-testid="acl-user-select"] option', { hasText: "Bob Doc E2E" })
      .getAttribute("value");
    expect(bobOptionValue).toBeTruthy();
    await alicePage.getByTestId("acl-user-select").selectOption(bobOptionValue!);
    await alicePage.getByTestId("acl-role-select").selectOption("VIEWER");
    await alicePage.getByTestId("acl-save-btn").click();

    await expect(bobPage.getByTestId("doc-readonly-banner")).toBeVisible({ timeout: 5_000 });
    await expect(bobPage.getByTestId("doc-role-badge")).toContainText("VIEWER");
    await expect(bobEditor).toHaveAttribute("contenteditable", "false");

    // 10. Raw Yjs CRDT XSS client bị Gateway chặn & DOM trình duyệt không có link/thuộc tính nguy hiểm
    const cfg = (await (await alicePage.request.get("/api/runtime-config")).json()) as {
      wsUrl: string;
    };
    const docId = docUrl.split("/").pop()!;
    const rogueStatus = await alicePage.evaluate(
      async ({ wsUrl, id }) => {
        const csrfCookie = document.cookie
          .split("; ")
          .find((r) => r.startsWith("__Host-nexushub_csrf=") || r.startsWith("nexushub_csrf="));
        const csrfVal = csrfCookie
          ? decodeURIComponent(csrfCookie.split("=").slice(1).join("="))
          : "";
        const refRes = await fetch("/api/v1/auth/refresh", {
          method: "POST",
          headers: csrfVal ? { "X-CSRF-Token": csrfVal } : {},
          credentials: "include",
        });
        const { accessToken } = (await refRes.json()) as { accessToken?: string };
        const tkRes = await fetch("/api/v1/ws-ticket", {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken ?? ""}` },
        });
        const { ticket } = (await tkRes.json()) as { ticket: string };
        return { wsUrl, docId: id, ticket };
      },
      { wsUrl: cfg.wsUrl, id: docId },
    );

    const rogueWsCloseCode = await new Promise<number>((resolve, reject) => {
      const originUrl = new URL(docUrl).origin;
      const sock = new WsClient(
        `${rogueStatus.wsUrl}/ws/docs/${rogueStatus.docId}?ticket=${encodeURIComponent(rogueStatus.ticket)}`,
        { headers: { Origin: originUrl } },
      );
      sock.on("error", reject);
      sock.on("close", (code) => resolve(code));
      sock.on("open", () => {
        const xd = new Y.Doc();
        const frag = xd.getXmlFragment("default");
        const p = new Y.XmlElement("paragraph");
        const t = new Y.XmlText();
        t.insert(0, "EvilLink", { link: { href: "javascript:window.__crdtXss=1" } });
        p.insert(0, [t]);
        frag.insert(0, [p]);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(xd));
        sock.send(encoding.toUint8Array(enc));
      });
    });
    expect(rogueWsCloseCode).toBe(4003);

    const bobDomAudit = await bobPage.evaluate(() => ({
      xssFlag: (window as unknown as { __crdtXss?: unknown }).__crdtXss ?? null,
      evilTextPresent: document.body.innerText.includes("EvilLink"),
      unsafeLinks: document.querySelectorAll(
        '[data-testid="doc-prosemirror-editor"] a[href^="javascript:"], [data-testid="doc-prosemirror-editor"] a[href^="data:"]',
      ).length,
    }));
    expect(bobDomAudit).toEqual({ xssFlag: null, evilTextPresent: false, unsafeLinks: 0 });

    expect(cspErrors).toEqual([]);
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});
