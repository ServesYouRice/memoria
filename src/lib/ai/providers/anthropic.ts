import {
  AiUpstreamError,
  answerLimitError,
  joinUrl,
  postJson,
  toBase64,
  withThinkingSetting,
  type AiProviderAdapter,
  type AiProviderConfig,
} from "./types";
import type { AiChatTurn } from "../chat-history";

export const ANTHROPIC_API_VERSION = "2023-06-01";

// Claude 5-generation models think by default, reject sampling parameters and
// take an effort level instead. Built-in AI tasks are short, so ask for little
// thinking and keep the reserved output budget for the answer.
const CLAUDE_5_MODEL = /^claude-(opus|sonnet|haiku|fable|mythos)-5/i;

// They think whenever a request does not say otherwise, and thinking comes out
// of the same limit as the answer. Turning it off costs the user least; how
// differs by model. A date may follow the name, another version may not.
const NOT_ANOTHER_VERSION = "(?!\\d|-\\d{1,2}(?!\\d))";
const THINKING_OFF: [RegExp, { type: string }][] = [
  [
    new RegExp(
      `^claude-(haiku-5-5|opus-5|sonnet-5)${NOT_ANOTHER_VERSION}`,
      "i",
    ),
    { type: "disabled" },
  ],
  // Refuses "disabled"; this is its name for no thinking before the answer.
  [
    new RegExp(`^claude-sonnet-5-5${NOT_ANOTHER_VERSION}`, "i"),
    { type: "between_tools" },
  ],
];

function thinkingOff(model: string) {
  return THINKING_OFF.find(([pattern]) => pattern.test(model))?.[1];
}

// With thinking off, this one may write internal tags into its answer.
const CLAUDE_OPUS_5 = new RegExp(`^claude-opus-5${NOT_ANOTHER_VERSION}`, "i");
const NO_INTERNAL_TAGS =
  "Do not include internal or system XML tags in your response.";

interface MessagesResponse {
  stop_reason?: string | null;
  content?: Array<{ type?: string; text?: string }>;
}

function textFrom(payload: MessagesResponse): string {
  if (payload?.stop_reason === "refusal") {
    throw new AiUpstreamError(
      "anthropic",
      200,
      "The model declined the request",
    );
  }
  if (!Array.isArray(payload?.content)) {
    throw new AiUpstreamError("anthropic", 200, "Response had no content");
  }
  const text = payload.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  if (payload.stop_reason === "max_tokens" && !text.trim()) {
    throw answerLimitError("anthropic");
  }
  return text;
}

/**
 * The Messages API wants turns that alternate and start with the user:
 * leading assistant turns are dropped and same-role neighbours merged, and
 * the new message closes the list.
 */
function alternatingMessages(
  history: AiChatTurn[],
  prompt: string,
): AiChatTurn[] {
  const messages: AiChatTurn[] = [];
  for (const turn of [...history, { role: "user" as const, content: prompt }]) {
    if (messages.length === 0 && turn.role !== "user") continue;
    const last = messages.at(-1);
    if (last && last.role === turn.role) {
      last.content = `${last.content}\n\n${turn.content}`;
    } else {
      messages.push({ role: turn.role, content: turn.content });
    }
  }
  return messages;
}

function postMessages(
  config: AiProviderConfig,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const thinking = thinkingOff(config.model);
  const setting = {
    ...(CLAUDE_5_MODEL.test(config.model)
      ? { output_config: { effort: "low" } }
      : {}),
    ...(thinking ? { thinking } : {}),
  };
  if (CLAUDE_OPUS_5.test(config.model)) {
    body.system = [body.system, NO_INTERNAL_TAGS].filter(Boolean).join("\n\n");
  }
  return withThinkingSetting(
    setting,
    (accepted) =>
      postJson(
        "anthropic",
        joinUrl(config.baseUrl, "v1/messages"),
        {
          "x-api-key": config.apiKey,
          "anthropic-version": ANTHROPIC_API_VERSION,
        },
        { ...body, ...accepted },
        signal,
        config.pinnedIp,
      ) as Promise<MessagesResponse>,
  );
}

/** Anthropic Messages API (`POST /v1/messages`). */
export const anthropicAdapter: AiProviderAdapter = {
  id: "anthropic",
  capabilities: {
    chat: true,
    speechToText: false,
    readImage: true,
    embeddings: false,
  },
  // Every other one of this generation refuses to be told, or is not known.
  alwaysThinks: (model) => CLAUDE_5_MODEL.test(model) && !thinkingOff(model),
  async generateText(config, request) {
    // `temperature` is deliberately not sent: current Claude models reject
    // non-default sampling parameters.
    const payload = await postMessages(
      config,
      {
        model: config.model,
        max_tokens: request.maxTokens,
        system: request.system,
        messages: alternatingMessages(request.history ?? [], request.prompt),
      },
      request.signal,
    );
    return textFrom(payload);
  },
  // Image content blocks; there is no Anthropic speech-to-text endpoint.
  async readImage(config, request) {
    const payload = await postMessages(
      config,
      {
        model: config.model,
        max_tokens: request.maxTokens,
        system: request.system,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: request.mimeType,
                  data: toBase64(request.image),
                },
              },
              { type: "text", text: request.prompt },
            ],
          },
        ],
      },
      request.signal,
    );
    return textFrom(payload);
  },
};
