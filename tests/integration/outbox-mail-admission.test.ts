import { randomUUID } from "node:crypto";
import { SMTPServer } from "smtp-server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { SMTPEmailProvider } from "@/lib/email/providers/smtp";
import { runOutboxWorker } from "@/lib/outbox/worker";
import { readOutboxQueueAges } from "@/lib/outbox/repository";

const logger = createLogger("outbox-mail-admission-fixture");

afterAll(() => prisma.$disconnect());

describe("urgent mail admission with PostgreSQL and a loopback SMTP sink", () => {
  it("starts mail while heavy work is blocked, retries a provider timeout after restart and reclaims a dead worker lease", async () => {
    const prefix = `test.mixed-${randomUUID()}`;
    const ids: string[] = [];
    const starts: string[] = [];
    let holdFirstMessage = true;
    let accepted = 0;
    const sink = new SMTPServer({
      authOptional: true,
      hideSTARTTLS: true,
      disabledCommands: ["STARTTLS"],
      onData(stream, _session, callback) {
        stream.resume();
        stream.on("end", () => {
          if (holdFirstMessage) {
            holdFirstMessage = false;
            return;
          }
          accepted += 1;
          callback(null, "queued");
        });
      },
    });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    const address = sink.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const provider = new SMTPEmailProvider(
      {
        host: "127.0.0.1",
        port,
        secure: false,
        requireTLS: false,
        auth: { user: "", pass: "" },
      },
      { connectionTimeout: 500, greetingTimeout: 500, socketTimeout: 250 },
    );
    const stop = new AbortController();
    let release!: () => void;
    const heavy = new Promise<void>((resolve) => {
      release = resolve;
    });
    let worker: Promise<void> | undefined;
    let startedAt = 0;
    let mailStartMs = Infinity;
    const handlers = {
      [`${prefix}.export`]: async () => {
        starts.push("export");
        await heavy;
      },
      [`${prefix}.enrich`]: async () => {
        starts.push("enrich");
        await heavy;
      },
      "email.password-reset": async (
        _job: unknown,
        context: { signal: AbortSignal } | undefined,
      ) => {
        mailStartMs = Math.min(mailStartMs, performance.now() - startedAt);
        await provider.send({
          from: { email: "memoria@example.com" },
          to: { email: "owner@example.com" },
          subject: "Password reset admission fixture",
          text: "Controlled loopback fixture",
          signal: context?.signal,
        });
      },
    };
    try {
      for (const type of [
        `${prefix}.export`,
        `${prefix}.enrich`,
        `${prefix}.export`,
        "email.password-reset",
      ]) {
        const job = await prisma.outboxJob.create({
          data: { type, payload: {}, nextRunAt: new Date(Date.now() - 10_000) },
        });
        ids.push(job.id);
      }
      const base = {
        prisma,
        handlers,
        concurrency: 3,
        pollMs: 10,
        leaseMs: 10_000,
        handlerTimeoutMs: 2_000,
        handlerTimeoutMsByType: {
          [`${prefix}.export`]: 20_000,
          [`${prefix}.enrich`]: 20_000,
        },
      };
      startedAt = performance.now();
      worker = runOutboxWorker({ ...base, signal: stop.signal });
      await vi.waitFor(
        () => {
          expect(starts).toContain("export");
          expect(starts).toContain("enrich");
          expect(mailStartMs).toBeLessThan(1_000);
        },
        { timeout: 3_000 },
      );
      await vi.waitFor(
        async () => {
          const reset = await prisma.outboxJob.findUniqueOrThrow({
            where: { id: ids[3] },
          });
          expect(reset.status).toBe("PENDING");
          expect(reset.attempts).toBe(1);
        },
        { timeout: 3_000 },
      );
      logger.info({
        fixture: "mixed-mail",
        mailStartMs,
        queueAgeSeconds: await readOutboxQueueAges(prisma),
        memory: process.memoryUsage(),
      });
      stop.abort();
      release();
      await worker;
      await prisma.outboxJob.update({
        where: { id: ids[3] },
        data: { nextRunAt: new Date(0) },
      });
      const crashed = await prisma.outboxJob.create({
        data: {
          type: `${prefix}.enrich`,
          payload: {},
          status: "RUNNING",
          attempts: 1,
          leaseOwner: "crashed",
          leaseExpiresAt: new Date(0),
        },
      });
      ids.push(crashed.id);
      const restart = new AbortController();
      worker = runOutboxWorker({ ...base, signal: restart.signal });
      try {
        await vi.waitFor(
          async () => {
            expect(
              await prisma.outboxJob.count({
                where: { id: { in: ids }, status: "COMPLETED" },
              }),
            ).toBe(ids.length);
          },
          { timeout: 5_000 },
        );
      } finally {
        restart.abort();
        await worker;
      }
      expect(accepted).toBe(1);
      expect(
        (
          await prisma.outboxJob.findUniqueOrThrow({
            where: { id: crashed.id },
          })
        ).attempts,
      ).toBe(2);
    } finally {
      stop.abort();
      release();
      await worker;
      await prisma.outboxJob.deleteMany({ where: { id: { in: ids } } });
      await new Promise<void>((resolve) => sink.close(resolve));
    }
  }, 30_000);
});
