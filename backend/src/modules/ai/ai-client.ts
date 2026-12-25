import { isPlainObject } from '../../utils/validators.js';
import { AiProviderError, type AiProviderName } from './ai.errors.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

export type AiReasoningEffort = 'low' | 'medium' | 'high';

export interface AiMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiCompletionRequest {
  model: string;
  messages: AiMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs: number;
  maxResponseBytes?: number;
  /** Optional reasoning effort hint (sent only when supported by the provider/model). */
  reasoningEffort?: AiReasoningEffort;
  responseFormat?:
    | { type: 'json_object' }
    | {
        type: 'json_schema';
        json_schema: {
          name: string;
          strict: boolean;
          schema: Record<string, unknown>;
        };
      };
}

export interface AiCompletionResult {
  content: string;
  model: string;
  provider: AiProviderName;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

export interface AiClient {
  readonly provider: AiProviderName;
  completeChat(request: AiCompletionRequest): Promise<AiCompletionResult>;
}

export interface OpenAiCompatibleClientConfig {
  readonly provider: AiProviderName;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly appTitle?: string;
  /** Groq uses `max_completion_tokens`; OpenRouter uses `max_tokens`. */
  readonly useMaxCompletionTokens?: boolean;
  /** Optional hook to supply provider-specific defaults (e.g. reasoning_effort for gpt-oss). */
  readonly defaultReasoningEffortForModel?: (model: string) => AiReasoningEffort | undefined;
}

/**
 * Context-safe wrapper around global fetch so injectable dependencies never fail with
 * WebIDL "Illegal invocation" when stored on objects or passed between modules.
 */
export const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/**
 * Extracts a JSON object from a model's text response, tolerating optional ```json fences.
 * Throws AiProviderError(AI_INVALID_RESPONSE) if parsing fails.
 */
export function parseModelJsonObject(
  raw: string,
  provider: AiProviderName | null = null,
): Record<string, unknown> {
  const trimmed = raw.trim();
  const fencedMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const jsonText = fencedMatch ? fencedMatch[1]!.trim() : trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new AiProviderError('AI_INVALID_RESPONSE', 'Model returned invalid JSON', {
      provider,
      safeDetail: 'NON_JSON_CONTENT',
    });
  }
  if (!isPlainObject(parsed)) {
    throw new AiProviderError('AI_INVALID_RESPONSE', 'Model did not return a JSON object', {
      provider,
      safeDetail: 'NOT_JSON_OBJECT',
    });
  }
  return parsed;
}

/**
 * Reads an HTTP response body up to `maxBytes` while respecting the active AbortSignal.
 * Prevents oversized or slow-dripping upstream bodies from exhausting RAM or hanging permits.
 */
async function readBoundedBodyText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  provider: AiProviderName,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      void response.body?.cancel().catch(() => undefined);
      throw new AiProviderError(
        'AI_INVALID_RESPONSE',
        `AI provider response exceeded ${maxBytes} bytes`,
        { statusCode: response.status, provider, safeDetail: 'RESPONSE_TOO_LARGE' },
      );
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new AiProviderError(
        'AI_INVALID_RESPONSE',
        `AI provider response exceeded ${maxBytes} bytes`,
        { statusCode: response.status, provider, safeDetail: 'RESPONSE_TOO_LARGE' },
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        throw new AiProviderError('AI_TIMEOUT', 'AI provider response body timed out', {
          retryable: true,
          provider,
          safeDetail: 'BODY_TIMEOUT',
        });
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new AiProviderError(
          'AI_INVALID_RESPONSE',
          `AI provider response exceeded ${maxBytes} bytes`,
          { statusCode: response.status, provider, safeDetail: 'RESPONSE_TOO_LARGE' },
        );
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }

  return Buffer.concat(chunks).toString('utf8');
}

function assertSafeBaseUrl(rawUrl: string, provider: AiProviderName): string {
  const normalized = rawUrl.replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new AiProviderError('AI_NOT_CONFIGURED', `Invalid ${provider} base URL`, {
      provider,
      safeDetail: 'INVALID_BASE_URL',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiProviderError('AI_NOT_CONFIGURED', `Unsupported ${provider} base URL protocol`, {
      provider,
      safeDetail: 'INVALID_PROTOCOL',
    });
  }
  if (parsed.username || parsed.password) {
    throw new AiProviderError('AI_NOT_CONFIGURED', `${provider} base URL must not embed credentials`, {
      provider,
      safeDetail: 'EMBEDDED_CREDENTIALS',
    });
  }
  return normalized;
}

/**
 * Classifies HTTP 400 error bodies into allowlisted diagnostic labels WITHOUT ever returning
 * or logging raw provider text (prevents leaking echoed prompts, headers, or sensitive details).
 */
async function classifyBadRequestSafely(
  response: Response,
  signal: AbortSignal,
  provider: AiProviderName,
): Promise<{
  code: 'AI_UNSUPPORTED_FORMAT' | 'AI_NOT_CONFIGURED' | 'AI_HTTP_ERROR';
  safeDetail: string;
}> {
  try {
    const text = (await readBoundedBodyText(response, 8 * 1024, signal, provider)).toLowerCase();
    if (
      text.includes('response_format') ||
      text.includes('json_schema') ||
      text.includes('structured output')
    ) {
      return { code: 'AI_UNSUPPORTED_FORMAT', safeDetail: 'UNSUPPORTED_RESPONSE_FORMAT' };
    }
    if (text.includes('reasoning_effort') || text.includes('reasoning_format')) {
      return { code: 'AI_UNSUPPORTED_FORMAT', safeDetail: 'UNSUPPORTED_REASONING_PARAM' };
    }
    if (text.includes('model_not_found') || text.includes('does not exist')) {
      return { code: 'AI_NOT_CONFIGURED', safeDetail: 'MODEL_NOT_FOUND' };
    }
    return { code: 'AI_HTTP_ERROR', safeDetail: 'BAD_REQUEST' };
  } catch {
    return { code: 'AI_HTTP_ERROR', safeDetail: 'BAD_REQUEST' };
  }
}

/**
 * Shared OpenAI-compatible chat completions transport using native `fetch`.
 * Reused by both Groq and OpenRouter without external SDKs.
 * - Timeout covers BOTH response headers AND bounded body consumption.
 * - Caps response body size (`64 KB`) to prevent memory exhaustion.
 * - Never logs or exposes API keys, Authorization headers, raw prompts, or raw error bodies.
 */
export function createOpenAiCompatibleClient(
  config: OpenAiCompatibleClientConfig,
  fetchFn: typeof fetch = defaultFetch,
): AiClient {
  const { provider } = config;
  const normalizedBaseUrl = assertSafeBaseUrl(config.baseUrl, provider);

  return {
    provider,

    async completeChat(request: AiCompletionRequest): Promise<AiCompletionResult> {
      const apiKey = config.apiKey.trim();
      const model = request.model.trim();
      if (!apiKey) {
        throw new AiProviderError(
          'AI_NOT_CONFIGURED',
          `${provider} API key is not configured`,
          { retryable: false, provider, safeDetail: 'MISSING_API_KEY' },
        );
      }
      if (!model) {
        throw new AiProviderError(
          'AI_NOT_CONFIGURED',
          `${provider} model is not configured`,
          { retryable: false, provider, safeDetail: 'MISSING_MODEL' },
        );
      }

      const maxResponseBytes = request.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, request.timeoutMs);
      timer.unref?.();

      const body: Record<string, unknown> = {
        model,
        messages: request.messages,
        temperature: request.temperature ?? 0,
      };
      const maxTokens = request.maxTokens ?? 128;
      if (config.useMaxCompletionTokens) {
        body.max_completion_tokens = maxTokens;
      } else {
        body.max_tokens = maxTokens;
      }

      const reasoningEffort =
        request.reasoningEffort ?? config.defaultReasoningEffortForModel?.(model);
      if (reasoningEffort) {
        body.reasoning_effort = reasoningEffort;
      }

      if (request.responseFormat) {
        body.response_format = request.responseFormat;
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      };
      if (config.appTitle) {
        headers['X-Title'] = config.appTitle;
      }

      let rawText: string;
      let responseStatus: number;

      try {
        const runFetch = fetchFn;
        let response: Response;
        try {
          response = await runFetch(`${normalizedBaseUrl}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch (err) {
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw new AiProviderError(
              'AI_TIMEOUT',
              `${provider} request timed out after ${request.timeoutMs}ms`,
              { retryable: true, provider, safeDetail: 'HEADER_TIMEOUT' },
            );
          }
          throw new AiProviderError('AI_NETWORK_ERROR', `${provider} network request failed`, {
            retryable: true,
            provider,
            safeDetail: 'NETWORK_ERROR',
          });
        }

        responseStatus = response.status;
        if (responseStatus === 429) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          void response.body?.cancel().catch(() => undefined);
          throw new AiProviderError('AI_RATE_LIMITED', `${provider} rate limit exceeded`, {
            retryable: true,
            statusCode: 429,
            provider,
            safeDetail: 'PROVIDER_RATE_LIMITED',
            retryAfterMs,
          });
        }
        if (responseStatus === 401 || responseStatus === 403) {
          void response.body?.cancel().catch(() => undefined);
          throw new AiProviderError(
            'AI_HTTP_ERROR',
            `${provider} authentication/authorization failed (HTTP ${responseStatus})`,
            {
              retryable: false,
              statusCode: responseStatus,
              provider,
              safeDetail: responseStatus === 401 ? 'INVALID_API_KEY' : 'FORBIDDEN',
            },
          );
        }
        if (responseStatus === 400) {
          const classified = await classifyBadRequestSafely(response, controller.signal, provider);
          throw new AiProviderError(
            classified.code,
            `${provider} rejected request (HTTP 400)`,
            {
              retryable: false,
              statusCode: 400,
              provider,
              safeDetail: classified.safeDetail,
            },
          );
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new AiProviderError(
            'AI_HTTP_ERROR',
            `${provider} returned HTTP ${responseStatus}`,
            {
              retryable: responseStatus >= 500,
              statusCode: responseStatus,
              provider,
              safeDetail: responseStatus >= 500 ? 'PROVIDER_SERVER_ERROR' : 'HTTP_ERROR',
            },
          );
        }

        try {
          rawText = await readBoundedBodyText(response, maxResponseBytes, controller.signal, provider);
        } catch (err) {
          if (err instanceof AiProviderError) throw err;
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw new AiProviderError(
              'AI_TIMEOUT',
              `${provider} response body timed out after ${request.timeoutMs}ms`,
              { retryable: true, provider, safeDetail: 'BODY_TIMEOUT' },
            );
          }
          throw new AiProviderError('AI_NETWORK_ERROR', `Failed reading ${provider} response body`, {
            retryable: true,
            statusCode: responseStatus,
            provider,
            safeDetail: 'BODY_READ_ERROR',
          });
        }
      } finally {
        clearTimeout(timer);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new AiProviderError('AI_INVALID_RESPONSE', `${provider} returned non-JSON body`, {
          statusCode: responseStatus,
          provider,
          safeDetail: 'INVALID_ENVELOPE_JSON',
        });
      }

      if (!isPlainObject(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
        throw new AiProviderError(
          'AI_INVALID_RESPONSE',
          `${provider} response missing choices`,
          { statusCode: responseStatus, provider, safeDetail: 'MISSING_CHOICES' },
        );
      }

      const firstChoice = payload.choices[0];
      if (!isPlainObject(firstChoice) || !isPlainObject(firstChoice.message)) {
        throw new AiProviderError(
          'AI_INVALID_RESPONSE',
          `${provider} choice missing message object`,
          { statusCode: responseStatus, provider, safeDetail: 'MISSING_MESSAGE' },
        );
      }

      const content = firstChoice.message.content;
      if (typeof content !== 'string' || content.trim().length === 0) {
        throw new AiProviderError(
          'AI_INVALID_RESPONSE',
          `${provider} message content is empty or invalid`,
          { statusCode: responseStatus, provider, safeDetail: 'EMPTY_CONTENT' },
        );
      }

      const resolvedModel =
        typeof payload.model === 'string' && payload.model.trim().length > 0
          ? payload.model.trim()
          : model;

      let totalTokens: number | undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let reasoningTokens: number | undefined;
      if (isPlainObject(payload.usage)) {
        const readTok = (v: unknown): number | undefined =>
          typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
        totalTokens = readTok(payload.usage.total_tokens);
        inputTokens = readTok(payload.usage.prompt_tokens);
        outputTokens = readTok(payload.usage.completion_tokens);
        if (isPlainObject(payload.usage.completion_tokens_details)) {
          reasoningTokens = readTok(payload.usage.completion_tokens_details.reasoning_tokens);
        }
      }

      return {
        content,
        model: resolvedModel,
        provider,
        totalTokens,
        inputTokens,
        outputTokens,
        reasoningTokens,
      };
    },
  };
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000);
    }
    return null;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
}
