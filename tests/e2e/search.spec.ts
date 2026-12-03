import { expect, test } from "@playwright/test";

test("global search E2E: Cmd+K shortcut, Vietnamese unaccented search, XSS-safe <mark> highlights, keyboard navigation, and immediate zero-leak revocation", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const suffix = `${Date.now().toString(36)}-srch`;
  const uniquePhrase = `QuyTrinhKhoiPhucSaoLuu${Date.now()}`;
  const aliceCtx = await browser.newContext();
  const bobCtx = await browser.newContext();
  const alicePage = await aliceCtx.newPage();
  const bobPage = await bobCtx.newPage();

  try {
    // 1. Alice đăng ký và tạo Workspace
    await alicePage.goto("/register");
    await alicePage.locator("#displayName").fill("Alice Search Owner");
    await alicePage.locator("#email").fill(`alice-search-${suffix}@example.com`);
    await alicePage.locator("#password").fill("alice search strong passphrase");
    await alicePage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces$/);

    await alicePage.locator('input[name="workspaceName"]').fill(`Search WS ${suffix}`);
    await alicePage.getByRole("button", { name: "Tạo mới" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    const wsId = alicePage.url().split("/").pop()!;

    // Gửi tin nhắn ở #general có chứa payload XSS giả lập + cụm tiếng Việt có dấu
    const chatInput = alicePage.locator('input[placeholder*="Nhập tin nhắn"]');
    await chatInput.fill(
      `Hướng dẫn khôi phục dữ liệu khẩn cấp ${uniquePhrase} <img src=x onerror="window.__searchXssTriggered=true">`,
    );
    await alicePage.getByRole("button", { name: "Gửi" }).click();
    await expect(alicePage.getByText(uniquePhrase)).toBeVisible();

    // Tạo kênh PRIVATE mật mà Bob không được vào
    await alicePage.locator('input[name="channelName"]').fill("exec-vault");
    await alicePage.getByLabel("Loại kênh").selectOption("PRIVATE");
    await alicePage.getByRole("button", { name: "Tạo kênh" }).click();
    await alicePage.getByRole("button", { name: /#exec-vault/ }).click();
    await chatInput.fill(`Mật mã két sắt ban giám đốc BimatKetSat${suffix}`);
    await alicePage.getByRole("button", { name: "Gửi" }).click();
    await expect(alicePage.getByText(`BimatKetSat${suffix}`)).toBeVisible();

    // Tạo link mời MEMBER cho Bob
    await alicePage.getByRole("button", { name: "Tạo link mời" }).click();
    const invitePath = (await alicePage.getByTestId("invite-link-output").textContent())!.trim();

    // Tạo trang Wiki xuất bản có tiêu đề tiếng Việt có dấu + chữ Đ
    await alicePage.getByTestId("nav-wiki-link").click();
    await expect(alicePage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki$`));
    await alicePage.getByTestId("new-wiki-space-name").fill("Sổ Tay Kỹ Thuật");
    await alicePage.getByTestId("new-wiki-space-acl").selectOption("WORKSPACE");
    await alicePage.getByTestId("create-wiki-space-btn").click();
    await expect(alicePage.getByTestId("wiki-space-tab-Sổ Tay Kỹ Thuật")).toBeVisible();

    await alicePage
      .getByTestId("new-wiki-page-title")
      .fill(`Định tuyến điều phối cụm máy chủ ${suffix}`);
    await alicePage.getByTestId("new-wiki-page-status").selectOption("PUBLISHED");
    await alicePage.getByTestId("create-wiki-page-btn").click();
    await expect(alicePage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki/[0-9a-f-]+$`));
    const wikiPageId = alicePage.url().split("/").pop()!;

    // 2. Bob đăng ký và tham gia Workspace
    await bobPage.goto("/register");
    await bobPage.locator("#displayName").fill("Bob Search Member");
    await bobPage.locator("#email").fill(`bob-search-${suffix}@example.com`);
    await bobPage.locator("#password").fill("bob search strong passphrase");
    await bobPage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);

    await bobPage.goto(invitePath);
    await bobPage.getByRole("button", { name: "Tham gia Workspace" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);
    await bobPage.getByRole("button", { name: "Mở Workspace" }).first().click();
    await expect(bobPage).toHaveURL(new RegExp(`/workspaces/${wsId}$`));
    await expect(bobPage.getByTestId("global-search-trigger")).toBeVisible();

    // 3. Bob mở hộp tìm kiếm toàn cục bằng phím tắt Control+K, gõ tiếng Việt KHÔNG DẤU + chữ d thường ('dinh tuyen dieu phoi')
    await bobPage.keyboard.press("Control+k");
    const searchModal = bobPage.getByTestId("global-search-modal");
    await expect(searchModal).toBeVisible();

    const searchInput = bobPage.getByTestId("global-search-input");
    await expect(searchInput).toBeFocused();

    // Thử tìm tin nhắn có payload XSS -> kiểm tra có thẻ <mark> sáng từ khoá và KHÔNG thực thi onerror XSS
    await searchInput.fill(`khoi phuc du lieu ${uniquePhrase}`);
    const resultsList = bobPage.getByTestId("global-search-results");
    await expect(resultsList).toBeVisible({ timeout: 10_000 });
    await expect(resultsList.locator("mark").first()).toBeVisible();
    const xssTriggered = await bobPage.evaluate(
      () => (window as unknown as { __searchXssTriggered?: boolean }).__searchXssTriggered ?? false,
    );
    expect(xssTriggered).toBe(false);

    // Kiểm tra Bob KHÔNG tìm thấy tin nhắn trong kênh PRIVATE #exec-vault của Alice
    await searchInput.fill(`BimatKetSat${suffix}`);
    await expect(bobPage.getByTestId("global-search-empty")).toBeVisible({ timeout: 8_000 });

    // Tìm trang Wiki bằng chuỗi không dấu 'dinh tuyen dieu phoi', dùng bàn phím (Enter) để mở thẳng trang Wiki
    await bobPage.getByTestId("global-search-tab-WIKI_PAGE").click();
    await searchInput.fill(`dinh tuyen dieu phoi ${suffix}`);
    await expect(
      bobPage.getByTestId(`global-search-result-WIKI_PAGE-${wikiPageId}`),
    ).toHaveAttribute("data-active", "true", { timeout: 10_000 });
    await bobPage.keyboard.press("Enter");
    await expect(bobPage).toHaveURL(new RegExp(`/workspaces/${wsId}/wiki/${wikiPageId}$`));
    await expect(bobPage.getByTestId("wiki-page-title")).toContainText(
      `Định tuyến điều phối cụm máy chủ ${suffix}`,
    );

    // Bob chuyển về trang danh sách Wiki và mở sẵn hộp tìm kiếm trước khi bị thu hồi quyền
    await bobPage.goto(`/workspaces/${wsId}/wiki`);
    await expect(bobPage.getByTestId("global-search-trigger")).toBeVisible();
    await bobPage.keyboard.press("Control+k");
    await expect(bobPage.getByTestId("global-search-modal")).toBeVisible();

    // 4. Alice thu hồi quyền thành viên của Bob khỏi Workspace -> Bob tìm lại trang/tin công khai trong hộp tìm kiếm KHÔNG còn thấy gì
    const revokeResult = await alicePage.evaluate(async (wsIdInner) => {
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
      const memRes = await fetch(`/api/v1/workspaces/${wsIdInner}/members`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const { members } = (await memRes.json()) as {
        members: Array<{ userId?: string; id?: string; displayName: string }>;
      };
      const bob = members.find((m) => m.displayName === "Bob Search Member");
      const bobId = bob?.userId ?? bob?.id;
      const rev = await fetch(`/api/v1/workspaces/${wsIdInner}/members/${bobId}/revoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({}),
      });
      return rev.status;
    }, wsId);
    expect(revokeResult).toBe(200);

    await bobPage.getByTestId("global-search-tab-ALL").click();
    await bobPage.getByTestId("global-search-input").fill(uniquePhrase);
    await expect(bobPage.getByTestId("global-search-error")).toBeVisible({ timeout: 8_000 });
    await expect(bobPage.locator('[data-search-result-item="true"]')).toHaveCount(0);
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});
