import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_THINKING_TOKENS,
  getAiUsage,
  reserveThinkingTokens,
  resetAiBudgetForTests,
  runBudgetedAi,
} from "@/lib/ai/budget";
import { AiDisabledError } from "@/lib/ai/errors";
import type { AiBudgetError } from "@/lib/ai/errors";

describe("AI resource budgets", () => {
  beforeEach(() => {
    resetAiBudgetForTests();
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("AI_ENABLED", "true");
    vi.stubEnv("AI_DAILY_TOKEN_BUDGET", "1000");
    vi.stubEnv("AI_DAILY_COST_MICRO_USD", "1000");
    vi.stubEnv("AI_MAX_CONCURRENT_PER_USER", "1");
    vi.stubEnv("AI_MAX_PROMPT_BYTES", "1024");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetAiBudgetForTests();
  });

  it("reserves a worst-case token and cost allowance before execution", async () => {
    const result = await runBudgetedAi(
      "user-a",
      { prompt: "12345678", maxOutputTokens: 10 },
      async () => "ok",
    );

    expect(result.value).toBe("ok");
    expect(result.usage.tokensUsed).toBe(12);
    expect(result.usage.costMicroUsdUsed).toBeGreaterThan(0);
    expect((await getAiUsage("user-a")).activeRequests).toBe(0);
  });

  it("atomically rejects a second request at the per-user concurrency limit", async () => {
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const first = runBudgetedAi(
      "user-a",
      { prompt: "first", maxOutputTokens: 10 },
      async () => {
        await firstGate;
        return "first";
      },
    );
    await vi.waitFor(async () => {
      expect((await getAiUsage("user-a")).activeRequests).toBe(1);
    });

    await expect(
      runBudgetedAi(
        "user-a",
        { prompt: "second", maxOutputTokens: 10 },
        async () => "second",
      ),
    ).rejects.toMatchObject<Partial<AiBudgetError>>({
      status: 429,
      extensions: expect.objectContaining({ code: "AI_CONCURRENCY_BUDGET" }),
    });

    resolveFirst();
    await expect(first).resolves.toMatchObject({ value: "first" });
    expect((await getAiUsage("user-a")).rejections).toBe(1);
  });

  it("releases concurrency even when the provider fails", async () => {
    await expect(
      runBudgetedAi(
        "user-a",
        { prompt: "failure", maxOutputTokens: 10 },
        async () => {
          throw new Error("provider failed");
        },
      ),
    ).rejects.toThrow("provider failed");

    expect((await getAiUsage("user-a")).activeRequests).toBe(0);
  });

  it("enforces the operator switch before executing user code", async () => {
    vi.stubEnv("AI_ENABLED", "false");
    const operation = vi.fn();

    await expect(
      runBudgetedAi(
        "user-a",
        { prompt: "hello", maxOutputTokens: 10 },
        operation,
      ),
    ).rejects.toBeInstanceOf(AiDisabledError);
    expect(operation).not.toHaveBeenCalled();
  });

  it("rejects prompts above the configured byte ceiling", async () => {
    vi.stubEnv("AI_MAX_PROMPT_BYTES", "4");

    await expect(
      runBudgetedAi(
        "user-a",
        { prompt: "12345", maxOutputTokens: 1 },
        async () => "never",
      ),
    ).rejects.toMatchObject<Partial<AiBudgetError>>({ status: 429 });
  });
  describe("concurrency leases", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("frees a slot whose release never happens once its lease expires", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-11T12:00:00.000Z"));
      // The operation never settles, as when the process dies mid-call.
      void runBudgetedAi(
        "user-a",
        { prompt: "stuck", maxOutputTokens: 10 },
        () => new Promise<string>(() => undefined),
      );
      await vi.waitFor(async () => {
        expect((await getAiUsage("user-a")).activeRequests).toBe(1);
      });
      await expect(
        runBudgetedAi(
          "user-a",
          { prompt: "blocked", maxOutputTokens: 10 },
          async () => "blocked",
        ),
      ).rejects.toMatchObject({
        extensions: expect.objectContaining({ code: "AI_CONCURRENCY_BUDGET" }),
      });

      // Well before UTC midnight, the lease has run out.
      vi.setSystemTime(new Date("2026-11-11T12:10:00.000Z"));
      expect((await getAiUsage("user-a")).activeRequests).toBe(0);
      await expect(
        runBudgetedAi(
          "user-a",
          { prompt: "after", maxOutputTokens: 10 },
          async () => "after",
        ),
      ).resolves.toMatchObject({ value: "after" });
    });

    it("rejects a third concurrent reservation while two leases are live", async () => {
      vi.stubEnv("AI_MAX_CONCURRENT_PER_USER", "2");
      const gates: Array<() => void> = [];
      const running = [1, 2].map(() =>
        runBudgetedAi(
          "user-a",
          { prompt: "hold", maxOutputTokens: 10 },
          () =>
            new Promise<string>((resolve) => gates.push(() => resolve("ok"))),
        ),
      );
      await vi.waitFor(async () => {
        expect((await getAiUsage("user-a")).activeRequests).toBe(2);
      });
      await expect(
        runBudgetedAi(
          "user-a",
          { prompt: "third", maxOutputTokens: 10 },
          async () => "third",
        ),
      ).rejects.toMatchObject({
        extensions: expect.objectContaining({ code: "AI_CONCURRENCY_BUDGET" }),
      });
      gates.forEach((open) => open());
      await Promise.all(running);
      expect((await getAiUsage("user-a")).activeRequests).toBe(0);
    });
  });

  describe("room for thinking", () => {
    const call = (operation = reserveThinkingTokens) =>
      runBudgetedAi(
        "user-a",
        { prompt: "1234", maxOutputTokens: 9 },
        operation,
      );

    beforeEach(() => {
      vi.stubEnv("AI_DAILY_COST_MICRO_USD", "1000000");
      vi.stubEnv("AI_MAX_CONCURRENT_PER_USER", "50");
    });

    it("is counted before the provider is called", async () => {
      vi.stubEnv("AI_DAILY_TOKEN_BUDGET", "10000");
      const seen: number[] = [];
      await call(async () => {
        const room = await reserveThinkingTokens();
        seen.push(room, (await getAiUsage("user-a")).tokensUsed);
        return room;
      });
      expect(seen).toEqual([AI_THINKING_TOKENS, AI_THINKING_TOKENS + 10]);
    });

    it.each([
      ["token", "AI_DAILY_TOKEN_BUDGET"],
      ["cost", "AI_DAILY_COST_MICRO_USD"],
    ])(
      "is refused past the daily %s limit, and charges nothing",
      async (_name, variable) => {
        vi.stubEnv("AI_DAILY_TOKEN_BUDGET", "1000000");
        vi.stubEnv(variable, "1000");
        await expect(call()).rejects.toMatchObject({
          status: 429,
          detail: expect.stringMatching(/thinks before it answers.*Settings/),
          extensions: expect.objectContaining({ code: "AI_THINKING_BUDGET" }),
        });
        expect(await getAiUsage("user-a")).toMatchObject({
          tokensUsed: 0,
          costMicroUsdUsed: 0,
          activeRequests: 0,
          rejections: 1,
        });
      },
    );

    it("never passes the daily limit with calls at the same time", async () => {
      const limit = 3 * (AI_THINKING_TOKENS + 10) + 200;
      vi.stubEnv("AI_DAILY_TOKEN_BUDGET", String(limit));
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () => call()),
      );
      const granted = results.filter((r) => r.status === "fulfilled").length;
      expect(granted).toBe(3);
      expect((await getAiUsage("user-a")).tokensUsed).toBe(
        3 * (AI_THINKING_TOKENS + 10),
      );
    });

    it("gives nothing outside a budgeted call", async () => {
      await expect(reserveThinkingTokens()).resolves.toBe(0);
    });
  });
});
