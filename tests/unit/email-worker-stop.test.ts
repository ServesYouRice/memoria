/**
 * A stopping worker must not cut off a mail its provider may have accepted:
 * the job would run again and the mail would arrive twice.
 */
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResendEmailProvider } from "@/lib/email/providers/resend";
import { SendGridEmailProvider } from "@/lib/email/providers/sendgrid";
import { SMTPEmailProvider } from "@/lib/email/providers/smtp";
import { OutboxShutdownError } from "@/lib/outbox/types";

vi.mock("@/lib/logger", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: log, createLogger: () => log };
});

const waiting: ServerResponse[] = [];
const server = createServer((request, response) => {
  request.resume().on("end", () => waiting.push(response));
});
let url: string;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  waiting.length = 0;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  // Resend's address is fixed.
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
    realFetch(url, init),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  server.close();
  await once(server, "close");
});

const mail = (signal: AbortSignal) => ({
  from: { email: "noreply@example.com" },
  to: { email: "owner@example.com" },
  subject: "Subject",
  text: "Text",
  html: "<p>Text</p>",
  signal,
});

const providers = [
  ["SendGrid", () => new SendGridEmailProvider({ apiKey: "key" })],
  ["Resend", () => new ResendEmailProvider({ apiKey: "key" })],
] as const;

describe.each(providers)("%s while the worker stops", (_name, provider) => {
  it("waits for the answer to a mail it has sent", async () => {
    const controller = new AbortController();
    const sent = provider().send(mail(controller.signal));
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    controller.abort(new OutboxShutdownError());
    await new Promise((resolve) => setTimeout(resolve, 50));
    waiting[0]!.writeHead(202).end("{}");
    await expect(sent).resolves.toBeUndefined();
  });

  it("still gives up when the job's deadline passes", async () => {
    const controller = new AbortController();
    const sent = provider().send(mail(controller.signal));
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    controller.abort(new Error("too late"));
    await expect(sent).rejects.toThrow("too late");
  });
});

it.each([
  ...providers,
  [
    "SMTP",
    () =>
      new SMTPEmailProvider({
        host: "127.0.0.1",
        port: Number(new URL(url).port),
        secure: false,
        requireTLS: false,
        auth: { user: "", pass: "" },
      }),
  ] as const,
])("%s sends nothing once the worker has stopped", async (_name, provider) => {
  const connected = vi.fn();
  server.on("connection", connected);
  await expect(
    provider().send(mail(AbortSignal.abort(new OutboxShutdownError()))),
  ).rejects.toBeInstanceOf(OutboxShutdownError);
  expect(connected).not.toHaveBeenCalled();
  server.off("connection", connected);
});
