jest.mock('../../config/environment', () => ({
  __esModule: true,
  default: { apiBaseUrl: 'http://localhost:8550' },
}));

import { authFetch, hasSessionHint, clearSessionHint } from '../api';

function mockResponse(body: unknown, status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers({ 'Content-Type': 'application/json' }),
    clone: () => mockResponse(body, status),
  } as unknown as Response;
}

describe('authFetch concurrent 401 refresh deduplication', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    clearSessionHint();
  });

  afterEach(() => {
    clearSessionHint();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('triggers only one refresh-token call for parallel 401 responses and retries all callers', async () => {
    // Category B (PR #21): authenticated users carry has_session=1 when their 15m access cookie expires
    document.cookie = 'has_session=1; path=/';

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
    document.cookie = 'has_session=1; path=/';

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        return mockResponse({ error: 'Invalid refresh token' }, 401);
      }
      return mockResponse({ code: 'TOKEN_INVALID' }, 401);
    }) as unknown as typeof fetch;

    const res = await authFetch('/api/projects');
    expect(res.status).toBe(401);
    expect(hasSessionHint()).toBe(false);
  });
});

describe('authFetch session hint and refresh guards', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    clearSessionHint();
  });

  afterEach(() => {
    clearSessionHint();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('skips refresh-token call for anonymous visitors without has_session or canRefresh', async () => {
    let refreshCalls = 0;

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        refreshCalls++;
        return mockResponse({ user: { id: 'u1' } }, 200);
      }
      return mockResponse({ code: 'TOKEN_INVALID' }, 401);
    }) as unknown as typeof fetch;

    const res = await authFetch('/api/user/profile');
    expect(res.status).toBe(401);
    expect(refreshCalls).toBe(0);
  });

  it('refreshes once and retries when 401 body includes canRefresh: true without has_session', async () => {
    let refreshCalls = 0;
    let profileCalls = 0;

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        refreshCalls++;
        return mockResponse({ user: { id: 'u1' } }, 200);
      }

      profileCalls++;
      if (profileCalls === 1) {
        return mockResponse({ code: 'TOKEN_INVALID', canRefresh: true }, 401);
      }
      return mockResponse({ id: 'u1' }, 200);
    }) as unknown as typeof fetch;

    const res = await authFetch('/api/user/profile');
    expect(refreshCalls).toBe(1);
    expect(res.status).toBe(200);
  });

  it('does not refresh on 401 from auth login or register endpoints even with has_session=1', async () => {
    document.cookie = 'has_session=1; path=/';
    let refreshCalls = 0;

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        refreshCalls++;
        return mockResponse({ user: { id: 'u1' } }, 200);
      }
      return mockResponse({ error: 'Invalid credentials' }, 401);
    }) as unknown as typeof fetch;

    const loginRes = await authFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const registerRes = await authFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    expect(loginRes.status).toBe(401);
    expect(registerRes.status).toBe(401);
    expect(refreshCalls).toBe(0);
  });

  it.each([
    { label: 'HTTP 429', mode: 'status' as const, status: 429 },
    { label: 'HTTP 503', mode: 'status' as const, status: 503 },
    { label: 'network failure', mode: 'reject' as const, status: 0 },
  ])('preserves has_session across transient refresh outage ($label)', async ({ mode, status }) => {
    document.cookie = 'has_session=1; path=/';
    let refreshCalls = 0;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        refreshCalls++;
        if (mode === 'reject') {
          throw new TypeError('Failed to fetch');
        }
        return mockResponse({ error: 'Service unavailable' }, status);
      }
      return mockResponse({ code: 'TOKEN_INVALID' }, 401);
    }) as unknown as typeof fetch;

    try {
      const res = await authFetch('/api/projects');
      expect(refreshCalls).toBe(1);
      expect(res.status).toBe(401);
      expect(hasSessionHint()).toBe(true);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it.each([400, 401])('clears has_session on definitive refresh rejection (HTTP %i)', async (status) => {
    document.cookie = 'has_session=1; path=/';
    let refreshCalls = 0;

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/refresh-token')) {
        refreshCalls++;
        return mockResponse({ error: 'Invalid refresh token' }, status);
      }
      return mockResponse({ code: 'TOKEN_INVALID' }, 401);
    }) as unknown as typeof fetch;

    const res = await authFetch('/api/projects');
    expect(refreshCalls).toBe(1);
    expect(res.status).toBe(401);
    expect(hasSessionHint()).toBe(false);
  });
});
