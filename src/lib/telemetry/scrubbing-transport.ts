/**
 * The last step before a browser report leaves the page (IMP-179).
 *
 * `beforeSend` sees error events only. Traces, the replay's own event and its
 * recording go out beside it, so the scrubbing that has to hold for all of
 * them sits here, around the SDK's transport.
 *
 * @module lib/telemetry/scrubbing-transport
 */
import type { makeFetchTransport } from "@sentry/nextjs";
import { scrubDiagnosticValue } from "./diagnostic-scrub";

type MakeTransport = typeof makeFetchTransport;
type Envelope = Parameters<ReturnType<MakeTransport>["send"]>[0];
type Item = [{ type?: string; length?: number }, unknown];

/**
 * A recording is `{headers}\n[events]` as text, because the replay runs
 * without compression. Anything else cannot be read here, so it is not sent.
 */
function scrubRecording(payload: unknown): string | null {
  if (typeof payload !== "string") return null;
  const split = payload.indexOf("\n");
  if (split === -1) return null;
  try {
    const events: unknown = JSON.parse(payload.slice(split + 1));
    return `${payload.slice(0, split)}\n${JSON.stringify(scrubDiagnosticValue(events))}`;
  } catch {
    return null;
  }
}

export function scrubEnvelope(envelope: Envelope): Envelope {
  const [headers, items] = envelope as unknown as [unknown, Item[]];
  const scrubbed = items.flatMap((item): Item[] => {
    const [itemHeaders, payload] = item;
    if (itemHeaders.type === "replay_recording") {
      const recording = scrubRecording(payload);
      if (recording === null) return [];
      const length = new TextEncoder().encode(recording).length;
      return [[{ ...itemHeaders, length }, recording]];
    }
    return [[itemHeaders, scrubDiagnosticValue(payload)]];
  });
  return [scrubDiagnosticValue(headers), scrubbed] as unknown as Envelope;
}

/** The SDK's transport, sending scrubbed envelopes only. */
export function scrubbingTransport(makeTransport: MakeTransport) {
  return (options: Parameters<MakeTransport>[0]) => {
    const transport = makeTransport(options);
    return {
      ...transport,
      send: (envelope: Envelope) => transport.send(scrubEnvelope(envelope)),
    };
  };
}
