/**
 * IMP-179 — the rules every report passes, and that the server and edge
 * configurations use them too.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

import {
  scrubDiagnosticEvent,
  scrubDiagnosticMessage,
  scrubDiagnosticText,
  scrubDiagnosticValue,
} from "@/lib/telemetry/diagnostic-scrub";
import { scrubEnvelope } from "@/lib/telemetry/scrubbing-transport";

describe("diagnostic text (IMP-179)", () => {
  it("scrubs addresses inside a sentence", () => {
    expect(
      scrubDiagnosticText(
        "GET https://m.example/share/SECRET?x=1#f failed, then /embed/SECRET.",
      ),
    ).toBe("GET https://m.example/share/[token] failed, then /embed/[token]");
    expect(scrubDiagnosticText("retry with ?token=SECRET")).toBe("retry with ");
    expect(scrubDiagnosticText("/canvas/c1 and /api/v1/items/i1")).toBe(
      "/canvas/c1 and /api/v1/items/i1",
    );
  });

  it("removes element labels and keeps the element", () => {
    expect(
      scrubDiagnosticText(
        'main > button.Card[type="button"][aria-label="My "odd"] note"] > img[alt="scan.png"]',
      ),
    ).toBe('main > button.Card[type="button"] > img');
  });

  it("removes quoted text from messages, not quoted names", () => {
    expect(scrubDiagnosticMessage('"my private note" is not valid JSON')).toBe(
      '"[text]" is not valid JSON',
    );
    expect(scrubDiagnosticMessage('Unknown node type "image"')).toBe(
      'Unknown node type "image"',
    );
  });

  it("drops query attributes and cookies wherever they are", () => {
    expect(
      scrubDiagnosticValue({
        attributes: {
          "url.path": "/share/SECRET",
          "url.query": "token=SECRET",
          "http.fragment": "SECRET",
        },
        list: [{ Cookie: "SECRET", Authorization: "SECRET", kept: 1 }],
      }),
    ).toEqual({
      attributes: { "url.path": "/share/[token]" },
      list: [{ kept: 1 }],
    });
  });

  it("leaves the SDK's own circular data alone", () => {
    const metadata: Record<string, unknown> = {};
    metadata.self = metadata;
    const event = scrubDiagnosticEvent({
      transaction: "/share/SECRET",
      sdkProcessingMetadata: metadata,
    });
    expect(event.transaction).toBe("/share/[token]");
    expect(event.sdkProcessingMetadata).toBe(metadata);
  });
});

describe("scrubbing transport (IMP-179)", () => {
  type Envelope = Parameters<typeof scrubEnvelope>[0];
  const recording = (payload: unknown) =>
    [
      {},
      [[{ type: "replay_recording", length: 1 }, payload]],
    ] as unknown as Envelope;

  it("rewrites a recording and its length", () => {
    const [, items] = scrubEnvelope(
      recording(
        '{"segment_id":0}\n[{"href":"https://é.example/share/SECRET"}]',
      ),
    ) as unknown as [unknown, Array<[{ length: number }, string]>];
    expect(items[0]![1]).toBe(
      '{"segment_id":0}\n[{"href":"https://é.example/share/[token]"}]',
    );
    expect(items[0]![0].length).toBe(Buffer.byteLength(items[0]![1]));
  });

  it("does not send a recording it cannot read", () => {
    for (const payload of [
      new Uint8Array([1, 2]),
      "no newline",
      "{}\nnot json",
    ])
      expect(scrubEnvelope(recording(payload))[1]).toEqual([]);
  });
});

describe.each([
  ["server", () => import("../../sentry.server.config")],
  ["edge", () => import("../../sentry.edge.config")],
])("%s Sentry configuration (IMP-179)", (_name, load) => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("collects no bodies, cookies or addresses and scrubs what it sends", async () => {
    await load();
    const options = sentry.init.mock.calls[0]![0];
    expect(options.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
      databaseQueryData: false,
    });
    const event = options.beforeSend({
      request: { url: "https://m.example/share/SECRET?token=SECRET" },
    });
    expect(event.request.url).toBe("https://m.example/share/[token]");
    const span = options.beforeSendSpan({
      name: "GET /embed/SECRET",
      attributes: { "url.full": "https://m.example/embed/SECRET?x=SECRET" },
    });
    expect(JSON.stringify(span)).not.toContain("SECRET");
    expect(options.beforeBreadcrumb({ category: "console" })).toBeNull();
  });
});
