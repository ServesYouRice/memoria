/**
 * Sentry Edge Configuration
 * This file configures the Sentry SDK for Edge Runtime (middleware).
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

  // Edge telemetry is opt-in through an explicit DSN.
  enabled: process.env.NODE_ENV === "production" && Boolean(dsn),

  // Adjust sample rate in production
  tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 1.0,

  // The same limits as in the browser (IMP-179): no bodies, cookies or query
  // strings, and no link tokens in addresses.
  dataCollection: DIAGNOSTIC_DATA_COLLECTION,
  beforeSend: (event) => scrubDiagnosticEvent(event),
  beforeSendSpan: (span) => scrubDiagnosticValue(span),
  beforeBreadcrumb: (crumb) => scrubDiagnosticBreadcrumb(crumb),
});
