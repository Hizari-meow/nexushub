import { expect, test } from "@playwright/test";
import { issueIsolatedWorkspaceAccessToken } from "./helpers/api-token";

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
    const baseOrigin = new URL(alicePage.url()).origin;
    const aliceApiToken = await issueIsolatedWorkspaceAccessToken({
      baseOrigin,
      email: `alice-search-${suffix}@example.com`,
      password: "alice search strong passphrase",
      workspaceId: wsId,
    });
    const memRes = await fetch(`${baseOrigin}/api/v1/workspaces/${wsId}/members`, {
      headers: { Authorization: `Bearer ${aliceApiToken}` },
    });
    const { members } = (await memRes.json()) as {
      members: Array<{ userId?: string; id?: string; displayName: string }>;
    };
    const bob = members.find((m) => m.displayName === "Bob Search Member");
    const bobId = bob?.userId ?? bob?.id;
    const rev = await fetch(`${baseOrigin}/api/v1/workspaces/${wsId}/members/${bobId}/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${aliceApiToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(rev.status).toBe(200);

    await bobPage.getByTestId("global-search-tab-ALL").click();
    await bobPage.getByTestId("global-search-input").fill(uniquePhrase);
    await expect(bobPage.getByTestId("global-search-error")).toBeVisible({ timeout: 8_000 });
    await expect(bobPage.locator('[data-search-result-item="true"]')).toHaveCount(0);
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});

test("GlobalSearchModal debounces fast typing to bounded requests and aborts superseded in-flight requests via AbortController", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const suffix = `${Date.now().toString(36)}-debounce`;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  try {
    await page.goto("/register");
    await page.locator("#displayName").fill("Debounce User");
    await page.locator("#email").fill(`debounce-${suffix}@example.com`);
    await page.locator("#password").fill("debounce strong passphrase");
    await page.getByRole("button", { name: "Đăng ký" }).click();
    await expect(page).toHaveURL(/\/workspaces$/);

    await page.locator('input[name="workspaceName"]').fill(`Debounce WS ${suffix}`);
    await page.getByRole("button", { name: "Tạo mới" }).click();
    await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: "#general" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("global-search-trigger")).toBeVisible();
    const wsId = page.url().split("/").pop()!;

    const requestedQueries: string[] = [];
    const abortedQueries: string[] = [];
    let releaseSlowResolve: (() => void) | null = null;
    const slowRequestStarted = new Promise<void>((resolve) => {
      releaseSlowResolve = resolve;
    });
    let allowSlowFinish!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      allowSlowFinish = resolve;
    });

    page.on("requestfailed", (req) => {
      if (req.url().includes(`/api/v1/workspaces/${wsId}/search?`)) {
        const u = new URL(req.url());
        const qVal = u.searchParams.get("q") ?? "";
        abortedQueries.push(qVal);
      }
    });

    await page.route(`**/api/v1/workspaces/${wsId}/search?*`, async (route) => {
      const url = new URL(route.request().url());
      const q = url.searchParams.get("q") ?? "";
      requestedQueries.push(q);

      if (q === "slowquery") {
        releaseSlowResolve?.();
        await slowGate;
        await route
          .fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              items: [
                {
                  id: "msg_11111111-1111-4111-8111-111111111111",
                  entityId: "11111111-1111-4111-8111-111111111111",
                  kind: "MESSAGE",
                  title: "#general — Stale Slow Query Result",
                  titleSegments: [{ text: "#general — Stale Slow Query Result", match: false }],
                  titleHtml: "#general — Stale Slow Query Result",
                  snippetSegments: [{ text: "Dữ liệu cũ không được hiển thị", match: false }],
                  snippetHtml: "Dữ liệu cũ không được hiển thị",
                  channelId: null,
                  channelName: "general",
                  spaceId: null,
                  spaceName: null,
                  seq: 1,
                  isArchived: false,
                  updatedAt: new Date().toISOString(),
                },
              ],
              nextCursor: null,
              hasMore: false,
            }),
          })
          .catch(() => undefined);
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              id: "msg_22222222-2222-4222-8222-222222222222",
              entityId: "22222222-2222-4222-8222-222222222222",
              kind: "MESSAGE",
              title: `#general — Latest Result (${q})`,
              titleSegments: [{ text: `#general — Latest Result (${q})`, match: false }],
              titleHtml: `#general — Latest Result (${q})`,
              snippetSegments: [{ text: "Chỉ hiển thị truy vấn cuối", match: false }],
              snippetHtml: "Chỉ hiển thị truy vấn cuối",
              channelId: null,
              channelName: "general",
              spaceId: null,
              spaceName: null,
              seq: 2,
              isArchived: false,
              updatedAt: new Date().toISOString(),
            },
          ],
          nextCursor: null,
          hasMore: false,
        }),
      });
    });

    await page.keyboard.press("Control+k");
    await expect(page.getByTestId("global-search-modal")).toBeVisible({ timeout: 5_000 });
    const searchInput = page.getByTestId("global-search-input");
    await expect(searchInput).toBeFocused();

    // 1. Gõ nhanh "golangfast" (8 ký tự liên tiếp cách nhau 25ms < debounce 200ms) -> chỉ gửi đúng 1 request cuối!
    await searchInput.pressSequentially("golangfast", { delay: 25 });
    await expect(page.getByText("#general — Latest Result (golangfast)")).toBeVisible({
      timeout: 5_000,
    });
    expect(requestedQueries).toEqual(["golangfast"]);

    // 2. Gửi truy vấn "slowquery" bị treo chậm trên mạng, trong lúc đang bay người dùng gõ đè "finalquery" ->
    // AbortController phải huỷ request "slowquery" đang treo và UI chỉ hiển thị kết quả của "finalquery" (không dính lỗi / không bị response chậm ghi đè)!
    await searchInput.fill("slowquery");
    await slowRequestStarted;

    await searchInput.fill("finalquery");
    await expect(page.getByText("#general — Latest Result (finalquery)")).toBeVisible({
      timeout: 5_000,
    });
    expect(abortedQueries).toContain("slowquery");

    allowSlowFinish();
    await page.waitForTimeout(250);
    await expect(page.getByText("#general — Latest Result (finalquery)")).toBeVisible();
    await expect(page.getByText("#general — Stale Slow Query Result")).toHaveCount(0);
    await expect(page.getByTestId("global-search-error")).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});
