import type { InningsSummaryApiResponse } from '../types/realtime';

// Context-safe wrapper prevents Chrome "Illegal invocation" when passing native fetch around.
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/**
 * Fetches AI innings summaries (current or explicit historical match cycle).
 * GET /api/matches/:id/innings-summaries[?cycle=<cycleNumber>]
 */
export async function fetchInningsSummariesRequest(
  matchId: string,
  cycleNumber?: number,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<InningsSummaryApiResponse> {
  const params = new URLSearchParams();
  if (cycleNumber !== undefined && Number.isSafeInteger(cycleNumber) && cycleNumber >= 1) {
    params.set('cycle', String(cycleNumber));
  }
  const qs = params.toString();
  const url = `/api/matches/${encodeURIComponent(matchId)}/innings-summaries${qs ? `?${qs}` : ''}`;
  const runFetch = fetchFn;
  const res = await runFetch(url, { method: 'GET', cache: 'no-store', signal });
  if (!res.ok) {
    let message = `Unable to load innings summaries (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { error?: string };
      if (typeof body.error === 'string' && body.error.trim().length > 0) {
        message = body.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(message);
  }
  return (await res.json()) as InningsSummaryApiResponse;
}
