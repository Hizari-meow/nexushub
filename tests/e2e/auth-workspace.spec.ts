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
