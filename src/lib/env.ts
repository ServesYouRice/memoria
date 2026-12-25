import { existsSync } from "fs";
import path from "path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { REDIS_KEY_PREFIX_PATTERN } from "./cache/redis-keys";
import { parseTrustedProxyCidrs } from "./network/client-ip";
import { resolveSmtpPassword } from "./email/smtp-password";

const envFilePath = process.env.MEMORIA_ENV_FILE || ".env";
const resolvedEnvPath = path.resolve(process.cwd(), envFilePath);

if (!process.env.MEMORIA_SKIP_ENV_FILE_LOAD) {
  const hasEnvFile = existsSync(resolvedEnvPath);

  if (hasEnvFile) {
    loadDotenv({ path: resolvedEnvPath, quiet: true });
  }
}

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => {
    if (typeof value === "string" && value.trim() === "") {
      return undefined;
    }
    return value;
  }, schema.optional());

const optionalString = emptyToUndefined(z.string());
const optionalUrl = emptyToUndefined(z.string().url());
const optionalEmail = emptyToUndefined(z.string().email());
const optionalInt = emptyToUndefined(z.coerce.number().int());
const optionalPositiveInt = emptyToUndefined(
  z.coerce.number().int().positive(),
);

const rawEnv = {
  ...process.env,
  AUTH_URL: process.env.AUTH_URL ?? process.env.NEXTAUTH_URL,
  AUTH_SECRET: process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET,
  SMTP_PASS: resolveSmtpPassword(process.env),
};

const KNOWN_PLACEHOLDER_REGEX =
  /^(replace-me|replace-with|devpassword|minioadmin)/i;

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    AUTH_URL: z.string().url("AUTH_URL or NEXTAUTH_URL must be a valid URL"),
    AUTH_SECRET: z
      .string()
      .min(32, "AUTH_SECRET or NEXTAUTH_SECRET must be at least 32 characters"),
    NEXTAUTH_URL: optionalUrl,
    NEXTAUTH_SECRET: optionalString,
    REDIS_URL: optionalUrl,
    // Every Redis key and channel lives under this prefix (IMP-073).
    REDIS_KEY_PREFIX: emptyToUndefined(
      z
        .string()
        .regex(
          REDIS_KEY_PREFIX_PATTERN,
          "REDIS_KEY_PREFIX must be 2-64 letters, digits, '_', '.', ':' or '-' and end with ':'.",
        ),
    ),
    LOG_LEVEL: optionalString,
    INTERNAL_OPERATIONS_TOKEN: optionalString,
    MEMORIA_E2E_MODE: z.enum(["true"]).optional(),
    TRUSTED_PROXY_CIDRS: emptyToUndefined(
      z.string().superRefine((value, ctx) => {
        try {
          parseTrustedProxyCidrs(value);
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              error instanceof Error
                ? error.message
                : "Invalid TRUSTED_PROXY_CIDRS",
          });
        }
      }),
    ),
    // Shared by the app server and the realtime process: signs the client
    // address the app server passes on proxied collaboration upgrades.
    COLLABORATION_PROXY_SECRET: emptyToUndefined(
      z
        .string()
        .min(32, "COLLABORATION_PROXY_SECRET must be at least 32 characters"),
    ),
    AUTH_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    // Per-group strict auth budgets; each falls back to the one above.
    AUTH_SIGN_IN_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    AUTH_TWO_FACTOR_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    AUTH_PASSKEY_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    AUTH_REGISTRATION_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    AUTH_PASSWORD_RESET_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    AUTH_EMAIL_VERIFICATION_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    AUTH_ACCOUNT_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    API_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    UPLOAD_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    CANVASES_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    CANVASES_SESSION_IP_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    ITEMS_SESSION_IP_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    CSP_REPORT_RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt,
    REGISTRATION_MODE: z.enum(["open", "invite", "closed"]).default("open"),
    // IMP-099: sign in with an existing OpenID Connect login system. Off
    // unless issuer, client id and secret are all set.
    OIDC_ISSUER: optionalUrl,
    OIDC_CLIENT_ID: optionalString,
    OIDC_CLIENT_SECRET: optionalString,
    OIDC_BUTTON_LABEL: emptyToUndefined(z.string().max(40)),
    FEATURE_BOOKMARK_UNFURLING: z.enum(["true", "false"]).optional(),
    /** Allow people to look saved links up on archive.org (IMP-094). */
    WEB_ARCHIVE_LOOKUP: z.enum(["true", "false"]).optional(),
    /**
     * Keep a picture and a PDF of each saved link (IMP-110). Off unless set;
     * needs the optional `capture` worker (compose profile) to do the work.
     */
    PAGE_CAPTURE: z.enum(["true", "false"]).optional(),
    /**
     * Read YouTube videos' public captions as transcripts (IMP-114, DEC-018).
     * Unofficial: it can stop working at any time. Off unless "true".
     */
    VIDEO_TRANSCRIPT_FETCH: z.enum(["true", "false"]).optional(),
    BOOKMARK_REFRESH_INTERVAL_MS: optionalPositiveInt,
    // DEC-013: the AR canvas layer stays off until the real-device matrix
    // passes. Deployments opt in explicitly.
    NEXT_PUBLIC_ENABLE_AR_CANVAS: z.enum(["true", "false"]).optional(),
    SENTRY_DSN: optionalString,
    // IMP-151: the browser reads these at request time (root layout), so one
    // image serves every environment. Browser Sentry stays off unless set.
    SENTRY_BROWSER_DSN: optionalUrl,
    // IMP-179: browser session replay is its own choice, off unless "true".
    SENTRY_BROWSER_REPLAY: z.enum(["true", "false"]).optional(),
    SENTRY_ENVIRONMENT: optionalString,
    SENTRY_RELEASE: optionalString,
    // IMP-151: OTLP/HTTP traces and metrics; off unless an endpoint is set.
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
    OTEL_SERVICE_NAME: optionalString,
    SENTRY_AUTH_TOKEN: optionalString,
    CRON_SECRET: optionalString,
    /**
     * IMP-145 (handbook OWN-14): "staging" runs with production settings but
     * starts without a mail provider; mail checks then warn instead of fail.
     * Anything else is production.
     */
    /**
     * IMP-146 (handbook ME-08, OWN-07): passkeys are bound to the domain they
     * were made on, so they stay off until the app has its final domain.
     */
    PASSKEYS_ENABLED: z.enum(["true", "false"]).default("true"),
    DEPLOYMENT_STAGE: z.enum(["production", "staging"]).default("production"),
    EMAIL_PROVIDER: z
      .enum(["console", "smtp", "sendgrid", "resend"])
      .default("console"),
    EMAIL_FROM: optionalEmail,
    EMAIL_FROM_NAME: optionalString,
    EMAIL_SENDER_VERIFIED: z.enum(["true", "false"]).optional(),
    EMAIL_DELIVERY_PROBE_TO: optionalEmail,
    SMTP_HOST: optionalString,
    SMTP_PORT: optionalInt,
    SMTP_SECURE: z.enum(["true", "false"]).optional(),
    SMTP_USER: optionalString,
    SMTP_PASS: optionalString,
    SENDGRID_API_KEY: optionalString,
    SENDGRID_API_URL: optionalUrl,
    RESEND_API_KEY: optionalString,
    MODEL_CREDENTIAL_ENCRYPTION_KEY: optionalString,
    // IMP-165: the version new payloads are written with, and earlier keys
    // kept for reading only ("v1:key,v2:key"); see lib/agents/crypto.ts.
    MODEL_CREDENTIAL_ENCRYPTION_KEY_VERSION: emptyToUndefined(
      z.string().regex(/^v[1-9][0-9]{0,3}$/),
    ),
    MODEL_CREDENTIAL_PREVIOUS_KEYS: optionalString,
    UPLOAD_STORAGE: z.enum(["local", "s3"]).default("local"),
    // IMP-100: where local uploads live. Setting it is what allows local
    // uploads in production (the small set-up, one app replica).
    UPLOAD_LOCAL_DIR: emptyToUndefined(
      z
        .string()
        .refine(
          (value) => value.startsWith("/"),
          "UPLOAD_LOCAL_DIR must be an absolute path",
        ),
    ),
    UPLOADS_PUBLIC_URL: optionalUrl,
    // IMP-092: a ready-made Apple Shortcut shared from iCloud, if any.
    IOS_SHORTCUT_URL: emptyToUndefined(
      z
        .string()
        .url()
        .refine(
          (value) => value.startsWith("https://www.icloud.com/shortcuts/"),
          "IOS_SHORTCUT_URL must be an https://www.icloud.com/shortcuts/ link",
        ),
    ),
    UPLOAD_SCAN_URL: optionalUrl,
    UPLOAD_SCAN_REQUIRED: z.enum(["true", "false"]).default("false"),
    UPLOAD_SCAN_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    S3_BUCKET: optionalString,
    S3_REGION: optionalString,
    S3_ENDPOINT: optionalUrl,
    // IMP-152: direct browser uploads (src/lib/uploads/direct-upload-config).
    S3_PUBLIC_ENDPOINT: optionalUrl,
    UPLOAD_DIRECT_UPLOADS: z.enum(["true", "false"]).default("true"),
    UPLOAD_DIRECT_MAX_BYTES: optionalPositiveInt,
    S3_ACCESS_KEY_ID: optionalString,
    S3_SECRET_ACCESS_KEY: optionalString,
    BACKUP_BUCKET: optionalString,
    BACKUP_RETENTION_DAYS: optionalInt,
    BACKUP_MANIFEST_HMAC_KEY: optionalString,
    AI_ACTION_BUDGET_DAILY: optionalPositiveInt,
    AI_ENABLED: z.enum(["true", "false"]).optional(),
    AI_MODEL: optionalString,
    AI_DAILY_TOKEN_BUDGET: optionalPositiveInt,
    AI_DAILY_COST_MICRO_USD: optionalPositiveInt,
    AI_MAX_CONCURRENT_PER_USER: optionalPositiveInt,
    AI_MAX_PROMPT_BYTES: optionalPositiveInt,
    AI_INPUT_COST_MICRO_USD_PER_MILLION: optionalPositiveInt,
    AI_OUTPUT_COST_MICRO_USD_PER_MILLION: optionalPositiveInt,
    ACCOUNT_EXPORT_MAX_INPUT_BYTES: optionalPositiveInt,
    ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES: optionalPositiveInt,
    ACCOUNT_EXPORT_TIMEOUT_MS: optionalPositiveInt,
    // Server-wide fallbacks for built-in AI. A user's provider key saved in
    // Settings (ModelCredential) always wins; OpenAI is tried before Anthropic.
    OPENAI_API_KEY: optionalString,
    ANTHROPIC_API_KEY: optionalString,
    ANTHROPIC_MODEL: optionalString,
    // Self-host only: lets saved OpenAI-compatible base URLs reach private or
    // loopback addresses (e.g. a local Ollama). Off by default (SSRF guard).
    AI_ALLOW_PRIVATE_BASE_URLS: z.enum(["true", "false"]).optional(),
    // Speech model for voice notes (IMP-071); defaults per provider.
    AI_TRANSCRIPTION_MODEL: optionalString,
    APP_BOOTSTRAP_TOKEN: optionalString,
    DATABASE_PASSWORD: optionalString,
    MINIO_ROOT_USER: optionalString,
    MINIO_ROOT_PASSWORD: optionalString,
  })
  .superRefine((data, ctx) => {
    // Single sign-on is all or nothing: a half-set login system is a typo.
    const oidc = [
      ["OIDC_ISSUER", data.OIDC_ISSUER],
      ["OIDC_CLIENT_ID", data.OIDC_CLIENT_ID],
      ["OIDC_CLIENT_SECRET", data.OIDC_CLIENT_SECRET],
    ] as const;
    if (oidc.some(([, value]) => value) && !oidc.every(([, value]) => value)) {
      for (const [name, value] of oidc) {
        if (!value)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `${name} is required when single sign-on is configured (OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET go together).`,
          });
      }
    }

    const validateProductionRuntime =
      data.NODE_ENV === "production" &&
      process.env.MEMORIA_BUILD_PHASE !== "true";

    // Mail is required in production only; staging warns after parsing.
    const requireMail =
      validateProductionRuntime && data.DEPLOYMENT_STAGE !== "staging";

    if (validateProductionRuntime) {
      const securitySecrets = [
        { name: "AUTH_SECRET", val: data.AUTH_SECRET },
        {
          name: "INTERNAL_OPERATIONS_TOKEN",
          val: data.INTERNAL_OPERATIONS_TOKEN,
        },
        { name: "APP_BOOTSTRAP_TOKEN", val: data.APP_BOOTSTRAP_TOKEN },
        {
          name: "MODEL_CREDENTIAL_ENCRYPTION_KEY",
          val: data.MODEL_CREDENTIAL_ENCRYPTION_KEY,
        },
        { name: "CRON_SECRET", val: data.CRON_SECRET },
        {
          name: "BACKUP_MANIFEST_HMAC_KEY",
          val: data.BACKUP_MANIFEST_HMAC_KEY,
        },
      ] as const;

      for (const { name, val } of securitySecrets) {
        if (val && KNOWN_PLACEHOLDER_REGEX.test(val)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `${name} contains a known placeholder. A distinct, randomly generated secret is required in production.`,
          });
        }
      }

      // Storage, database and mail credentials: the placeholders above
      // ('minioadmin', 'devpassword') are the bundled stack's defaults.
      // SMTP_PASS is already resolved from its SMTP_PASSWORD alias.
      const credentials = [
        { name: "S3_ACCESS_KEY_ID", val: data.S3_ACCESS_KEY_ID },
        { name: "S3_SECRET_ACCESS_KEY", val: data.S3_SECRET_ACCESS_KEY },
        { name: "MINIO_ROOT_USER", val: data.MINIO_ROOT_USER },
        { name: "MINIO_ROOT_PASSWORD", val: data.MINIO_ROOT_PASSWORD },
        { name: "DATABASE_PASSWORD", val: data.DATABASE_PASSWORD },
        { name: "SMTP_PASS", val: data.SMTP_PASS },
      ] as const;

      for (const { name, val } of credentials) {
        if (val && KNOWN_PLACEHOLDER_REGEX.test(val)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `${name} contains a known placeholder. Set a distinct credential in production.`,
          });
        }
      }
    }

    if (validateProductionRuntime && !data.REDIS_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["REDIS_URL"],
        message:
          "REDIS_URL is required in production for collaboration, rate limiting, and agent safety.",
      });
    }

    if (
      validateProductionRuntime &&
      data.UPLOAD_STORAGE !== "s3" &&
      !data.UPLOAD_LOCAL_DIR
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["UPLOAD_STORAGE"],
        message:
          "UPLOAD_STORAGE must be set to s3 in production, or to local with UPLOAD_LOCAL_DIR naming a mounted folder (small set-up).",
      });
    }

    if (validateProductionRuntime && !data.APP_BOOTSTRAP_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_BOOTSTRAP_TOKEN"],
        message:
          "APP_BOOTSTRAP_TOKEN is required in production for first-run bootstrap.",
      });
    }

    if (
      validateProductionRuntime &&
      (!data.INTERNAL_OPERATIONS_TOKEN ||
        data.INTERNAL_OPERATIONS_TOKEN.length < 32)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["INTERNAL_OPERATIONS_TOKEN"],
        message:
          "INTERNAL_OPERATIONS_TOKEN of at least 32 characters is required in production.",
      });
    }

    if (
      validateProductionRuntime &&
      (!data.MODEL_CREDENTIAL_ENCRYPTION_KEY ||
        data.MODEL_CREDENTIAL_ENCRYPTION_KEY.length < 32)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MODEL_CREDENTIAL_ENCRYPTION_KEY"],
        message:
          "MODEL_CREDENTIAL_ENCRYPTION_KEY of at least 32 characters is required in production.",
      });
    }

    if (data.MODEL_CREDENTIAL_ENCRYPTION_KEY === data.AUTH_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MODEL_CREDENTIAL_ENCRYPTION_KEY"],
        message:
          "MODEL_CREDENTIAL_ENCRYPTION_KEY must be distinct from AUTH_SECRET.",
      });
    }

    // IMP-165: earlier keys are kept to read existing records; each entry is
    // "<version>:<key>" with a version other than the current one.
    if (data.MODEL_CREDENTIAL_PREVIOUS_KEYS) {
      const current = data.MODEL_CREDENTIAL_ENCRYPTION_KEY_VERSION ?? "v1";
      const seen = new Set<string>();
      for (const entry of data.MODEL_CREDENTIAL_PREVIOUS_KEYS.split(",")) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const separator = trimmed.indexOf(":");
        const version = separator > 0 ? trimmed.slice(0, separator) : "";
        const key = separator > 0 ? trimmed.slice(separator + 1) : "";
        const valid =
          /^v[1-9][0-9]{0,3}$/.test(version) &&
          version !== current &&
          !seen.has(version) &&
          key.length >= (validateProductionRuntime ? 32 : 1);
        seen.add(version);
        if (!valid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["MODEL_CREDENTIAL_PREVIOUS_KEYS"],
            message:
              "MODEL_CREDENTIAL_PREVIOUS_KEYS entries must be distinct <version>:<key> pairs other than the current version, with keys of at least 32 characters in production.",
          });
          break;
        }
      }
    }

    if (
      requireMail &&
      data.EMAIL_PROVIDER !== "sendgrid" &&
      data.EMAIL_PROVIDER !== "resend" &&
      data.EMAIL_PROVIDER !== "smtp"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_PROVIDER"],
        message:
          "EMAIL_PROVIDER must be sendgrid, resend, or smtp in production.",
      });
    }

    if (requireMail && !data.EMAIL_FROM) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_FROM"],
        message: "EMAIL_FROM is required in production.",
      });
    }

    if (
      requireMail &&
      data.MEMORIA_E2E_MODE !== "true" &&
      data.EMAIL_FROM &&
      /@(localhost|[^@]+\.local)$/i.test(data.EMAIL_FROM)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_FROM"],
        message: "EMAIL_FROM must use a verified, publicly routable domain.",
      });
    }

    if (requireMail && data.EMAIL_SENDER_VERIFIED !== "true") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_SENDER_VERIFIED"],
        message:
          "EMAIL_SENDER_VERIFIED=true is required after provider sender/domain verification.",
      });
    }

    if (requireMail && !data.EMAIL_DELIVERY_PROBE_TO) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_DELIVERY_PROBE_TO"],
        message:
          "EMAIL_DELIVERY_PROBE_TO is required for the setup delivery proof.",
      });
    }

    if (data.UPLOAD_STORAGE === "s3") {
      const requiredS3Fields = [
        "S3_BUCKET",
        "S3_REGION",
        "S3_ENDPOINT",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
      ] as const;

      for (const field of requiredS3Fields) {
        if (!data[field]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when UPLOAD_STORAGE=s3.`,
          });
        }
      }
    }

    if (data.EMAIL_PROVIDER === "smtp") {
      const smtpFields = [
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_USER",
        "SMTP_PASS",
      ] as const;
      for (const field of smtpFields) {
        if (!data[field]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when EMAIL_PROVIDER=smtp.`,
          });
        }
      }
    }

    if (data.EMAIL_PROVIDER === "sendgrid" && !data.SENDGRID_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SENDGRID_API_KEY"],
        message: "SENDGRID_API_KEY is required when EMAIL_PROVIDER=sendgrid.",
      });
    }

    if (
      data.SENDGRID_API_URL &&
      data.SENDGRID_API_URL !== "https://api.sendgrid.com/v3/mail/send" &&
      data.MEMORIA_E2E_MODE !== "true"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SENDGRID_API_URL"],
        message:
          "A custom SENDGRID_API_URL is allowed only in the isolated E2E runtime.",
      });
    }

    if (data.EMAIL_PROVIDER === "resend" && !data.RESEND_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["RESEND_API_KEY"],
        message: "RESEND_API_KEY is required when EMAIL_PROVIDER=resend.",
      });
    }
  });

const parsed = envSchema.safeParse(rawEnv);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(JSON.stringify(parsed.error.format(), null, 2));
  throw new Error("Invalid environment variables");
}

if (
  parsed.data.NODE_ENV === "production" &&
  parsed.data.DEPLOYMENT_STAGE === "staging" &&
  parsed.data.EMAIL_PROVIDER === "console"
) {
  console.warn(
    "DEPLOYMENT_STAGE=staging without a mail provider: no mail is sent; canvas invitations return a link to copy instead.",
  );
}

export const env = {
  ...parsed.data,
  AUTH_URL: parsed.data.AUTH_URL,
  AUTH_SECRET: parsed.data.AUTH_SECRET,
  NEXTAUTH_URL: parsed.data.NEXTAUTH_URL ?? parsed.data.AUTH_URL,
  NEXTAUTH_SECRET: parsed.data.NEXTAUTH_SECRET ?? parsed.data.AUTH_SECRET,
  SMTP_PASS: parsed.data.SMTP_PASS,
  MODEL_CREDENTIAL_ENCRYPTION_KEY: parsed.data.MODEL_CREDENTIAL_ENCRYPTION_KEY,
};
