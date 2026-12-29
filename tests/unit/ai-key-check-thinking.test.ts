/** The key check through the real adapters, with the provider's own replies. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai/budget", () => ({
  runBudgetedAi: async (
    _user: string,
    _input: unknown,
    run: () => Promise<unknown>,
  ) => ({ value: await run(), usage: null }),
}));
vi.mock("@/lib/ai/provider-resolution", () => ({
  assertSafeAiBaseUrl: vi.fn(),
}));

import { AI_KEY_MESSAGES, checkAiKey } from "@/lib/ai/key-check";

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const refusal = (message: string) => reply(400, { error: { message } });
const check = () =>
  checkAiKey({
    userId: "user-1",
    provider: "ANTHROPIC",
    model: "claude-haiku-5-5",
    apiKey: "k",
    baseUrl: null,
  });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("checking a key whose model refuses the thinking setting", () => {
  const refused = "thinking.type: 'disabled' is not supported for this model";

  it("says the key works when the model answers without the setting", async () => {
    fetchMock
      .mockResolvedValueOnce(refusal(refused))
      .mockResolvedValueOnce(
        reply(200, { content: [{ type: "text", text: "OK" }] }),
      );
    expect(await check()).toEqual({ ok: true, message: AI_KEY_MESSAGES.ok });
  });

  it("says so too when the model then spends the tiny limit on thinking", async () => {
    fetchMock
      .mockResolvedValueOnce(refusal(refused))
      .mockResolvedValueOnce(
        reply(200, { stop_reason: "max_tokens", content: [] }),
      );
    expect(await check()).toEqual({ ok: true, message: AI_KEY_MESSAGES.ok });
  });

  it.each([
    ["Your credit balance is too low", "no-credit"],
    ["The model does not exist", "model-unavailable"],
    ["thinking is required for this model", "model-setting"],
  ] as const)(
    "names the second reply's reason: %s",
    async (message, problem) => {
      fetchMock
        .mockResolvedValueOnce(refusal(refused))
        .mockResolvedValueOnce(refusal(message));
      expect(await check()).toEqual({
        ok: false,
        problem,
        message: AI_KEY_MESSAGES[problem],
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});
