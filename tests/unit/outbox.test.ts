import { describe, expect, it } from "vitest";
import { assertSafeOutboxPayload } from "@/lib/outbox/enqueue";
import { readOutboxQueueAges, retryDelayMs } from "@/lib/outbox/repository";
import type { PrismaClient } from "@/generated/prisma/client";

describe("outbox foundation", () => {
  it("rejects plaintext secrets at any payload depth", () => {
    expect(() =>
      assertSafeOutboxPayload({ nested: { apiKey: "secret" } }),
    ).toThrow("may not contain secret field");
  });

  it("allows identifiers and minimized delivery data", () => {
    expect(() =>
      assertSafeOutboxPayload({ userId: "user-1", templateId: "verify" }),
    ).not.toThrow();
  });

  it("uses bounded exponential retry delays", () => {
    expect(retryDelayMs(1)).toBe(1_000);
    expect(retryDelayMs(4)).toBe(8_000);
    expect(retryDelayMs(99)).toBe(3_600_000);
  });

  it("exposes the oldest pending age per class without aging scheduled jobs", async () => {
    const now = Date.now();
    const prisma = {
      outboxJob: {
        groupBy: async () => [
          {
            type: "email.password-reset",
            _min: { nextRunAt: new Date(now - 10_000) },
          },
          {
            type: "email.verification",
            _min: { nextRunAt: new Date(now - 20_000) },
          },
          {
            type: "account-export.build",
            _min: { nextRunAt: new Date(now - 60_000) },
          },
          {
            type: "email.weekly-recap",
            _min: { nextRunAt: new Date(now + 60_000) },
          },
        ],
      },
    } as unknown as PrismaClient;
    const ages = await readOutboxQueueAges(prisma);
    expect(ages.urgentMail).toBeGreaterThanOrEqual(20);
    expect(ages.urgentMail).toBeLessThan(21);
    expect(ages.background).toBeGreaterThanOrEqual(60);
    expect(ages.background).toBeLessThan(61);
  });
});
