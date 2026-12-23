export type AiProviderName = 'groq' | 'openrouter';

export type AiErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_TIMEOUT'
  | 'AI_NETWORK_ERROR'
  | 'AI_RATE_LIMITED'
  | 'AI_HTTP_ERROR'
  | 'AI_UNSUPPORTED_FORMAT'
  | 'AI_INVALID_RESPONSE'
  | 'AI_CONCURRENCY_LIMITED';

/**
 * Typed error raised by the AI provider client layer.
 * Carries strictly safe diagnostic metadata (provider, error code, HTTP status, safe reason).
 * Never embeds API keys, Authorization headers, raw chat messages, or raw response bodies.
 */
export class AiProviderError extends Error {
  readonly code: AiErrorCode;
  readonly retryable: boolean;
  readonly statusCode: number | null;
  readonly provider: AiProviderName | null;
  readonly safeDetail: string | null;
  readonly retryAfterMs: number | null;

  constructor(
    code: AiErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      statusCode?: number | null;
      provider?: AiProviderName | null;
      safeDetail?: string | null;
      retryAfterMs?: number | null;
    },
  ) {
    super(message);
    this.name = 'AiProviderError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.statusCode = options?.statusCode ?? null;
    this.provider = options?.provider ?? null;
    this.safeDetail = options?.safeDetail ?? null;
    this.retryAfterMs = options?.retryAfterMs ?? null;
  }
}
