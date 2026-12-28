import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolutionMocks = vi.hoisted(() => ({
  resolveAiProvider: vi.fn(),
  markAiCredentialRejected: vi.fn(),
  assertSafeAiBaseUrl: vi.fn(),
}));

vi.mock("@/lib/ai/provider-resolution", () => resolutionMocks);

import {
  generateTags,
  generateText,
  readImageText,
  summarizeCanvas,
} from "@/lib/ai/service";
import {
  AI_THINKING_TOKENS,
  resetAiBudgetForTests,
  runBudgetedAi,
} from "@/lib/ai/budget";
import { AiUpstreamError, answerLimitError } from "@/lib/ai/providers";
import { AiAnswerLimitError, AiProviderError } from "@/lib/ai/errors";
import { ServiceUnavailableError } from "@/lib/errors";

function resolved(overrides: Record<string, unknown> = {}) {
  const adapter = {
    id: "anthropic",
    capabilities: {},
    alwaysThinks: vi.fn().mockReturnValue(false),
    generateText: vi.fn().mockResolvedValue("hello"),
  };
  return {
    source: "user",
    provider: "ANTHROPIC",
    model: "claude-sonnet-5-5",
    apiKey: "sk-ant",
    baseUrl: "https://api.anthropic.com",
    credentialId: "cred-1",
    secretFingerprint: "fp-1",
    adapter,
    capabilities: adapter.capabilities,
    ...overrides,
  };
}

describe("generateText", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves the user's provider and calls its adapter", async () => {
    const provider = resolved();
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);

    await expect(
      generateText({ prompt: "Hi", system: "Sys", userId: "user-1" }),
    ).resolves.toBe("hello");

    expect(resolutionMocks.resolveAiProvider).toHaveBeenCalledWith("user-1");
    expect(resolutionMocks.assertSafeAiBaseUrl).not.toHaveBeenCalled();
    expect(provider.adapter.generateText).toHaveBeenCalledWith(provider, {
      prompt: "Hi",
      system: "Sys",
      temperature: 0.7,
      maxTokens: 500,
      signal: undefined,
    });
  });

  it("validates a custom saved base URL before calling it", async () => {
    resolutionMocks.resolveAiProvider.mockResolvedValue(
      resolved({
        provider: "OPENAI_COMPAT",
        baseUrl: "https://llm.example.com/v1",
      }),
    );
    resolutionMocks.assertSafeAiBaseUrl.mockRejectedValue(
      new ServiceUnavailableError("blocked"),
    );

    await expect(
      generateText({ prompt: "Hi", userId: "user-1" }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(resolutionMocks.assertSafeAiBaseUrl).toHaveBeenCalledWith(
      "https://llm.example.com/v1",
    );
  });

  it("propagates 'AI not configured'", async () => {
    resolutionMocks.resolveAiProvider.mockRejectedValue(
      new ServiceUnavailableError("AI not configured."),
    );
    await expect(generateText({ prompt: "Hi" })).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
  });

  it("flags a saved key the provider rejects", async () => {
    const provider = resolved();
    provider.adapter.generateText.mockRejectedValue(
      new AiUpstreamError("anthropic", 401, "Provider returned HTTP 401"),
    );
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);

    const error = await generateText({ prompt: "Hi", userId: "user-1" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).detail).toMatch(/Settings/);
    expect(resolutionMocks.markAiCredentialRejected).toHaveBeenCalledWith(
      "cred-1",
      "fp-1",
    );
  });

  it("does not flag the key on a provider 403", async () => {
    const provider = resolved();
    provider.adapter.generateText.mockRejectedValue(
      new AiUpstreamError("anthropic", 403, "Provider returned HTTP 403"),
    );
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);

    await expect(
      generateText({ prompt: "Hi", userId: "user-1" }),
    ).rejects.toMatchObject({ status: 502 });
    expect(resolutionMocks.markAiCredentialRejected).not.toHaveBeenCalled();
  });

  it("maps other upstream failures to a 502 without flagging the key", async () => {
    const provider = resolved();
    provider.adapter.generateText.mockRejectedValue(
      new AiUpstreamError("anthropic", 529, "Provider returned HTTP 529"),
    );
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);

    await expect(
      generateText({ prompt: "Hi", userId: "user-1" }),
    ).rejects.toMatchObject({ status: 502 });
    expect(resolutionMocks.markAiCredentialRejected).not.toHaveBeenCalled();
  });

  it("passes the user through tags and summaries", async () => {
    const provider = resolved();
    provider.adapter.generateText.mockResolvedValue("a, b");
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);

    await expect(generateTags("content", "user-2")).resolves.toEqual([
      "a",
      "b",
    ]);
    await summarizeCanvas(
      [{ type: "NOTE", content: { text: "note" } }],
      "user-3",
    );
    expect(resolutionMocks.resolveAiProvider).toHaveBeenNthCalledWith(
      1,
      "user-2",
    );
    expect(resolutionMocks.resolveAiProvider).toHaveBeenNthCalledWith(
      2,
      "user-3",
    );
  });
});

describe("providerFailure credential flagging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function readImageProvider(status: number) {
    const provider = resolved({
      capabilities: {
        chat: true,
        speechToText: false,
        readImage: true,
        embeddings: false,
      },
    });
    (provider.adapter as Record<string, unknown>).readImage = vi
      .fn()
      .mockRejectedValue(
        new AiUpstreamError(
          "anthropic",
          status,
          `Provider returned HTTP ${status}`,
        ),
      );
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);
  }

  const read = () =>
    readImageText({
      userId: "user-1",
      image: new Uint8Array([1]),
      mimeType: "image/png",
      prompt: "Read",
      system: "s",
      maxTokens: 10,
    });

  it("leaves the key alone on a 403", async () => {
    readImageProvider(403);
    await expect(read()).rejects.toBeInstanceOf(AiProviderError);
    expect(resolutionMocks.markAiCredentialRejected).not.toHaveBeenCalled();
  });

  it("flags the secret that failed on a 401", async () => {
    readImageProvider(401);
    await expect(read()).rejects.toMatchObject({
      detail: expect.stringMatching(/rejected the saved key/),
    });
    expect(resolutionMocks.markAiCredentialRejected).toHaveBeenCalledWith(
      "cred-1",
      "fp-1",
    );
  });

  it("says so when the model spent the whole limit on thinking", async () => {
    readImageProvider(200);
    const provider = await resolutionMocks.resolveAiProvider();
    provider.adapter.readImage.mockRejectedValue(answerLimitError("anthropic"));
    await expect(read()).rejects.toBeInstanceOf(AiAnswerLimitError);
    expect(resolutionMocks.markAiCredentialRejected).not.toHaveBeenCalled();
  });
});

describe("answer limits of models that always think", () => {
  const send = (provider: ReturnType<typeof resolved>) => {
    resolutionMocks.resolveAiProvider.mockResolvedValue(provider);
    return runBudgetedAi("user-1", { prompt: "Hi", maxOutputTokens: 80 }, () =>
      generateText({ prompt: "Hi", userId: "user-1", maxTokens: 80 }),
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetAiBudgetForTests();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("raises the limit for them only", async () => {
    const plain = resolved();
    const plainRun = await send(plain);
    expect(plain.adapter.generateText.mock.calls[0]![1].maxTokens).toBe(80);
    expect(plainRun.usage!.tokensUsed).toBe(81);

    resetAiBudgetForTests();
    const thinker = resolved();
    thinker.adapter.alwaysThinks.mockReturnValue(true);
    const run = await send(thinker);
    expect(thinker.adapter.generateText.mock.calls[0]![1].maxTokens).toBe(
      80 + AI_THINKING_TOKENS,
    );
    expect(run.usage!.tokensUsed).toBe(81 + AI_THINKING_TOKENS);
  });

  it("raises the limit for reading an image too", async () => {
    const readImage = vi.fn().mockResolvedValue("text");
    const run = (thinks: boolean) => {
      const provider = resolved({
        capabilities: {
          chat: true,
          speechToText: false,
          readImage: true,
          embeddings: false,
        },
      });
      Object.assign(provider.adapter, { readImage });
      provider.adapter.alwaysThinks.mockReturnValue(thinks);
      resolutionMocks.resolveAiProvider.mockResolvedValue(provider);
      return runBudgetedAi(
        "user-1",
        { prompt: "Read", maxOutputTokens: 900 },
        () =>
          readImageText({
            userId: "user-1",
            image: new Uint8Array([1]),
            mimeType: "image/png",
            prompt: "Read",
            system: "s",
            maxTokens: 900,
          }),
      );
    };
    await run(false);
    expect(readImage.mock.calls[0]![1].maxTokens).toBe(900);
    await run(true);
    expect(readImage.mock.calls[1]![1].maxTokens).toBe(
      900 + AI_THINKING_TOKENS,
    );
  });

  it("sends nothing when the daily limit has no room", async () => {
    vi.stubEnv("AI_DAILY_TOKEN_BUDGET", "1000");
    const thinker = resolved();
    thinker.adapter.alwaysThinks.mockReturnValue(true);
    await expect(send(thinker)).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: "AI_THINKING_BUDGET" }),
    });
    expect(thinker.adapter.generateText).not.toHaveBeenCalled();
  });
});
