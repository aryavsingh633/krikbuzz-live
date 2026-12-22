export interface HealthResult {
  connected: boolean;
  message: string;
}

export const HEALTH_TIMEOUT_MS = 5_000;

/**
 * Queries the backend evaluator health endpoint via a relative /api URL
 * so dev (Vite proxy) and production (Nginx single origin) behave identically.
 * Links caller cancellation with a request timeout so hung requests never spin forever.
 */
export async function checkBackendHealth(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs: number = HEALTH_TIMEOUT_MS,
): Promise<HealthResult> {
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => {
    timeoutController.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);

  const onCallerAbort = () => timeoutController.abort(signal?.reason);
  if (signal?.aborted) {
    timeoutController.abort(signal.reason);
  } else {
    signal?.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const response = await fetchImpl('/api/health', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: timeoutController.signal,
    });

    if (!response.ok) {
      return {
        connected: false,
        message: `Backend returned HTTP ${response.status}`,
      };
    }

    const data: unknown = await response.json();
    if (
      typeof data === 'object' &&
      data !== null &&
      'status' in data &&
      data.status === 'ok'
    ) {
      return {
        connected: true,
        message: 'Backend API connected ({"status":"ok"})',
      };
    }

    return {
      connected: false,
      message: 'Unexpected health response format',
    };
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}
