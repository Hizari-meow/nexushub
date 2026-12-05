const KNOWN_WEAK_SECRET_SUBSTRINGS = [
  "nexushub_dev_",
  "nexushub_meili_dev_key",
  "meili_dev_",
  "app_rls_dev_pass",
  "auth_lookup_dev_pass",
  "worker_sys_dev_pass",
  "search_idx_dev_pass",
  "nexushub_schema_dev_pass",
  "nexushub_owner_dev_pass",
  "changeme",
  "replace_with",
  "replace-with",
  "your_secret",
  "your-secret",
  "example_secret",
  "secret_here",
];

export type ServiceSecurityProfile = "api" | "gateway" | "worker" | "migrate" | "meili-bootstrap";

export type EnvMap = Record<string, string | undefined>;

export function isLocalDevOrTestEnv(env: EnvMap = process.env): boolean {
  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  return nodeEnv === "development" || nodeEnv === "test";
}

export function isWeakOrPlaceholderSecret(value: string | undefined, minLength = 16): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (trimmed.length < minLength) return true;
  const lower = trimmed.toLowerCase();
  if (KNOWN_WEAK_SECRET_SUBSTRINGS.some((needle) => lower.includes(needle))) {
    return true;
  }
  if (/^<.*>$/.test(trimmed) || /^(.)\1+$/.test(trimmed)) {
    return true;
  }
  const uniqueChars = new Set(trimmed).size;
  if (minLength >= 16 && uniqueChars < 6) {
    return true;
  }
  return false;
}

function assertStrongEnvSecret(
  env: EnvMap,
  name: string,
  minLength: number,
  urlFallbackKey?: string,
): void {
  const direct = env[name];
  if (direct !== undefined && direct !== "") {
    if (isWeakOrPlaceholderSecret(direct, minLength)) {
      throw new Error(
        `SECURITY CONFIG ERROR: ${name} quá yếu, rỗng hoặc dùng giá trị mặc định/mẫu trong NODE_ENV=${env.NODE_ENV ?? "unknown"} (tối thiểu ${minLength} ký tự ngẫu nhiên mạnh).`,
      );
    }
    return;
  }

  if (urlFallbackKey && env[urlFallbackKey]) {
    const urlVal = env[urlFallbackKey]!;
    if (isWeakOrPlaceholderSecret(urlVal, minLength)) {
      throw new Error(
        `SECURITY CONFIG ERROR: ${urlFallbackKey} chứa mật khẩu mặc định/mẫu trong NODE_ENV=${env.NODE_ENV ?? "unknown"}.`,
      );
    }
    return;
  }

  throw new Error(
    `SECURITY CONFIG ERROR: Thiếu biến môi trường bắt buộc ${name} trong NODE_ENV=${env.NODE_ENV ?? "unknown"}.`,
  );
}

/**
 * Kiểm tra cấu hình bí mật và cookie bảo mật bắt buộc trước khi khởi động dịch vụ ngoài dev/test.
 */
export function assertProductionSecurityConfig(
  profile: ServiceSecurityProfile,
  env: EnvMap = process.env,
): void {
  if (isLocalDevOrTestEnv(env)) {
    return;
  }

  if (profile === "api" || profile === "gateway" || profile === "worker") {
    assertStrongEnvSecret(env, "REDIS_PASSWORD", 12, "REDIS_URL");
  }

  if (profile === "api" || profile === "gateway") {
    assertStrongEnvSecret(env, "JWT_SECRET", 32);
    assertStrongEnvSecret(env, "INTERNAL_API_SECRET", 16);
    if ((env.ALLOWED_WS_ORIGINS ?? "").includes("*")) {
      throw new Error(
        "SECURITY CONFIG ERROR: ALLOWED_WS_ORIGINS không được chứa wildcard '*' ngoài dev/test.",
      );
    }
  }

  if (profile === "api") {
    if (env.COOKIE_SECURE === "false") {
      throw new Error(
        "SECURITY CONFIG ERROR: COOKIE_SECURE=false bị cấm ngoài dev/test (cần HTTPS Secure + tiền tố __Host-).",
      );
    }
    assertStrongEnvSecret(env, "PG_APP_PASS", 12, "DATABASE_APP_URL");
    assertStrongEnvSecret(env, "PG_AUTH_PASS", 12, "DATABASE_AUTH_URL");
    assertStrongEnvSecret(env, "MEILI_SEARCH_KEY", 16);
    if (env.MEILI_MASTER_KEY || env.MEILI_INDEXER_KEY) {
      throw new Error(
        "SECURITY CONFIG ERROR: Dịch vụ API chỉ được phép nhận khóa chỉ-tìm MEILI_SEARCH_KEY; cấm truyền MEILI_MASTER_KEY hoặc MEILI_INDEXER_KEY vào API ngoài dev/test.",
      );
    }
    if (
      env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER &&
      env.SEARCH_BENCH_ALLOW_SQL_MODE_HEADER.trim() !== ""
    ) {
      throw new Error(
        "SECURITY CONFIG ERROR: SEARCH_BENCH_ALLOW_SQL_MODE_HEADER chỉ hợp lệ khi NODE_ENV là development/test; cấm đặt ở production.",
      );
    }
  }

  if (profile === "worker") {
    assertStrongEnvSecret(env, "PG_WORKER_PASS", 12, "DATABASE_WORKER_URL");
    assertStrongEnvSecret(env, "PG_SEARCH_INDEXER_PASS", 12, "DATABASE_SEARCH_INDEXER_URL");
    assertStrongEnvSecret(env, "MEILI_INDEXER_KEY", 16);
    if (env.MEILI_MASTER_KEY) {
      throw new Error(
        "SECURITY CONFIG ERROR: Dịch vụ Worker chỉ được phép nhận khóa ghi chỉ mục MEILI_INDEXER_KEY; cấm truyền MEILI_MASTER_KEY vào Worker ngoài dev/test.",
      );
    }
  }

  if (profile === "migrate") {
    assertStrongEnvSecret(env, "PG_SCHEMA_OWNER_PASS", 12, "DATABASE_MIGRATE_URL");
  }

  if (profile === "meili-bootstrap") {
    assertStrongEnvSecret(env, "MEILI_MASTER_KEY", 32);
  }
}

export function resolveStrongJwtSecret(env: EnvMap = process.env): Uint8Array {
  const secret = env.JWT_SECRET;
  if (!isLocalDevOrTestEnv(env)) {
    assertStrongEnvSecret(env, "JWT_SECRET", 32);
    return new TextEncoder().encode(secret!.trim());
  }
  if (secret && secret.length >= 32) {
    return new TextEncoder().encode(secret);
  }
  return new TextEncoder().encode("nexushub_dev_jwt_secret_minimum_32_bytes_key");
}

export function resolveStrongInternalApiSecret(env: EnvMap = process.env): string {
  const secret = env.INTERNAL_API_SECRET;
  if (!isLocalDevOrTestEnv(env)) {
    assertStrongEnvSecret(env, "INTERNAL_API_SECRET", 16);
    return secret!.trim();
  }
  if (secret && secret.length >= 16) {
    return secret;
  }
  return "nexushub_dev_internal_api_secret_key";
}

export function resolveRequiredDbPassword(
  envKey: string,
  devFallback: string,
  urlEnvKey?: string,
  env: EnvMap = process.env,
): string {
  const val = env[envKey];
  if (val && val.length > 0) {
    if (!isLocalDevOrTestEnv(env)) {
      assertStrongEnvSecret(env, envKey, 12, urlEnvKey);
    }
    return val;
  }
  if (urlEnvKey && env[urlEnvKey]) {
    if (!isLocalDevOrTestEnv(env)) {
      assertStrongEnvSecret(env, envKey, 12, urlEnvKey);
    }
    return "";
  }
  if (isLocalDevOrTestEnv(env)) {
    return devFallback;
  }
  throw new Error(`Missing required DB credential ${envKey} outside development/test`);
}
