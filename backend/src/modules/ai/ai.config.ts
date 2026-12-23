import type { AppEnv } from '../../config/env.js';
import type { AiProviderName } from './ai.errors.js';

export interface AiModerationProviderConfig {
  readonly provider: AiProviderName;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly moderationModel: string;
  readonly moderationTimeoutMs: number;
  readonly moderationMaxConcurrent: number;
  readonly moderationMaxRequestsPerMinute: number;
  /** Optional non-secret attribution header for OpenRouter. */
  readonly appTitle?: string;
}

/** Backward-compatible alias for existing OpenRouter callers. */
export type OpenRouterConfig = Omit<AiModerationProviderConfig, 'provider'>;

/**
 * Resolves strictly the explicitly configured AI_PROVIDER (`groq` or `openrouter`).
 * Never falls back automatically from one provider to another (prevents unexpected spend
 * and duplicate requests).
 */
export function createAiModerationConfig(
  env: Pick<
    AppEnv,
    | 'aiProvider'
    | 'groqApiKey'
    | 'groqBaseUrl'
    | 'groqModerationModel'
    | 'openRouterApiKey'
    | 'openRouterBaseUrl'
    | 'openRouterModerationModel'
    | 'aiModerationTimeoutMs'
    | 'aiModerationMaxConcurrent'
    | 'aiModerationMaxRequestsPerMinute'
  >,
): AiModerationProviderConfig {
  if (env.aiProvider === 'groq') {
    return {
      provider: 'groq',
      apiKey: env.groqApiKey,
      baseUrl: env.groqBaseUrl.replace(/\/+$/, ''),
      moderationModel: env.groqModerationModel,
      moderationTimeoutMs: env.aiModerationTimeoutMs,
      moderationMaxConcurrent: env.aiModerationMaxConcurrent,
      moderationMaxRequestsPerMinute: env.aiModerationMaxRequestsPerMinute,
    };
  }

  return {
    provider: 'openrouter',
    apiKey: env.openRouterApiKey,
    baseUrl: env.openRouterBaseUrl.replace(/\/+$/, ''),
    moderationModel: env.openRouterModerationModel,
    moderationTimeoutMs: env.aiModerationTimeoutMs,
    moderationMaxConcurrent: env.aiModerationMaxConcurrent,
    moderationMaxRequestsPerMinute: env.aiModerationMaxRequestsPerMinute,
    appTitle: 'Krikbuzz Live',
  };
}

export function createOpenRouterConfig(
  env: Pick<
    AppEnv,
    | 'openRouterApiKey'
    | 'openRouterBaseUrl'
    | 'openRouterModerationModel'
    | 'aiModerationTimeoutMs'
    | 'aiModerationMaxConcurrent'
    | 'aiModerationMaxRequestsPerMinute'
  >,
): OpenRouterConfig {
  return {
    apiKey: env.openRouterApiKey,
    baseUrl: env.openRouterBaseUrl.replace(/\/+$/, ''),
    moderationModel: env.openRouterModerationModel,
    moderationTimeoutMs: env.aiModerationTimeoutMs,
    moderationMaxConcurrent: env.aiModerationMaxConcurrent,
    moderationMaxRequestsPerMinute: env.aiModerationMaxRequestsPerMinute,
    appTitle: 'Krikbuzz Live',
  };
}
