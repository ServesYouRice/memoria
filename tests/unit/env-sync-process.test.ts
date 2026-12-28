import { afterEach, describe, expect, it, vi } from "vitest";

/** Everything the sync process is given in docker-compose.yml. */
const syncEnv: Record<string, string> = {
  NODE_ENV: "production",
  MEMORIA_SKIP_ENV_FILE_LOAD: "true",
  MEMORIA_BUILD_PHASE: "",
  DATABASE_URL:
    "postgresql://memoria:strong-db-password@localhost:5432/memoria",
  REDIS_URL: "redis://redis.memoria.example:6379",
  AUTH_URL: "https://memoria.example",
  AUTH_SECRET: "auth-secret-prod-0123456789abcdefghijk",
};
const notForSync = [
  "APP_BOOTSTRAP_TOKEN",
  "INTERNAL_OPERATIONS_TOKEN",
  "MODEL_CREDENTIAL_ENCRYPTION_KEY",
  "EMAIL_PROVIDER",
  "EMAIL_FROM",
  "UPLOAD_STORAGE",
  "UPLOAD_LOCAL_DIR",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
];

async function loadEnv(
  role: "full" | "sync",
  overrides: Record<string, string> = {},
) {
  vi.resetModules();
  for (const name of notForSync) vi.stubEnv(name, "");
  // A setting with a default does not accept an empty value.
  vi.stubEnv("EMAIL_PROVIDER", undefined);
  vi.stubEnv("UPLOAD_STORAGE", undefined);
  for (const [key, value] of Object.entries({ ...syncEnv, ...overrides })) {
    vi.stubEnv(key, value);
  }
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map(String).join(" "));
  });
  if (role === "sync") await import("@/lib/process-role-sync");
  try {
    await import("@/lib/env");
    return { ok: true, output: errors.join("\n") };
  } catch {
    return { ok: false, output: errors.join("\n") };
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the start-up check of the sync process", () => {
  it("starts with only the database, Redis and auth settings", async () => {
    expect(await loadEnv("sync")).toEqual({ ok: true, output: "" });
  });

  it("starts when shared settings name a service whose secret it lacks", async () => {
    const result = await loadEnv("sync", {
      UPLOAD_STORAGE: "s3",
      EMAIL_PROVIDER: "smtp",
      OIDC_ISSUER: "https://login.memoria.example",
    });
    expect(result).toEqual({ ok: true, output: "" });
  });

  it.each([
    ["REDIS_URL", { REDIS_URL: "" }],
    ["AUTH_SECRET", { AUTH_SECRET: "too-short" }],
    ["AUTH_SECRET", { AUTH_SECRET: "replace-me-0123456789abcdefghijklmnop" }],
    ["DATABASE_URL", { DATABASE_URL: "" }],
  ])("still refuses a bad %s", async (name, overrides) => {
    const result = await loadEnv("sync", overrides);
    expect(result.ok).toBe(false);
    expect(result.output).toContain(name);
  });

  it("asks every other process for all of them", async () => {
    const result = await loadEnv("full");
    expect(result.ok).toBe(false);
    for (const name of [
      "APP_BOOTSTRAP_TOKEN",
      "INTERNAL_OPERATIONS_TOKEN",
      "MODEL_CREDENTIAL_ENCRYPTION_KEY",
      "EMAIL_PROVIDER",
      "UPLOAD_STORAGE",
    ]) {
      expect(result.output).toContain(name);
    }
  });
});
