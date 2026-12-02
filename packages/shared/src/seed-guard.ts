/**
 * Bảo vệ tuyệt đối không để script tạo tài khoản demo (`seed:demo`) chạy nhầm
 * trên môi trường production (tạo user với mật khẩu công khai).
 */
export function assertSeedDemoAllowed(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv.slice(2),
): void {
  const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
  if (nodeEnv !== "production") {
    return;
  }

  const hasFlag = argv.includes("--allow-production-demo-seed");
  const hasConfirmEnv = env.ALLOW_DEMO_SEED_IN_PRODUCTION === "YES_CREATE_DEMO_USERS";
  if (!hasFlag || !hasConfirmEnv) {
    throw new Error(
      "REFUSED: Không được chạy seed:demo khi NODE_ENV=production (tránh tạo tài khoản demo công khai). " +
        "Nếu thực sự dùng trên môi trường staging thử nghiệm riêng, cần truyền đồng thời cờ --allow-production-demo-seed và ALLOW_DEMO_SEED_IN_PRODUCTION=YES_CREATE_DEMO_USERS.",
    );
  }
}
