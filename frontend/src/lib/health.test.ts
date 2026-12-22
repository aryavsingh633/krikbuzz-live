import { describe, expect, it, vi } from 'vitest';
import { checkBackendHealth } from './health';

describe('checkBackendHealth', () => {
  it('reports connected when /api/health returns {"status":"ok"}', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await checkBackendHealth(mockFetch);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/health',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(result.connected).toBe(true);
  });

  it('reports disconnected on non-200 status', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('error', { status: 503 }));

    const result = await checkBackendHealth(mockFetch);
    expect(result).toStrictEqual({
      connected: false,
      message: 'Backend returned HTTP 503',
    });
  });

  it('reports disconnected on unexpected JSON shape', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ status: 'degraded' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await checkBackendHealth(mockFetch);
    expect(result.connected).toBe(false);
    expect(result.message).toBe('Unexpected health response format');
  });

  it('propagates network errors so UI displays failure state', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('Failed to fetch'));
    await expect(checkBackendHealth(mockFetch)).rejects.toThrow('Failed to fetch');
  });

  it('aborts hung requests after the configured timeout', async () => {
    const mockFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    });

    await expect(checkBackendHealth(mockFetch, undefined, 25)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  it('cancels immediately when caller aborts', async () => {
    const controller = new AbortController();
    const mockFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Caller aborted', 'AbortError'));
        });
      });
    });

    const promise = checkBackendHealth(mockFetch, controller.signal, 5_000);
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
