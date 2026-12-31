/**
 * Sentry Server Configuration
 * This file configures the Sentry SDK for the Node.js server.
 *
 * To enable Sentry, set the SENTRY_DSN environment variable.
 * Get your DSN from: https://sentry.io/settings/projects/YOUR_PROJECT/keys/
 */

import * as Sentry from "@sentry/nextjs";
import {
  DIAGNOSTIC_DATA_COLLECTION,
  scrubDiagnosticBreadcrumb,
  scrubDiagnosticEvent,
  scrubDiagnosticValue,
} from "@/lib/telemetry/diagnostic-scrub";

const dsn = process.env.SENTRY_DSN;

Sentry.init({
  dsn,

  // Server telemetry is opt-in through an explicit DSN.
  enabled: process.env.NODE_ENV === "production" && Boolean(dsn),

  // Adjust sample rate in production
  tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 1.0,

  // Useful for debugging issues
  debug: false,

  // IMP-151: with OTLP export on, Memoria's own OpenTelemetry provider
  // (src/lib/telemetry/otel.ts) owns tracing; Sentry still reports errors.
  enableOpenTelemetrySetup: !process.env.OTEL_EXPORTER_OTLP_ENDPOINT,

  // The same limits as in the browser (IMP-179): no bodies, cookies or query
  // strings, and no link tokens in addresses.
  dataCollection: DIAGNOSTIC_DATA_COLLECTION,
  beforeSend: (event) => scrubDiagnosticEvent(event),
  beforeSendSpan: (span) => scrubDiagnosticValue(span),
  beforeBreadcrumb: (crumb) => scrubDiagnosticBreadcrumb(crumb),

  // beforeSend drops no event: connection errors such as ECONNREFUSED are how a
  // dependency outage (Redis, SMTP, an AI provider) shows up, so they are
  // reported like any other error.
});
