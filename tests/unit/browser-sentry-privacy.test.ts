// @vitest-environment happy-dom
/**
 * IMP-179 — browser diagnostics: session replay is its own deployment
 * choice, off unless SENTRY_BROWSER_REPLAY=true, and recorded events carry
 * no share, embed or sign-in tokens, query strings or console text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  makeFetchTransport: vi.fn(),
  replayIntegration: vi.fn((options: unknown) => ({ name: "Replay", options })),
}));
vi.mock("@sentry/nextjs", () => sentry);

import {
  getBrowserSentryConfig,
  readBrowserSentryConfig,
  scrubDiagnosticUrl,
} from "@/lib/telemetry/browser-sentry";
import { initBrowserSentry } from "../../sentry.client.config";

const DSN = "https://publickey@o1.ingest.sentry.io/2";

function options() {
  return sentry.init.mock.calls.at(-1)![0];
}

describe("browser session replay is a separate choice (IMP-179)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is off with error reporting alone", () => {
    const config = getBrowserSentryConfig({
      NODE_ENV: "production",
      SENTRY_BROWSER_DSN: DSN,
    });
    expect(config?.replay).toBeFalsy();
    initBrowserSentry(config!);
    expect(sentry.replayIntegration).not.toHaveBeenCalled();
    expect(options().replaysSessionSampleRate).toBe(0);
    expect(options().replaysOnErrorSampleRate).toBe(0);
    expect(options().integrations).toEqual([]);
  });

  it("records only with SENTRY_BROWSER_REPLAY=true, masking text and blocking media", () => {
    const config = getBrowserSentryConfig({
      NODE_ENV: "production",
      SENTRY_BROWSER_DSN: DSN,
      SENTRY_BROWSER_REPLAY: "true",
    });
    expect(config?.replay).toBe(true);
    initBrowserSentry(config!);
    expect(sentry.replayIntegration).toHaveBeenCalledWith(
      expect.objectContaining({
        maskAllText: true,
        maskAllInputs: true,
        blockAllMedia: true,
      }),
    );
    expect(options().replaysSessionSampleRate).toBeGreaterThan(0);
  });

  it("reads the replay choice back from the page", () => {
    const doc = new DOMParser().parseFromString(
      `<meta name="memoria-sentry-dsn" content="${DSN}"><meta name="memoria-sentry-replay" content="true">`,
      "text/html",
    );
    expect(readBrowserSentryConfig(doc)).toMatchObject({ replay: true });
  });
});

describe("recorded events carry no secrets from addresses (IMP-179)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("strips queries, fragments and token path parts", () => {
    expect(
      scrubDiagnosticUrl("https://m.example/share/abc123SECRET?x=1#frag"),
    ).toBe("https://m.example/share/[token]");
    expect(scrubDiagnosticUrl("/embed/tok_123/view")).toBe(
      "/embed/[token]/view",
    );
    expect(scrubDiagnosticUrl("/auth/verify-email?token=s3cret")).toBe(
      "/auth/verify-email",
    );
    expect(scrubDiagnosticUrl("/search?q=my+diagnosis")).toBe("/search");
    expect(scrubDiagnosticUrl("/canvas/c1")).toBe("/canvas/c1");
  });

  it("scrubs the event address and breadcrumbs and drops console text", () => {
    initBrowserSentry({ dsn: DSN });
    const event = options().beforeSend(
      {
        request: {
          url: "https://m.example/share/SECRET?x=1",
          query_string: "x=1",
          headers: { Referer: "https://m.example/share/SECRET" },
        },
        breadcrumbs: [
          {
            category: "navigation",
            data: { from: "/share/SECRET", to: "/search?q=private" },
          },
          {
            category: "fetch",
            data: { url: "/api/v1/share/SECRET/items?token=x" },
          },
          { category: "console", message: "note text: my secret" },
        ],
      },
      {},
    );
    const text = JSON.stringify(event);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("private");
    expect(text).not.toContain("my secret");
    expect(event.request.url).toBe("https://m.example/share/[token]");
  });

  it("scrubs breadcrumbs as they are recorded", () => {
    initBrowserSentry({ dsn: DSN });
    const crumb = options().beforeBreadcrumb({
      category: "navigation",
      data: { from: "/embed/SECRET", to: "/auth/reset-password?token=t" },
    });
    expect(JSON.stringify(crumb)).not.toMatch(/SECRET|token=t/);
    expect(options().beforeBreadcrumb({ category: "console" })).toBeNull();
  });

  it("still drops ResizeObserver noise", () => {
    initBrowserSentry({ dsn: DSN });
    expect(
      options().beforeSend(
        { exception: { values: [{ value: "ResizeObserver loop" }] } },
        {},
      ),
    ).toBeNull();
  });
});
