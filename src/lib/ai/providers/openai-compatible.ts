import { ModelProvider } from "@/generated/prisma/client";
import {
  AiUpstreamError,
  answerLimitError,
  joinUrl,
  postForm,
  postJson,
  toBase64,
  type AiProviderAdapter,
  type AiProviderConfig,
} from "./types";

// OpenAI reasoning models reject `max_tokens` and non-default temperatures.
const OPENAI_REASONING_MODEL = /^(o\d|gpt-5)/i;

// OpenAI models that take the effort "none"; those before gpt-5.1 do not.
const OPENAI_NO_THINKING_MODEL = /^gpt-(5\.\d|6-luna)/i;
// "pro" takes only high effort, and the chat models do not reason.
const OPENAI_FIXED_EFFORT_MODEL = /-(pro|chat|codex)\b/i;
const GEMINI_NO_THINKING_MODEL = /^(models\/)?gemini-2\.5-flash/i;
const GEMINI_THINKING_MODEL = /^(models\/)?gemini-(2\.5|[3-9]|helium)/i;

/**
 * Thinking counts toward the token limit, and built-in AI tasks ask for short
 * answers (80 tokens for tags), so a model that thinks at its default effort
 * can use up the limit before it answers. Ask for no thinking where the model
 * allows that and for little where it does not. OpenRouter and self-hosted
 * servers get nothing: what the model behind them accepts is unknown.
 */
function reasoningEffort(
  config: Pick<AiProviderConfig, "provider" | "model">,
): "none" | "low" | undefined {
  const { provider, model } = config;
  if (provider === ModelProvider.OPENAI) {
    if (OPENAI_FIXED_EFFORT_MODEL.test(model)) return undefined;
    if (OPENAI_NO_THINKING_MODEL.test(model)) return "none";
    if (OPENAI_REASONING_MODEL.test(model)) return "low";
  }
  if (provider === ModelProvider.GEMINI) {
    if (GEMINI_NO_THINKING_MODEL.test(model)) return "none";
    if (GEMINI_THINKING_MODEL.test(model)) return "low";
  }
  return undefined;
}

/**
 * Models with thinking that has no off switch: those that get the effort
 * "low", and OpenAI's "pro" and "codex" models. Unknown for OpenRouter and
 * self-hosted servers, so never claimed there.
 */
function alwaysThinks(model: string, provider: ModelProvider): boolean {
  return (
    reasoningEffort({ provider, model }) === "low" ||
    (provider === ModelProvider.OPENAI &&
      OPENAI_REASONING_MODEL.test(model) &&
      /-(pro|codex)\b/i.test(model))
  );
}

/** The answer's token limit, and the effort that leaves room for it. */
function answerLimit(config: AiProviderConfig, maxTokens: number) {
  const effort = reasoningEffort(config);
  return {
    ...(config.provider === ModelProvider.OPENAI
      ? { max_completion_tokens: maxTokens }
      : { max_tokens: maxTokens }),
    ...(effort ? { reasoning_effort: effort } : {}),
  };
}

interface ChatCompletionResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: string | null };
  }>;
}

interface TranscriptionResponse {
  text?: string;
}

/**
 * The chat model is not a speech model, so transcription uses its own: OpenAI's
 * current small transcription model, or `whisper-1` (the name local Whisper
 * servers such as LocalAI and speaches answer to). AI_TRANSCRIPTION_MODEL
 * overrides both.
 */
export function transcriptionModelFor(provider: ModelProvider): string {
  const configured = process.env.AI_TRANSCRIPTION_MODEL?.trim();
  if (configured) return configured;
  return provider === ModelProvider.OPENAI
    ? "gpt-4o-mini-transcribe"
    : "whisper-1";
}

interface EmbeddingResponse {
  data?: Array<{ index?: number; embedding?: unknown }>;
}

function authHeaders(config: AiProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.apiKey}`,
  };
  if (config.provider === ModelProvider.OPENROUTER) {
    headers["x-title"] = "Memoria";
  }
  return headers;
}

function messageContent(payload: ChatCompletionResponse): string {
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content;
  if (choice?.finish_reason === "length" && !content?.trim()) {
    throw answerLimitError("openai-compatible");
  }
  if (typeof content !== "string") {
    throw new AiUpstreamError(
      "openai-compatible",
      200,
      "Response had no message content",
    );
  }
  return content;
}

/**
 * OpenAI Chat Completions. Gemini, OpenRouter and local/self-hosted servers
 * (Ollama, vLLM, LM Studio) are reached through the same wire format at their
 * OpenAI-compatible base URLs.
 */
export const openAiCompatibleAdapter: AiProviderAdapter = {
  id: "openai-compatible",
  capabilities: {
    chat: true,
    speechToText: true,
    readImage: true,
    embeddings: true,
  },
  alwaysThinks,
  async generateText(config, request) {
    const isOpenAi = config.provider === ModelProvider.OPENAI;
    const reasoning = isOpenAi && OPENAI_REASONING_MODEL.test(config.model);
    const body: Record<string, unknown> = {
      model: config.model,
      messages: [
        { role: "system", content: request.system },
        ...(request.history ?? []).map(({ role, content }) => ({
          role,
          content,
        })),
        { role: "user", content: request.prompt },
      ],
      ...answerLimit(config, request.maxTokens),
    };
    if (!reasoning && request.temperature !== undefined) {
      body.temperature = request.temperature;
    }

    const headers = authHeaders(config);

    const payload = (await postJson(
      "openai-compatible",
      joinUrl(config.baseUrl, "chat/completions"),
      headers,
      body,
      request.signal,
      config.pinnedIp,
    )) as ChatCompletionResponse;
    return messageContent(payload);
  },
  async transcribeAudio(config, request) {
    const form = new FormData();
    form.append("model", transcriptionModelFor(config.provider));
    form.append("response_format", "json");
    form.append(
      "file",
      new Blob([new Uint8Array(request.audio)], { type: request.mimeType }),
      request.filename,
    );
    const payload = (await postForm(
      "openai-compatible",
      joinUrl(config.baseUrl, "audio/transcriptions"),
      authHeaders(config),
      form,
      request.signal,
      config.pinnedIp,
    )) as TranscriptionResponse;
    if (typeof payload?.text !== "string") {
      throw new AiUpstreamError(
        "openai-compatible",
        200,
        "Transcription had no text",
      );
    }
    return payload.text;
  },
  async readImage(config, request) {
    const body: Record<string, unknown> = {
      model: config.model,
      messages: [
        { role: "system", content: request.system },
        {
          role: "user",
          content: [
            { type: "text", text: request.prompt },
            {
              type: "image_url",
              image_url: {
                url: `data:${request.mimeType};base64,${toBase64(request.image)}`,
              },
            },
          ],
        },
      ],
      ...answerLimit(config, request.maxTokens),
    };
    const payload = (await postJson(
      "openai-compatible",
      joinUrl(config.baseUrl, "chat/completions"),
      authHeaders(config),
      body,
      request.signal,
      config.pinnedIp,
    )) as ChatCompletionResponse;
    return messageContent(payload);
  },
  async embed(config, request) {
    const payload = (await postJson(
      "openai-compatible",
      joinUrl(config.baseUrl, "embeddings"),
      authHeaders(config),
      { model: request.model, input: request.input },
      request.signal,
      config.pinnedIp,
    )) as EmbeddingResponse;
    const rows = Array.isArray(payload?.data) ? [...payload.data] : [];
    rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = rows.map((row) => row.embedding);
    if (
      vectors.length !== request.input.length ||
      !vectors.every(
        (vector): vector is number[] =>
          Array.isArray(vector) &&
          vector.length > 0 &&
          vector.every((value) => typeof value === "number"),
      )
    ) {
      throw new AiUpstreamError(
        "openai-compatible",
        200,
        "Response had no usable embeddings",
      );
    }
    return vectors;
  },
};
