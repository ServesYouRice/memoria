/**
 * Structured Logging with Pino
 *
 * Provides a structured JSON logger with automatic secret redaction,
 * correlation ID support, and pretty printing in development.
 *
 * @module lib/logger
 *
 * ## Features
 * - Structured JSON logging for production
 * - Pretty printed colorized output in development
 * - Automatic redaction of sensitive fields (passwords, tokens, etc.)
 - Correlation ID generation for request tracing
 * - Child logger creation for module/request context
 *
 * ## Configuration
 * Set `LOG_LEVEL` environment variable to control verbosity:
 * - `debug`: Verbose logging for development
 * - `info`: Standard logging (default)
 * - `warn`: Warnings and errors only
 * - `error`: Errors only
 *
 * ## Redacted Fields
 * The following fields are automatically removed from logs:
 * - password, passwordHash
 * - token, accessToken, refreshToken
 * - secret, apiKey, authorization
 *
 * Email addresses inside any logged text, error messages included, become
 * `[EMAIL]`. Log a user or delivery id instead.
 *
 * @example
 * ```typescript
 * import { logger } from '@/lib/logger';
 *
 * // Basic logging
 * logger.info('User logged in');
 * logger.error({ error, userId }, 'Failed to save canvas');
 *
 * // With correlation ID (for request tracing)
 * const requestLogger = createRequestLogger(req.headers['x-request-id']);
 * requestLogger.info({ userId }, 'Processing request');
 *
 * // Module-specific logger
 * const dbLogger = createLogger('database');
 * dbLogger.debug({ query }, 'Executing query');
 * ```
 *
 * @see {@link https://getpino.io Pino Documentation}
 */

import pino from "pino";
import { nanoid } from "nanoid";

const REQUEST_ID_PROVIDER_KEY = "__memoriaRequestIdProvider";
type RequestIdGlobal = typeof globalThis & {
  [REQUEST_ID_PROVIDER_KEY]?: () => string | undefined;
};

const SECRET_FIELD =
  /^(password|passwordhash|token|accesstoken|refreshtoken|secret|apikey|authorization|cookie)$/i;

/** An email address; the last part must be letters, so `name@1.2.3` in a path stays. */
const EMAIL_ADDRESS =
  /[A-Za-z0-9._%+'-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}/g;

export function sanitizeLogValue(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(sanitizeLogValue(parsed));
      }
    } catch {
      // Plain log strings are scrubbed below.
    }
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer [REDACTED]")
      .replace(
        /((?:password|token|secret|api[_-]?key|authorization|cookie)\s*[=:]\s*)\S+/gi,
        "$1[REDACTED]",
      )
      .replace(EMAIL_ADDRESS, "[EMAIL]");
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeLogValue(value.message, seen),
      stack: sanitizeLogValue(value.stack, seen),
    };
  }
  if (Array.isArray(value))
    return value.map((entry) => sanitizeLogValue(entry, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SECRET_FIELD.test(key) ? "[REDACTED]" : sanitizeLogValue(entry, seen),
    ]),
  );
}

/**
 * Base Pino logger instance with structured JSON output
 */
const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  formatters: {
    level: (label) => {
      return { level: label };
    },
  },
  hooks: {
    logMethod(args, method) {
      method.apply(
        this,
        args.map((arg) => sanitizeLogValue(arg)) as Parameters<typeof method>,
      );
    },
  },
  redact: {
    paths: [
      "password",
      "passwordHash",
      "token",
      "accessToken",
      "refreshToken",
      "secret",
      "apiKey",
      "authorization",
    ],
    remove: true,
  },
  ...(process.env.NODE_ENV === "development" && {}),
});

const TOKEN_PATH_PATTERN =
  /^(\/(?:api\/v1\/)?(?:embed|share|share-invitations))\/[^/]+(?=\/|$)/;

/**
 * Replace the bearer token segment of /embed, /share and /share-invitations
 * paths (page and API forms) so request logs never hold a reusable access
 * credential. Every other path is returned unchanged.
 */
export function redactTokenPath(pathname: string): string {
  return pathname.replace(TOKEN_PATH_PATTERN, "$1/[redacted]");
}

/**
 * Generate a unique request ID for request tracing.
 *
 * Request IDs link a request across logs, problem details, and Sentry.
 *
 * @returns A unique 21-character nanoid
 *
 * @example
 * ```typescript
 * const requestId = generateRequestId();
 * const requestLogger = createRequestLogger(requestId);
 * ```
 */
export function generateRequestId(): string {
  return nanoid();
}

/**
 * Create a child logger with request ID and user context.
 *
 * Child loggers inherit all parent logger configuration and add
 * additional context fields. All log entries from this logger will
 * include the request ID and user ID (if provided).
 *
 * @param requestId - Optional request ID (generates one if not provided)
 * @param userId - Optional user ID for user-specific context
 * @returns Child logger with request context
 *
 * @example
 * ```typescript
 * export async function POST(request: Request) {
 *   const requestId = request.headers.get('x-request-id') || generateRequestId();
 *   const session = await getServerSession();
 *   const logger = createRequestLogger(requestId, session?.user?.id);
 *
 *   logger.info({ method: 'POST', path: request.url }, 'Request received');
 *   // ... handle request
 *   logger.info('Request completed');
 * }
 * ```
 */
export function createRequestLogger(requestId?: string, userId?: string) {
  return logger.child({
    requestId:
      requestId ||
      (globalThis as RequestIdGlobal)[REQUEST_ID_PROVIDER_KEY]?.() ||
      generateRequestId(),
    ...(userId && { userId }),
  });
}

/**
 * Create a child logger for a specific module or feature
 *
 * Module loggers add a `module` field to all log entries, making it
 * easy to filter logs by feature area. Use this for domain-specific
 * logging contexts.
 *
 * @param module - Module name (e.g., 'auth', 'database', 'email')
 * @returns Child logger with module context
 *
 * @example
 * ```typescript
 * const authLogger = createLogger('auth');
 * authLogger.info({ userId }, 'User authenticated');
 * authLogger.error({ error }, 'Authentication failed');
 *
 * const emailLogger = createLogger('email');
 * emailLogger.info({ to, subject }, 'Email sent');
 * ```
 */
export function createLogger(module: string) {
  return logger.child({ module });
}

/**
 * Export base logger as default
 *
 * Use the base logger for general-purpose logging.
 * For request or module-specific logging, use `createRequestLogger`
 * or `createLogger` instead.
 */
export { logger };
export default logger;
