import {
  createOpenAiCompatibleClient,
  defaultFetch,
  type AiClient,
  type AiReasoningEffort,
} from './ai-client.js';

export interface GroqClientConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

/**
 * Selects safe low reasoning effort for Groq's `openai/gpt-oss-*` reasoning models so
 * moderation stays fast and does not exhaust completion tokens on long internal thoughts.
 * Returns undefined for non-reasoning models so Groq never rejects unsupported params.
 */
export function resolveGroqReasoningEffort(model: string): AiReasoningEffort | undefined {
  return model.trim().toLowerCase().startsWith('openai/gpt-oss-') ? 'low' : undefined;
}

/**
 * Groq OpenAI-compatible client (`POST <baseUrl>/chat/completions`).
 * Uses `max_completion_tokens` per Groq's API contract and reuses the shared bounded fetch transport.
 */
export function createGroqClient(
  config: GroqClientConfig,
  fetchFn: typeof fetch = defaultFetch,
): AiClient {
  return createOpenAiCompatibleClient(
    {
      provider: 'groq',
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      useMaxCompletionTokens: true,
      defaultReasoningEffortForModel: resolveGroqReasoningEffort,
    },
    fetchFn,
  );
}
