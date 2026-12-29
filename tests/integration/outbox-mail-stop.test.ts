/**
 * A worker told to stop while the mail server is taking a message must not
 * hand the job to the next worker as if nothing had been sent.
 */
import type { AddressInfo } from "node:net";
import { SMTPServer } from "smtp-server";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { SMTPEmailProvider } from "@/lib/email/providers/smtp";
import { runOutboxWorker } from "@/lib/outbox/worker";

const TYPE = "email.delivery-probe";
let accepted: number;
let answerAfterMs: number;
let onAccepted: () => void;
let server: SMTPServer;

beforeEach(async () => {
  await prisma.outboxJob.updateMany({
    where: { status: "PENDING" },
    data: { nextRunAt: new Date(Date.now() + 86_400_000) },
  });
  accepted = 0;
  server = new SMTPServer({
    authOptional: true,
    hideSTARTTLS: true,
    disabledCommands: ["STARTTLS"],
    onData(stream, _session, callback) {
      stream.resume().on("end", () => {
        accepted += 1;
        onAccepted();
        setTimeout(() => callback(null, "queued"), answerAfterMs);
      });
    },
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
});
afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterAll(() => prisma.$disconnect());

async function stopWhileSending() {
  const provider = new SMTPEmailProvider({
    host: "127.0.0.1",
    port: (server.server.address() as AddressInfo).port,
    secure: false,
    requireTLS: false,
    auth: { user: "", pass: "" },
  });
  const { id } = await prisma.outboxJob.create({
    data: { type: TYPE, payload: {} },
  });
  const stop = new AbortController();
  onAccepted = () => stop.abort();
  await runOutboxWorker({
    prisma,
    signal: stop.signal,
    pollMs: 20,
    shutdownGraceMs: 50,
    shutdownSettleMs: 1_000,
    handlers: {
      [TYPE]: (_job, context) =>
        provider.send({
          from: { email: "noreply@example.com" },
          to: { email: "owner@example.com" },
          subject: "Subject",
          text: "Text",
          html: "<p>Text</p>",
          signal: context!.signal,
        }),
    },
  });
  return prisma.outboxJob.findUniqueOrThrow({ where: { id } });
}

it("completes a mail whose server answers while the worker waits", async () => {
  answerAfterMs = 500;
  expect(await stopWhileSending()).toMatchObject({ status: "COMPLETED" });
  expect(accepted).toBe(1);
});

it("keeps the next worker off a mail that is still going out", async () => {
  answerAfterMs = 2_000;
  const job = await stopWhileSending();
  expect(job).toMatchObject({ status: "PENDING", attempts: 0 });
  // Not before the stopping process is gone.
  expect(job.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 15_000);
});
