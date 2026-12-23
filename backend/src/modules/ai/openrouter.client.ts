import {
  createOpenAiCompatibleClient,
  defaultFetch,
  parseModelJsonObject,
  DEFAULT_MAX_RESPONSE_BYTES,
  type AiClient,
  type AiCompletionRequest,
  type AiCompletionResult,
  type AiMessage,
} from './ai-client.js';
import type { OpenRouterConfig } from './ai.config.js';

export type OpenRouterMessage = AiMessage;
export type OpenRouterCompletionRequest = AiCompletionRequest;
export type OpenRouterCompletionResult = AiCompletionResult;
export type OpenRouterClient = AiClient;

export { DEFAULT_MAX_RESPONSE_BYTES, defaultFetch, parseModelJsonObject };

/**
 * OpenRouter client reusing the shared OpenAI-compatible native `fetch` transport.
 * Preserves full backward compatibility with existing Phase 7 callers and tests.
 */
export function createOpenRouterClient(
  config: Pick<OpenRouterConfig, 'apiKey' | 'baseUrl' | 'appTitle'>,
  fetchFn: typeof fetch = defaultFetch,
): OpenRouterClient {
  return createOpenAiCompatibleClient(
    {
      provider: 'openrouter',
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      appTitle: config.appTitle,
      useMaxCompletionTokens: false,
    },
    fetchFn,
  );
}
