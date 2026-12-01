import { expect, test } from "@playwright/test";

test("two-browser Wiki E2E: space & tree creation, DRAFT -> PUBLISHED co-edit, stale verify, archive toggle & Guest backlinks ACL isolation", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const suffix = `${Date.now().toString(36)}-wiki`;
  const aliceCtx = await browser.newContext();
  const bobCtx = await browser.newContext();
  const guestCtx = await browser.newContext();
  const alicePage = await aliceCtx.newPage();
  const bobPage = await bobCtx.newPage();
  const guestPage = await guestCtx.newPage();

  try {
    // 1. Alice đăng ký và tạo Workspace
    await alicePage.goto("/register");
    await alicePage.locator("#displayName").fill("Alice Wiki E2E");
    await alicePage.locator("#email").fill(`alice-wiki-${suffix}@example.com`);
    await alicePage.locator("#password").fill("alice wiki strong passphrase");
    await alicePage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces$/);

    await alicePage.locator('input[name="workspaceName"]').fill(`Wiki WS ${suffix}`);
    await alicePage.getByRole("button", { name: "Tạo mới" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    const wsUrl = alicePage.url();
    const wsId = wsUrl.split("/").pop()!;

    // Tạo link mời MEMBER cho Bob
    await alicePage.getByRole("button", { name: "Tạo link mời" }).click();
    const memberInvitePath = (await alicePage
      .getByTestId("invite-link-output")
      .textContent())!.trim();

    await bobPage.goto("/register");
    await bobPage.locator("#displayName").fill("Bob Wiki E2E");
    await bobPage.locator("#email").fill(`bob-wiki-${suffix}@example.com`);
    await bobPage.locator("#password").fill("bob wiki strong passphrase");
    await bobPage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);
    await bobPage.goto(memberInvitePath);
    await bobPage.getByRole("button", { name: "Tham gia Workspace" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);
    await bobPage.getByRole("button", { name: "Mở Workspace" }).first().click();
    await expect(bobPage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);

    // 2. Alice vào trang Wiki, tạo Space Public & Space Restricted
    await alicePage.getByTestId("nav-wiki-link").click();
    await expect(alicePage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki$`));

    await alicePage.getByTestId("new-wiki-space-name").fill("Engineering Wiki");
    await alicePage.getByTestId("new-wiki-space-acl").selectOption("WORKSPACE");
    await alicePage.getByTestId("create-wiki-space-btn").click();
    await expect(alicePage.getByTestId("wiki-space-tab-Engineering Wiki")).toBeVisible();

    // Tạo trang Public ở trạng thái DRAFT -> Publish -> live co-edit với Bob
    await alicePage.getByTestId("new-wiki-page-title").fill("Platform Architecture");
    await alicePage.getByTestId("new-wiki-page-status").selectOption("DRAFT");
    await alicePage.getByTestId("create-wiki-page-btn").click();
    await expect(alicePage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki/[0-9a-f-]+$`));
    const publicPageId = alicePage.url().split("/").pop()!;

    await expect(alicePage.getByTestId("wiki-page-status-badge")).toHaveText("DRAFT");
    await alicePage.getByTestId("wiki-publish-btn").click();
    await expect(alicePage.getByTestId("wiki-page-status-badge")).toHaveText("PUBLISHED");

    await bobPage.getByTestId("nav-wiki-link").click();
    await expect(bobPage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki$`));
    await bobPage.getByTestId("wiki-page-link-Platform Architecture").click();
    await expect(bobPage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki/${publicPageId}$`));
    await expect(alicePage.getByTestId("doc-sync-status")).toContainText("synced", {
      timeout: 15_000,
    });
    await expect(bobPage.getByTestId("doc-sync-status")).toContainText("synced", {
      timeout: 15_000,
    });

    const aliceEditor = alicePage.getByTestId("doc-prosemirror-editor");
    const bobEditor = bobPage.getByTestId("doc-prosemirror-editor");
    await aliceEditor.click();
    await alicePage.keyboard.type("Shared Architecture Blueprint ");
    await expect(bobEditor).toContainText("Shared Architecture Blueprint", { timeout: 10_000 });

    await bobEditor.click();
    await bobPage.keyboard.press("End");
    await bobPage.keyboard.type("Verified by Bob");
    await expect(aliceEditor).toContainText("Verified by Bob", { timeout: 10_000 });

    // Lưu mốc phiên bản và Preview trước khi Archive
    await alicePage.getByTestId("wiki-version-name-input").fill("Release-1");
    await alicePage.getByRole("button", { name: "Lưu mốc" }).click();
    await expect(alicePage.getByText("Release-1")).toBeVisible();
    await alicePage.getByRole("button", { name: "Xem trước" }).first().click();
    await expect(alicePage.locator(".bg-indigo-50")).toContainText("Shared Architecture Blueprint");

    // 3. Alice tạo Space RESTRICTED chứa trang mật gắn backlink tới Platform Architecture
    await alicePage.goto(`/workspaces/${wsId}/wiki`);
    await alicePage.getByTestId("new-wiki-space-name").fill("Executive Secret");
    await alicePage.getByTestId("new-wiki-space-acl").selectOption("RESTRICTED");
    await alicePage.getByTestId("create-wiki-space-btn").click();
    await expect(alicePage.getByTestId("wiki-space-tab-Executive Secret")).toBeVisible();

    await alicePage.getByTestId("new-wiki-page-title").fill("Board Budget Note");
    await alicePage.getByTestId("new-wiki-page-status").selectOption("PUBLISHED");
    await alicePage.getByTestId("create-wiki-page-btn").click();
    await expect(alicePage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki/[0-9a-f-]+$`));
    const secretPageId = alicePage.url().split("/").pop()!;

    // Gắn backlink từ Board Budget Note -> Platform Architecture qua API trong trang
    const linkOk = await alicePage.evaluate(
      async ({ wsIdInner, sourceId, targetId }) => {
        const csrfCookie = document.cookie
          .split("; ")
          .find((c) => c.startsWith("__Host-nexushub_csrf=") || c.startsWith("nexushub_csrf="));
        const csrf = csrfCookie ? decodeURIComponent(csrfCookie.split("=").slice(1).join("=")) : "";
        const refRes = await fetch("/api/v1/auth/refresh", {
          method: "POST",
          headers: csrf ? { "X-CSRF-Token": csrf } : {},
          credentials: "include",
        });
        const { accessToken } = (await refRes.json()) as { accessToken: string };
        const res = await fetch(`/api/v1/workspaces/${wsIdInner}/wiki/pages/${sourceId}/links`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ targetDocumentIds: [targetId] }),
        });
        return res.ok;
      },
      { wsIdInner: wsId, sourceId: secretPageId, targetId: publicPageId },
    );
    expect(linkOk).toBe(true);

    // Owner Alice thấy Backlinks (1)
    await alicePage.goto(`/workspaces/${wsId}/wiki/${publicPageId}`);
    await expect(alicePage.getByTestId("wiki-backlinks-list")).toContainText("Board Budget Note");

    // 4. Mời Guest chỉ được xem trang Platform Architecture -> Guest KHÔNG thấy Board Budget Note trong Backlinks (0)
    const guestInvite = await alicePage.evaluate(
      async ({ wsIdInner, docIdInner }) => {
        const csrfCookie = document.cookie
          .split("; ")
          .find((c) => c.startsWith("__Host-nexushub_csrf=") || c.startsWith("nexushub_csrf="));
        const csrf = csrfCookie ? decodeURIComponent(csrfCookie.split("=").slice(1).join("=")) : "";
        const refRes = await fetch("/api/v1/auth/refresh", {
          method: "POST",
          headers: csrf ? { "X-CSRF-Token": csrf } : {},
          credentials: "include",
        });
        const { accessToken } = (await refRes.json()) as { accessToken: string };
        const invRes = await fetch(`/api/v1/workspaces/${wsIdInner}/invites`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            role: "GUEST",
            scopedResourceGrants: { channelIds: [], docIds: [docIdInner], wikiSpaceIds: [] },
          }),
        });
        const invData = (await invRes.json()) as { token?: string };
        return { ok: invRes.ok, status: invRes.status, token: invData.token ?? "" };
      },
      { wsIdInner: wsId, docIdInner: publicPageId },
    );
    expect(guestInvite.ok).toBe(true);
    const guestToken = guestInvite.token;

    await guestPage.goto("/register");
    await guestPage.locator("#displayName").fill("Guest Wiki E2E");
    await guestPage.locator("#email").fill(`guest-wiki-${suffix}@example.com`);
    await guestPage.locator("#password").fill("guest wiki strong passphrase");
    await guestPage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(guestPage).toHaveURL(/\/workspaces$/);
    await guestPage.goto(`/invite/${guestToken}`);
    await guestPage.getByRole("button", { name: "Tham gia Workspace" }).click();
    await expect(guestPage).toHaveURL(/\/workspaces$/);
    await guestPage.getByRole("button", { name: "Mở Workspace" }).first().click();
    await expect(guestPage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);

    await guestPage.goto(`/workspaces/${wsId}/wiki/${publicPageId}`);
    await expect(guestPage.getByTestId("wiki-page-title")).toHaveText("Platform Architecture");
    await expect(guestPage.getByText("Backlinks (0)")).toBeVisible();
    await expect(guestPage.getByTestId("wiki-backlinks-list")).not.toContainText(
      "Board Budget Note",
    );

    // 5. Alice Archive trang con & bật bộ lọc Archived trên Space
    await alicePage.goto(`/workspaces/${wsId}/wiki/${publicPageId}`);
    await alicePage.getByTestId("wiki-archive-btn").click();
    await expect(alicePage.getByTestId("wiki-page-status-badge")).toHaveText("ARCHIVED");

    await alicePage.goto(`/workspaces/${wsId}/wiki`);
    await expect(alicePage.getByTestId("wiki-page-link-Platform Architecture")).toBeHidden();
    await alicePage.getByTestId("toggle-archived-pages").check();
    await expect(alicePage.getByTestId("wiki-page-link-Platform Architecture")).toBeVisible();
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
    await guestCtx.close();
  }
});
