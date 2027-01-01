/**
 * Browser telemetry. Loaded only by `src/instrumentation-client.ts`, and only
 * when the server rendered a browser DSN into the page (IMP-116, IMP-151).
 */
import * as Sentry from "@sentry/nextjs";
import type { BrowserSentryConfig } from "@/lib/telemetry/browser-sentry";
import {
  DIAGNOSTIC_DATA_COLLECTION,
  scrubDiagnosticBreadcrumb,
  scrubDiagnosticEvent,
} from "@/lib/telemetry/diagnostic-scrub";
import { scrubbingTransport } from "@/lib/telemetry/scrubbing-transport";

/**
 * IMP-179: error reports carry addresses without queries, fragments or
 * share/embed tokens, and no console lines. Session replay runs only when
 * the deployment set SENTRY_BROWSER_REPLAY=true; it then masks all text and
 * inputs and blocks images, video, canvases and embeds, so it records page
 * structure and clicks, not note content. The transport scrubs every report
 * once more, because traces and replays do not pass `beforeSend`.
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
    dataCollection: DIAGNOSTIC_DATA_COLLECTION,
    transport: scrubbingTransport(Sentry.makeFetchTransport),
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
            // The SDK's own list plus the attributes that hold file names.
            maskAttributes: [
              "title",
              "placeholder",
              "aria-label",
              "aria-description",
              "aria-valuetext",
              "alt",
              "download",
            ],
            // The transport has to read the recording to scrub it.
            useCompression: false,
          }),
        ]
      : [],
  });
}
