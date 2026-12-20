/**
 * Browser telemetry. Loaded only by `src/instrumentation-client.ts`, and only
 * when the server rendered a browser DSN into the page (IMP-116, IMP-151).
 */
import * as Sentry from "@sentry/nextjs";
import {
  scrubDiagnosticBreadcrumb,
  scrubDiagnosticEvent,
  type BrowserSentryConfig,
} from "@/lib/telemetry/browser-sentry";

/**
 * IMP-179: error reports carry addresses without queries, fragments or
 * share/embed tokens, and no console lines. Session replay runs only when
 * the deployment set SENTRY_BROWSER_REPLAY=true; it then masks all text and
 * inputs and blocks images, video, canvases and embeds, so it records page
 * structure and clicks, not note content.
 */
export function initBrowserSentry(config: BrowserSentryConfig): void {
  const replay = config.replay === true;
  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    enabled: process.env.NODE_ENV === "production" && Boolean(config.dsn),
    tracesSampleRate: 0.1,
    replaysSessionSampleRate: replay ? 0.1 : 0,
    replaysOnErrorSampleRate: replay ? 1.0 : 0,
    beforeSend(event) {
      if (event.exception?.values?.[0]?.value?.includes("ResizeObserver")) {
        return null;
      }
      return scrubDiagnosticEvent(event);
    },
    beforeBreadcrumb(breadcrumb) {
      return scrubDiagnosticBreadcrumb(breadcrumb);
    },
    integrations: replay
      ? [
          Sentry.replayIntegration({
            maskAllText: true,
            maskAllInputs: true,
            blockAllMedia: true,
          }),
        ]
      : [],
  });
}
