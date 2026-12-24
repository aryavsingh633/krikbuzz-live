import type { AiModerationProviderConfig } from './ai.config.js';
import { createGroqClient } from './groq.client.js';
import { createOpenRouterClient } from './openrouter.client.js';
import { defaultFetch, type AiClient } from './ai-client.js';

/**
 * Creates strictly the single configured AI provider client (`groq` or `openrouter`).
 * Intentionally does NOT fall back across providers to prevent unexpected spend or duplicate calls.
 */
export function createAiClient(
  config: Pick<AiModerationProviderConfig, 'provider' | 'apiKey' | 'baseUrl' | 'appTitle'>,
  fetchFn: typeof fetch = defaultFetch,
): AiClient {
  if (config.provider === 'groq') {
    return createGroqClient(
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      fetchFn,
    );
  }
  return createOpenRouterClient(
    { apiKey: config.apiKey, baseUrl: config.baseUrl, appTitle: config.appTitle },
    fetchFn,
  );
}

export * from './ai-budget.js';
export * from './ai-usage-ledger.js';
export * from './ai.config.js';
export * from './ai.errors.js';
export * from './ai-client.js';
export * from './groq.client.js';
export * from './openrouter.client.js';
