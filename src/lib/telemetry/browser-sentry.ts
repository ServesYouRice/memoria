/**
 * IMP-151 — the browser's Sentry address, read at request time.
 *
 * The server renders `SENTRY_BROWSER_DSN` (and optionally
 * `SENTRY_ENVIRONMENT` / `SENTRY_RELEASE`) into the root layout as `<meta>`
 * tags, and `src/instrumentation-client.ts` reads them. Nothing is inlined at
 * build time, so one image serves staging and production. Without a valid
 * DSN no tag is rendered and the browser loads no Sentry code (IMP-116).
 *
 * This module is shared by the server layout and the client entry, so it
 * must stay free of server-only imports.
 *
 * @module lib/telemetry/browser-sentry
 */

export const BROWSER_SENTRY_META = {
  dsn: "memoria-sentry-dsn",
  environment: "memoria-sentry-environment",
  release: "memoria-sentry-release",
  replay: "memoria-sentry-replay",
} as const;

export interface BrowserSentryConfig {
  dsn: string;
  environment?: string;
  release?: string;
  /**
   * IMP-179: session replay is its own deployment choice
   * (`SENTRY_BROWSER_REPLAY=true`); error reporting alone records none.
   */
  replay?: boolean;
}

/** Path segments that follow these words are secrets (share/embed links). */
const TOKEN_PATH = /\/(share|embed|share-invitations)\/[^/?#]+/g;

/**
 * IMP-179: an address as browser diagnostics may record it. Query strings
 * and fragments (sign-in and reset tokens, search words) are dropped, and
 * share, embed and invitation tokens in the path are replaced.
 */
export function scrubDiagnosticUrl(value: string): string {
  const cut = value.search(/[?#]/);
  const path = cut === -1 ? value : value.slice(0, cut);
  return path.replace(TOKEN_PATH, "/$1/[token]");
}

const URL_KEYS = ["url", "from", "to"] as const;

interface DiagnosticBreadcrumb {
  category?: string;
  message?: string;
  data?: { [key: string]: unknown };
}

/**
 * IMP-179: a breadcrumb as it may be recorded, or null to drop it. Console
 * lines can hold note text, so they are never kept.
 */
export function scrubDiagnosticBreadcrumb<T extends DiagnosticBreadcrumb>(
  crumb: T,
): T | null {
  if (crumb.category === "console") return null;
  if (!crumb.data) return crumb;
  const data = { ...crumb.data };
  for (const key of URL_KEYS) {
    if (typeof data[key] === "string")
      data[key] = scrubDiagnosticUrl(data[key]);
  }
  return { ...crumb, data };
}

interface DiagnosticEvent {
  request?: {
    url?: string;
    query_string?: unknown;
    headers?: { [key: string]: string };
    cookies?: unknown;
  };
  breadcrumbs?: DiagnosticBreadcrumb[];
}

/** IMP-179: an error event with its address and breadcrumbs scrubbed. */
export function scrubDiagnosticEvent<T extends DiagnosticEvent>(event: T): T {
  const next = { ...event };
  if (event.request) {
    const request = { ...event.request };
    if (typeof request.url === "string")
      request.url = scrubDiagnosticUrl(request.url);
    delete request.query_string;
    delete request.cookies;
    if (request.headers) {
      const headers = { ...request.headers };
      for (const name of Object.keys(headers)) {
        if (/^referer$/i.test(name))
          headers[name] = scrubDiagnosticUrl(headers[name]!);
        if (/^(cookie|authorization)$/i.test(name)) delete headers[name];
      }
      request.headers = headers;
    }
    next.request = request;
  }
  if (event.breadcrumbs) {
    next.breadcrumbs = event.breadcrumbs.flatMap(
      (crumb) => scrubDiagnosticBreadcrumb(crumb) ?? [],
    );
  }
  return next;
}

type SentryEnv = Record<string, string | undefined>;

/** A DSN the browser SDK can post to: an absolute http(s) URL. */
export function parseSentryDsn(value: string | undefined): URL | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Server side: the browser Sentry config for this process, or null when
 * browser telemetry is off (not production, or no valid browser DSN).
 */
export function getBrowserSentryConfig(
  env: SentryEnv = process.env,
): BrowserSentryConfig | null {
  if (env.NODE_ENV !== "production") return null;
  const dsn = parseSentryDsn(env.SENTRY_BROWSER_DSN);
  if (!dsn) return null;
  const environment = env.SENTRY_ENVIRONMENT?.trim();
  const release = env.SENTRY_RELEASE?.trim();
  return {
    dsn: dsn.toString(),
    ...(environment ? { environment } : {}),
    ...(release ? { release } : {}),
    ...(env.SENTRY_BROWSER_REPLAY?.trim() === "true" ? { replay: true } : {}),
  };
}

/** Client side: the config the server rendered into the page, if any. */
export function readBrowserSentryConfig(
  doc: Pick<Document, "querySelector">,
): BrowserSentryConfig | null {
  const read = (name: string) =>
    doc
      .querySelector<HTMLMetaElement>(`meta[name="${name}"]`)
      ?.content.trim() || undefined;
  const dsn = parseSentryDsn(read(BROWSER_SENTRY_META.dsn));
  if (!dsn) return null;
  const environment = read(BROWSER_SENTRY_META.environment);
  const release = read(BROWSER_SENTRY_META.release);
  return {
    dsn: dsn.toString(),
    ...(environment ? { environment } : {}),
    ...(release ? { release } : {}),
    ...(read(BROWSER_SENTRY_META.replay) === "true" ? { replay: true } : {}),
  };
}
