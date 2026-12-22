jest.mock('../../config/environment', () => ({
  __esModule: true,
  default: { apiBaseUrl: 'http://localhost:8550' },
}));

import { authFetch } from '../api';

function mockResponse(body: unknown, status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers({ 'Content-Type': 'application/json' }),
  } as unknown as Response;
}

describe('authFetch concurrent 401 refresh deduplication', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('triggers only one refresh-token call for parallel 401 responses and retries all callers', async () => {
    let refreshCalls = 0;
    let firstAttempt = true;
    const seenUrls = new Map<string, number>();

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        refreshCalls++;
        // Yield briefly so concurrent 401s overlap while refresh is in flight
        await new Promise(resolve => setTimeout(resolve, 25));
        return mockResponse({ user: { id: 'u1' } }, 200);
      }

      const count = (seenUrls.get(url) ?? 0) + 1;
      seenUrls.set(url, count);
      if (count === 1 && firstAttempt) {
        return mockResponse({ code: 'TOKEN_INVALID' }, 401);
      }

      firstAttempt = false;
      return mockResponse({ ok: true, url }, 200);
    }) as unknown as typeof fetch;

    const [res1, res2, res3] = await Promise.all([
      authFetch('/api/projects'),
      authFetch('/api/thumbnails'),
      authFetch('/api/credits/balance'),
    ]);

    expect(refreshCalls).toBe(1);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res3.status).toBe(200);
  });

  it('returns 401 directly when refresh-token fails', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        return mockResponse({ error: 'Invalid refresh token' }, 401);
      }
      return mockResponse({ code: 'TOKEN_INVALID' }, 401);
    }) as unknown as typeof fetch;

    const res = await authFetch('/api/projects');
    expect(res.status).toBe(401);
  });
});
