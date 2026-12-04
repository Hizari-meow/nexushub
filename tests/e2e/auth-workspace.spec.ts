import { expect, test } from "@playwright/test";

test("register -> create workspace -> logout -> login -> open workspace + reload memory auth", async ({
  page,
}) => {
  const uniqueSuffix = Date.now().toString(36);
  const email = `e2e-${uniqueSuffix}@example.com`;
  const passphrase = "correct horse battery staple";
  const workspaceName = `Acme E2E ${uniqueSuffix}`;

  // 1. Đăng ký tài khoản mới
  await page.goto("/register");
  await page.locator("#displayName").fill("E2E Owner");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(passphrase);
  await page.getByRole("button", { name: "Đăng ký" }).click();

  // 2. Tạo workspace từ trang Workspace Picker
  await expect(page).toHaveURL(/\/workspaces$/);
  await page.locator('input[name="workspaceName"]').fill(workspaceName);
  await page.getByRole("button", { name: "Tạo mới" }).click();

  // 3. Thấy trang Workspace đã tạo + kênh #general mặc định
  await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: workspaceName })).toBeVisible();
  await expect(page.getByRole("heading", { name: "#general" })).toBeVisible();

  // 4. Đăng xuất và đăng nhập lại bằng đúng thông tin vừa tạo
  await page.getByRole("button", { name: "Đăng xuất" }).click();
  await expect(page).toHaveURL(/\/login$/);

  await page.locator("#email").fill(email);
  await page.locator("#password").fill(passphrase);
  await page.getByRole("button", { name: "Đăng nhập" }).click();

  // 5. Chọn lại Workspace từ Workspace Picker và xác nhận vào đúng trang Workspace
  await expect(page).toHaveURL(/\/workspaces$/);
  await expect(page.getByText(workspaceName)).toBeVisible();
  await page.getByRole("button", { name: "Mở Workspace" }).first().click();

  await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: workspaceName })).toBeVisible();
  await expect(page.getByRole("heading", { name: "#general" })).toBeVisible();

  // 6. Tải lại trang vẫn đăng nhập được nhờ silent refresh cookie HttpOnly, và KHÔNG có token trong Web Storage
  await page.reload();
  await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: workspaceName })).toBeVisible();
  await expect(page.getByRole("heading", { name: "#general" })).toBeVisible();

  const storageAudit = await page.evaluate(() => ({
    localStorageKeys: Object.keys(window.localStorage),
    sessionStorageKeys: Object.keys(window.sessionStorage),
  }));
  expect(storageAudit.localStorageKeys).toEqual([]);
  expect(storageAudit.sessionStorageKeys).toEqual([]);
});

test("two users realtime chat with simulated network drop, retry, and gap catch-up", async ({
  browser,
}) => {
  const uniqueSuffix = `${Date.now().toString(36)}-chat`;
  const aliceCtx = await browser.newContext();
  const bobCtx = await browser.newContext();
  const alicePage = await aliceCtx.newPage();
  const bobPage = await bobCtx.newPage();

  try {
    // 1. Alice đăng ký, tạo workspace và lấy link mời MEMBER
    await alicePage.goto("/register");
    await alicePage.locator("#displayName").fill("Alice E2E");
    await alicePage.locator("#email").fill(`alice-${uniqueSuffix}@example.com`);
    await alicePage.locator("#password").fill("alice secure passphrase");
    await alicePage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces$/);

    await alicePage.locator('input[name="workspaceName"]').fill(`Chat Room ${uniqueSuffix}`);
    await alicePage.getByRole("button", { name: "Tạo mới" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(alicePage.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    await alicePage.getByRole("button", { name: "Tạo link mời" }).click();
    const invitePath = (await alicePage.getByTestId("invite-link-output").textContent())!.trim();

    // 2. Bob đăng ký, nhận lời mời và vào cùng workspace -> #general
    await bobPage.goto("/register");
    await bobPage.locator("#displayName").fill("Bob E2E");
    await bobPage.locator("#email").fill(`bob-${uniqueSuffix}@example.com`);
    await bobPage.locator("#password").fill("bob secure passphrase");
    await bobPage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);

    await bobPage.goto(invitePath);
    await bobPage.getByRole("button", { name: "Tham gia Workspace" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);
    await bobPage.getByRole("button", { name: "Mở Workspace" }).first().click();
    await expect(bobPage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(bobPage.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    // 3. Alice gửi tin realtime -> Bob nhận ngay lập tức (#1)
    await alicePage.locator('input[name="chatMessage"]').fill("Xin chào Bob 1");
    await alicePage.getByRole("button", { name: "Gửi" }).click();
    await expect(alicePage.getByTestId("chat-message-list")).toContainText("Xin chào Bob 1");
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("Xin chào Bob 1");

    // 4. Giả lập rớt mạng hoàn toàn ở phía Bob -> WS ngắt
    await bobCtx.setOffline(true);
    await expect(bobPage.getByText("WS: disconnected")).toBeVisible({ timeout: 15_000 });

    // Trong lúc Bob mất mạng, Alice gửi thêm 2 tin (#2, #3)
    await alicePage.locator('input[name="chatMessage"]').fill("Tin lúc mất mạng 2");
    await alicePage.getByRole("button", { name: "Gửi" }).click();
    await expect(alicePage.getByTestId("chat-message-list")).toContainText("Tin lúc mất mạng 2");

    await alicePage.locator('input[name="chatMessage"]').fill("Tin lúc mất mạng 3");
    await alicePage.getByRole("button", { name: "Gửi" }).click();
    await expect(alicePage.getByTestId("chat-message-list")).toContainText("Tin lúc mất mạng 3");

    // Bob gửi tin khi đang offline -> hiện trạng thái "Lỗi gửi" và nút "Gửi lại"
    await bobPage.locator('input[name="chatMessage"]').fill("Bob gửi lại khi có mạng 4");
    await bobPage.getByRole("button", { name: "Gửi" }).click();
    await expect(bobPage.getByText("Lỗi gửi")).toBeVisible();
    await expect(bobPage.getByRole("button", { name: "Gửi lại" })).toBeVisible();

    // 5. Phục hồi mạng cho Bob -> WS reconnect + tự động bù seq #2, #3; Bob bấm "Gửi lại" -> Alice nhận #4
    await bobCtx.setOffline(false);
    await expect(bobPage.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("Tin lúc mất mạng 2", {
      timeout: 10_000,
    });
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("Tin lúc mất mạng 3", {
      timeout: 10_000,
    });

    await bobPage.getByRole("button", { name: "Gửi lại" }).click();
    await expect(bobPage.getByTestId("chat-message-list")).toContainText(
      "Bob gửi lại khi có mạng 4",
      { timeout: 10_000 },
    );
    await expect(alicePage.getByTestId("chat-message-list")).toContainText(
      "Bob gửi lại khi có mạng 4",
      { timeout: 10_000 },
    );
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});

test("two users realtime edit, delete, thread, reactions, and unread sidebar badge", async ({
  browser,
}) => {
  const uniqueSuffix = `${Date.now().toString(36)}-collab`;
  const aliceCtx = await browser.newContext();
  const bobCtx = await browser.newContext();
  const alicePage = await aliceCtx.newPage();
  const bobPage = await bobCtx.newPage();

  try {
    await alicePage.goto("/register");
    await alicePage.locator("#displayName").fill("Alice Collab");
    await alicePage.locator("#email").fill(`alice-${uniqueSuffix}@example.com`);
    await alicePage.locator("#password").fill("alice collab passphrase");
    await alicePage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces$/);

    await alicePage.locator('input[name="workspaceName"]').fill(`Collab WS ${uniqueSuffix}`);
    await alicePage.getByRole("button", { name: "Tạo mới" }).click();
    await expect(alicePage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(alicePage.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    await alicePage.getByRole("button", { name: "Tạo link mời" }).click();
    const invitePath = (await alicePage.getByTestId("invite-link-output").textContent())!.trim();

    await bobPage.goto("/register");
    await bobPage.locator("#displayName").fill("Bob Collab");
    await bobPage.locator("#email").fill(`bob-${uniqueSuffix}@example.com`);
    await bobPage.locator("#password").fill("bob collab passphrase");
    await bobPage.getByRole("button", { name: "Đăng ký" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);

    await bobPage.goto(invitePath);
    await bobPage.getByRole("button", { name: "Tham gia Workspace" }).click();
    await expect(bobPage).toHaveURL(/\/workspaces$/);
    await bobPage.getByRole("button", { name: "Mở Workspace" }).first().click();
    await expect(bobPage).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(bobPage.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    // 1. Alice tạo kênh #collab-room; Bob bấm tham gia rồi chuyển quay lại #general trước khi Alice nhắn
    await alicePage.locator('input[name="channelName"]').fill("collab-room");
    await alicePage.getByRole("button", { name: "Tạo kênh", exact: true }).click();
    await expect(alicePage.getByRole("heading", { name: "#collab-room" })).toBeVisible({
      timeout: 10_000,
    });

    await expect(bobPage.getByRole("button", { name: "Tham gia" })).toBeVisible({
      timeout: 10_000,
    });
    await bobPage.getByRole("button", { name: "Tham gia" }).click();
    await expect(bobPage.getByRole("heading", { name: "#collab-room" })).toBeVisible();
    // Bob quay lại #general để #collab-room ở trạng thái chưa mở
    await bobPage.getByRole("button", { name: /#general/ }).click();
    await expect(bobPage.getByRole("heading", { name: "#general" })).toBeVisible();

    // 2. Alice gửi 1 tin trong #collab-room -> Sidebar của Bob tự hiện unread badge (1)
    await alicePage.locator('input[name="chatMessage"]').fill("Chào cả nhóm collab v1");
    await alicePage.getByRole("button", { name: "Gửi" }).click();
    await expect(alicePage.getByTestId("chat-message-list")).toContainText(
      "Chào cả nhóm collab v1",
    );
    await expect(bobPage.getByTestId("unread-badge-collab-room")).toHaveText("1", {
      timeout: 12_000,
    });

    // 3. Bob mở #collab-room -> unread badge biến mất, reaction 👍 -> Alice thấy 👍 1
    await bobPage.getByRole("button", { name: /#collab-room/ }).click();
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("Chào cả nhóm collab v1");
    await expect(bobPage.getByTestId("unread-badge-collab-room")).toBeHidden({ timeout: 10_000 });

    await bobPage.getByRole("button", { name: "React 👍 #1" }).click();
    await expect(alicePage.getByTestId("chat-message-list")).toContainText("👍 1", {
      timeout: 10_000,
    });

    // 4. Bob mở Thread và trả lời -> Alice thấy Trả lời (1) & nội dung trong panel thread
    await bobPage.getByRole("button", { name: /Trả lời \(0\)/ }).click();
    await expect(bobPage.getByTestId("thread-panel")).toBeVisible();
    await bobPage.locator('input[name="threadReplyInput"]').fill("Ý kiến trong thread nè");
    await bobPage.getByRole("button", { name: "Gửi trả lời" }).click();
    await expect(bobPage.getByTestId("thread-reply-list")).toContainText("Ý kiến trong thread nè");

    await expect(alicePage.getByRole("button", { name: "Trả lời (1)" })).toBeVisible({
      timeout: 10_000,
    });
    await alicePage.getByRole("button", { name: "Trả lời (1)" }).click();
    await expect(alicePage.getByTestId("thread-reply-list")).toContainText(
      "Ý kiến trong thread nè",
      { timeout: 10_000 },
    );

    // 5. Alice Sửa tin -> Bob thấy nội dung mới + (đã sửa)
    await alicePage.getByRole("button", { name: "Sửa" }).click();
    await alicePage.getByLabel("Sửa nội dung tin nhắn").fill("Chào cả nhóm collab v2");
    await alicePage.getByRole("button", { name: "Lưu" }).click();
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("Chào cả nhóm collab v2", {
      timeout: 10_000,
    });
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("(đã sửa)", {
      timeout: 10_000,
    });

    // 6. Alice Xoá tin -> Bob thấy tombstone "Tin nhắn đã bị xoá"
    await alicePage.getByRole("button", { name: "Xoá" }).click();
    await expect(bobPage.getByTestId("chat-message-list")).toContainText("Tin nhắn đã bị xoá", {
      timeout: 10_000,
    });
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});

test("two tabs sharing the same session concurrently refresh without logging user out and keep zero tokens in Web Storage", async ({
  browser,
}) => {
  const uniqueSuffix = `${Date.now().toString(36)}-twotabs`;
  const email = `twotabs-${uniqueSuffix}@example.com`;
  const passphrase = "two tabs concurrent refresh";
  const workspaceName = `Two Tabs WS ${uniqueSuffix}`;
  const ctx = await browser.newContext();
  const tab1 = await ctx.newPage();

  try {
    await tab1.goto("/register");
    await tab1.locator("#displayName").fill("Two Tabs Owner");
    await tab1.locator("#email").fill(email);
    await tab1.locator("#password").fill(passphrase);
    await tab1.getByRole("button", { name: "Đăng ký" }).click();
    await expect(tab1).toHaveURL(/\/workspaces$/);

    await tab1.locator('input[name="workspaceName"]').fill(workspaceName);
    await tab1.getByRole("button", { name: "Tạo mới" }).click();
    await expect(tab1).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect(tab1.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });
    const wsUrl = tab1.url();

    // Mở Tab 2 dùng CHUNG phiên cookie HttpOnly trong cùng BrowserContext
    const tab2 = await ctx.newPage();
    await tab2.goto(wsUrl);
    await expect(tab2.getByRole("heading", { name: workspaceName })).toBeVisible({
      timeout: 15_000,
    });
    await expect(tab2.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    let refreshRequestCount = 0;
    let refreshFailureCount = 0;
    ctx.on("response", (res) => {
      if (res.url().includes("/api/v1/auth/refresh")) {
        refreshRequestCount += 1;
        if (!res.ok()) {
          refreshFailureCount += 1;
        }
      }
    });

    // Cả hai tab cùng khởi tạo lại phiên đồng thời (inMemoryAccessToken = null -> buộc gọi /auth/refresh gần đồng thời)
    await Promise.all([tab1.reload(), tab2.reload()]);

    await expect(tab1).toHaveURL(wsUrl);
    await expect(tab2).toHaveURL(wsUrl);
    await expect(tab1.getByRole("heading", { name: "#general" })).toBeVisible({ timeout: 15_000 });
    await expect(tab2.getByRole("heading", { name: "#general" })).toBeVisible({ timeout: 15_000 });
    await expect(tab1.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });
    await expect(tab2.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

    // Không được văng (0 response lỗi từ /auth/refresh) và Web Locks + BroadcastChannel chỉ gửi tối đa 1-2 req đều thành công
    expect(refreshFailureCount).toBe(0);
    expect(refreshRequestCount).toBeGreaterThanOrEqual(1);

    // Xác minh phiên cả hai tab vẫn hoạt động bình thường sau refresh đồng thời
    await tab1.locator('input[name="chatMessage"]').fill(`Tin từ Tab 1 ${uniqueSuffix}`);
    await tab1.getByRole("button", { name: "Gửi" }).click();
    await expect(tab2.getByTestId("chat-message-list")).toContainText(
      `Tin từ Tab 1 ${uniqueSuffix}`,
      { timeout: 10_000 },
    );

    await tab2.locator('input[name="chatMessage"]').fill(`Tin từ Tab 2 ${uniqueSuffix}`);
    await tab2.getByRole("button", { name: "Gửi" }).click();
    await expect(tab1.getByTestId("chat-message-list")).toContainText(
      `Tin từ Tab 2 ${uniqueSuffix}`,
      { timeout: 10_000 },
    );

    // Vẫn giữ 0 key trong localStorage/sessionStorage trên cả hai tab (RSK-025)
    const [s1, s2] = await Promise.all([
      tab1.evaluate(() => [window.localStorage.length, window.sessionStorage.length]),
      tab2.evaluate(() => [window.localStorage.length, window.sessionStorage.length]),
    ]);
    expect(s1).toEqual([0, 0]);
    expect(s2).toEqual([0, 0]);
  } finally {
    await ctx.close();
  }
});
