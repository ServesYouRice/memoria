/**
 * What error reports, traces and session replay may carry (IMP-179).
 *
 * Sentry collects addresses, labels and request data in many fields, and a
 * new SDK version adds more. So the rules here run over every string of a
 * report instead of over a list of fields: addresses lose their query,
 * fragment and link tokens, selectors lose the labels of the elements they
 * name, and quoted text in error messages is replaced.
 *
 * Shared by the browser, server and edge configurations, so it must stay
 * free of server-only and browser-only imports.
 *
 * @module lib/telemetry/diagnostic-scrub
 */
import type { ExhaustiveDataCollection } from "@sentry/nextjs";

/** Path segments that follow these words are secrets (share/embed links). */
const TOKEN_PATH =
  /\/(share|embed|share-invitations|reset-password)\/[^/?#\s]+/g;

/**
 * IMP-179: an address as diagnostics may record it. Query strings and
 * fragments (sign-in and reset tokens, search words) are dropped, and share,
 * embed and invitation tokens in the path are replaced.
 */
export function scrubDiagnosticUrl(value: string): string {
  const cut = value.search(/[?#]/);
  const path = cut === -1 ? value : value.slice(0, cut);
  return path.replace(TOKEN_PATH, "/$1/[token]");
}

/**
 * Absolute and root-relative addresses inside a longer text. A scheme starts
 * where no letter of one stands before it: without that, a long run of letters
 * is read again from each of them.
 */
const ADDRESS =
  /(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/|\/)[^\s"'`<>(){}|;,\\]+/gi;
/** A query string without an address in front of it. */
const LOOSE_QUERY = /\?[\w.%~-]+=[^\s"'<>]*/g;
/**
 * The SDK describes an element as `button#id[aria-label="…"]`; the label can
 * be a note's or a file's name.
 */
const SELECTOR_LABEL =
  /\[(?:aria-label|title|alt|name|value)="[\s\S]*?"\](?=\[| > |$)/g;

/** Any recorded string: addresses and element labels scrubbed. */
export function scrubDiagnosticText(value: string): string {
  return value
    .replace(SELECTOR_LABEL, "")
    .replace(ADDRESS, scrubDiagnosticUrl)
    .replace(LOOSE_QUERY, "");
}

/**
 * Each quoted string in turn, so that the gap between two is never taken for
 * one. A backslash inside keeps its character, as in JSON. An apostrophe in a
 * word (`can't`) opens no string.
 */
const QUOTED = /"(?:[^"\\]|\\[\s\S])*"|(?<!\w)'(?:[^'\\]|\\[\s\S])*'(?!\w)/g;
/** A quoted string left open, as in a message that was cut short. */
const OPEN_QUOTE = /"[^"]*\s[^"]*$/;

/**
 * An error message. Parsers quote what they failed on (`"my note" is not
 * valid JSON`), so quoted text with a space in it goes too; a single quoted
 * word stays, because it is nearly always a name from the code.
 */
export function scrubDiagnosticMessage(value: string): string {
  const quoted = value.replace(QUOTED, (text) =>
    /\s/.test(text) ? `${text[0]}[text]${text[0]}` : text,
  );
  // What is still open after the closed strings are out of the way.
  const open = quoted.replace(QUOTED, (text) => "_".repeat(text.length));
  const start = open.search(OPEN_QUOTE);
  return scrubDiagnosticText(
    start === -1 ? quoted : `${quoted.slice(0, start)}"[text]`,
  );
}

/** Never recorded, whatever they hold. */
const DROPPED_KEYS =
  /^(query_string|cookies?|set-cookie|authorization|(url|http)\.(query|fragment))$/i;

/** A copy of plain report data with every string in it scrubbed. */
export function scrubDiagnosticValue<T>(value: T): T {
  if (typeof value === "string") return scrubDiagnosticText(value) as T;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(scrubDiagnosticValue) as T;
  if (ArrayBuffer.isView(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!DROPPED_KEYS.test(key)) copy[key] = scrubDiagnosticValue(entry);
  }
  return copy as T;
}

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
  return {
    ...crumb,
    ...(crumb.message === undefined
      ? {}
      : { message: scrubDiagnosticText(crumb.message) }),
    ...(crumb.data ? { data: scrubDiagnosticValue(crumb.data) } : {}),
  };
}

interface DiagnosticEvent {
  message?: string;
  exception?: { values?: Array<{ value?: string }> };
  breadcrumbs?: DiagnosticBreadcrumb[];
  /** The SDK's own working data; never sent, and it refers to itself. */
  sdkProcessingMetadata?: unknown;
}

/** IMP-179: an error event as it may be sent. */
export function scrubDiagnosticEvent<T extends DiagnosticEvent>(event: T): T {
  const { sdkProcessingMetadata, breadcrumbs, ...rest } = event;
  const next = scrubDiagnosticValue(rest) as T;
  if (event.message !== undefined)
    next.message = scrubDiagnosticMessage(event.message);
  next.exception?.values?.forEach((entry, index) => {
    const value = event.exception?.values?.[index]?.value;
    if (value !== undefined) entry.value = scrubDiagnosticMessage(value);
  });
  if (breadcrumbs) {
    next.breadcrumbs = breadcrumbs.flatMap(
      (crumb) => scrubDiagnosticBreadcrumb(crumb) ?? [],
    );
  }
  if (sdkProcessingMetadata !== undefined)
    next.sdkProcessingMetadata = sdkProcessingMetadata;
  return next;
}

/**
 * What the SDK may collect at all. From version 11 it collects cookies,
 * request bodies, user addresses and local variables unless told not to.
 * `satisfies` makes the type check fail when an SDK update adds a category.
 */
export const DIAGNOSTIC_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { allow: ["user-agent"] },
    response: false,
  },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies ExhaustiveDataCollection;
