/**
 * TASK-152: AI concurrency slots are expiring leases on the Redis backend
 * too, so a lost release frees its slot within the lease, not at UTC
 * midnight. Touches only its own user's keys.
 */
import { randomBytes } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Redis from "ioredis";
import { closeRedisConnection } from "@/lib/cache/redis-client";
import {
  AI_THINKING_TOKENS,
  getAiUsage,
  reserveThinkingTokens,
  resetAiBudgetForTests,
  runBudgetedAi,
} from "@/lib/ai/budget";

const appUrl = process.env.REDIS_ACL_TEST_URL;
const adminUrl = process.env.REDIS_ACL_ADMIN_URL;
if (!appUrl || !adminUrl) {
  throw new Error(
    "REDIS_ACL_TEST_URL and REDIS_ACL_ADMIN_URL are required; run `pnpm test:redis`.",
  );
}
process.env.REDIS_URL = appUrl;
const admin = new Redis(adminUrl, { lazyConnect: true });

const userId = `lease-${randomBytes(6).toString("hex")}`;

async function cleanup() {
  // As the admin: the app's own login may not list keys.
  let cursor = "0";
  do {
    const [next, keys] = await admin.scan(
      cursor,
      "MATCH",
      `memoria:ai:*${userId}*`,
      "COUNT",
      500,
    );
    if (keys.length > 0) await admin.del(...keys);
    cursor = next;
  } while (cursor !== "0");
}

describe("AI concurrency leases on Redis", () => {
  beforeEach(async () => {
    resetAiBudgetForTests();
    vi.stubEnv("AI_ENABLED", "true");
    vi.stubEnv("AI_MAX_CONCURRENT_PER_USER", "2");
    vi.stubEnv("NODE_ENV", "production");
    await cleanup();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await cleanup();
  });
  afterAll(async () => {
    await closeRedisConnection();
    await admin.quit();
  });

  it("frees slots whose release never happens once their leases expire", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-11T12:00:00.000Z"));
    for (let i = 0; i < 2; i += 1) {
      void runBudgetedAi(
        userId,
        { prompt: `stuck ${i}`, maxOutputTokens: 10 },
        () => new Promise<string>(() => undefined),
      );
    }
    await vi.waitFor(async () => {
      expect((await getAiUsage(userId)).activeRequests).toBe(2);
    });
    await expect(
      runBudgetedAi(
        userId,
        { prompt: "third", maxOutputTokens: 10 },
        async () => "third",
      ),
    ).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: "AI_CONCURRENCY_BUDGET" }),
    });

    vi.setSystemTime(new Date("2026-11-11T12:10:00.000Z"));
    expect((await getAiUsage(userId)).activeRequests).toBe(0);
    await expect(
      runBudgetedAi(
        userId,
        { prompt: "after", maxOutputTokens: 10 },
        async () => "after",
      ),
    ).resolves.toMatchObject({ value: "after" });
    // A normal release frees its slot at once.
    expect((await getAiUsage(userId)).activeRequests).toBe(0);
  });

  it("keeps the daily limit when models that think run at the same time", async () => {
    const perCall = AI_THINKING_TOKENS + 10;
    const limit = 3 * perCall + 200;
    vi.stubEnv("AI_MAX_CONCURRENT_PER_USER", "50");
    vi.stubEnv("AI_DAILY_TOKEN_BUDGET", String(limit));
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        runBudgetedAi(
          userId,
          { prompt: "1234", maxOutputTokens: 9 },
          reserveThinkingTokens,
        ),
      ),
    );
    const granted = results.filter((r) => r.status === "fulfilled").length;
    expect(granted).toBe(3);
    const usage = await getAiUsage(userId);
    // What a refused call had reserved is given back.
    expect(usage.tokensUsed).toBe(3 * perCall);
    expect(usage.tokensUsed).toBeLessThanOrEqual(limit);
    expect(usage.activeRequests).toBe(0);
  });
});
