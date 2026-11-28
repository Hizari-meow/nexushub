import { expect, test } from "@playwright/test";

test("register -> create workspace -> logout -> login -> open workspace", async ({ page }) => {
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
  await expect(page.getByText("Workspace · OWNER")).toBeVisible();
  await expect(page.getByText("#general")).toBeVisible();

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
  await expect(page.getByText("#general")).toBeVisible();
});
