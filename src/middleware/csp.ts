import { type NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { directUploadOrigin } from "@/lib/uploads/direct-upload-config";

/**
 * Generate a nonce for CSP
 */
export function generateNonce(): string {
  return nanoid(32);
}

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * The WebSocket origin of the app itself. Browsers that follow CSP Level 3
 * already let 'self' cover same-host ws/wss, but older engines do not, so the
 * collaboration (/api/collaboration/*) and sync sockets are named explicitly.
 */
function appSocketOrigin(): string | null {
  const origin = originOf(process.env.AUTH_URL ?? process.env.NEXTAUTH_URL);
  return origin ? origin.replace(/^http/, "ws") : null;
}

/**
 * The Sentry ingest host the browser SDK posts envelopes to, if enabled. Read
 * at request time from the same variable the root layout renders (IMP-151).
 */
function sentryIngestOrigin(): string | null {
  return originOf(process.env.SENTRY_BROWSER_DSN);
}

/** A public upload bucket (S3/R2) that serves images straight to browsers. */
function publicUploadsOrigin(): string | null {
  return originOf(process.env.UPLOADS_PUBLIC_URL);
}

function present(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}

/**
 * Build a strict Content Security Policy with nonce-based script/style allowlist
 * Following ADR-0002: Nonce-Based Strict CSP
 */
export function buildCSP(
  nonce: string,
  frameAncestors: readonly string[] = ["'none'"],
): string {
  const directives = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      "'nonce-" + nonce + "'",
      ...(process.env.NODE_ENV === "development"
        ? ["'unsafe-eval'"]
        : ["'strict-dynamic'"]),
    ],
    "style-src": ["'self'", "'nonce-" + nonce + "'"],
    // A nonce cannot cover a style="" attribute, and the server's HTML carries
    // them for MUI (Skeleton sizes, Paper's shadow variables). Blocked, the
    // first paint shows placeholders at the wrong size and every attribute is
    // reported. An attribute cannot run script, and style elements still need
    // the nonce (DEC-026).
    "style-src-attr": ["'unsafe-inline'"],
    // Remote images (favicons, link previews, image items, avatars) load
    // through the same-origin /api/v1/image-proxy (IMP-057), so img-src never
    // lists a scheme-wide https:. Only a public upload bucket is added.
    "img-src": present(["'self'", "data:", "blob:", publicUploadsOrigin()]),
    "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
    // Browser code only talks to this app (HTTP and its WebSockets) and,
    // when configured, Sentry and the upload bucket that presigned direct
    // uploads go to (IMP-152). No other host may receive data.
    "connect-src": present([
      "'self'",
      appSocketOrigin(),
      sentryIngestOrigin(),
      directUploadOrigin(),
    ]),
    "frame-ancestors": frameAncestors.length > 0 ? frameAncestors : ["'none'"],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "report-uri": ["/api/csp-report"],
  };

  return Object.entries(directives)
    .map(([key, values]) => {
      if (Array.isArray(values) && values.length === 0) {
        return key;
      }
      return key + " " + values.join(" ");
    })
    .join("; ");
}

/**
 * Middleware to add CSP header with nonce. Pass the policy already forwarded
 * on the request so the response carries the identical string; Next.js reads
 * the nonce for its own scripts from the request header.
 */
export function applyCSP(
  response: NextResponse,
  nonce: string,
  frameAncestors?: readonly string[],
  csp: string = buildCSP(nonce, frameAncestors),
): void {
  response.headers.set("x-nonce", nonce);
  response.headers.set("Content-Security-Policy", csp);
}
