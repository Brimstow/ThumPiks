import {
  POST_AUTH_REDIRECT_STORAGE_KEY,
  POST_AUTH_REDIRECT_TTL_MS,
  clearPostAuthRedirect,
  consumePostAuthRedirect,
  extractForwardableFromState,
  extractRedirectFromState,
  getSafeRedirectPath,
  resolvePostAuthDestination,
  savePostAuthRedirect,
} from '../safeRedirect';

describe('getSafeRedirectPath', () => {
  it('allows valid relative paths with query strings and hashes', () => {
    expect(getSafeRedirectPath('/dashboard')).toBe('/dashboard');
    expect(getSafeRedirectPath('/dashboard/editor?id=42#canvas')).toBe(
      '/dashboard/editor?id=42#canvas'
    );
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'empty string', value: '' },
    { label: 'number', value: 123 },
    { label: 'protocol-relative root', value: '//evil.com' },
    { label: 'protocol-relative with path', value: '//evil.com/path' },
    { label: 'leading slash backslash', value: '/\\evil.com' },
    { label: 'leading backslash', value: '\\evil.com' },
    { label: 'https external URL', value: 'https://evil.com/phish' },
    { label: 'http external URL', value: 'http://evil.com' },
    { label: 'javascript URI', value: 'javascript:alert(1)' },
    { label: 'missing leading slash', value: 'dashboard/editor' },
    { label: 'login path', value: '/login' },
    { label: 'login path with query', value: '/login?foo=1' },
    { label: 'register path', value: '/register' },
  ])('falls back to /dashboard for unsafe or invalid input ($label)', ({ value }) => {
    expect(getSafeRedirectPath(value)).toBe('/dashboard');
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'empty string', value: '' },
    { label: 'number', value: 123 },
    { label: 'protocol-relative URL', value: '//evil.com/path' },
    { label: 'slash backslash', value: '/\\evil.com' },
    { label: 'external URL', value: 'https://evil.com/phish' },
    { label: 'javascript URI', value: 'javascript:alert(1)' },
    { label: 'missing leading slash', value: 'dashboard/editor' },
    { label: 'login loop path', value: '/login?foo=1' },
    { label: 'register loop path', value: '/register' },
  ])('respects custom fallback for unsafe or invalid input ($label)', ({ value }) => {
    expect(getSafeRedirectPath(value, '/home')).toBe('/home');
  });
});

describe('extractRedirectFromState', () => {
  it('extracts a string from state.from', () => {
    expect(extractRedirectFromState({ from: '/dashboard/editor?tab=ai' })).toBe(
      '/dashboard/editor?tab=ai'
    );
  });

  it('extracts pathname, search, and hash from a location object in state.from', () => {
    expect(
      extractRedirectFromState({
        from: {
          pathname: '/dashboard/editor',
          search: '?tab=ai',
          hash: '#top',
        },
      })
    ).toBe('/dashboard/editor?tab=ai#top');
  });

  it('extracts pathname when search and hash are omitted', () => {
    expect(extractRedirectFromState({ from: { pathname: '/dashboard' } })).toBe(
      '/dashboard'
    );
  });

  it.each([
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'string', value: 'str' },
    { label: 'empty object', value: {} },
  ])('returns undefined for invalid state ($label)', ({ value }) => {
    expect(extractRedirectFromState(value)).toBeUndefined();
  });
});

describe('extractForwardableFromState', () => {
  it('returns only { from } and strips unrelated sibling keys', () => {
    const from = {
      pathname: '/dashboard/preset-editor/custom',
      search: '?mode=fast',
      state: { width: 1280, height: 720 },
    };

    expect(
      extractForwardableFromState({
        from,
        flash: 'Please sign in first',
        extra: 42,
      })
    ).toEqual({ from });
  });

  it.each([
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'string', value: '/dashboard' },
    { label: 'number', value: 123 },
    { label: 'boolean', value: true },
    { label: 'empty object', value: {} },
    { label: 'undefined from', value: { from: undefined, flash: 'hi' } },
    { label: 'null from', value: { from: null, flash: 'hi' } },
    { label: 'empty string from', value: { from: '' } },
    { label: 'false from', value: { from: false } },
  ])('returns undefined for invalid or falsy from ($label)', ({ value }) => {
    expect(extractForwardableFromState(value)).toBeUndefined();
  });
});

describe('resolvePostAuthDestination', () => {
  it('returns validated path, forwarded from.state, and fromRedirect: true', () => {
    const presetState = { width: 1280, height: 720, platform: 'YouTube' };
    expect(
      resolvePostAuthDestination({
        from: {
          pathname: '/dashboard/preset-editor/custom',
          search: '?mode=fast',
          hash: '#top',
          state: presetState,
        },
      })
    ).toEqual({
      to: '/dashboard/preset-editor/custom?mode=fast#top',
      state: presetState,
      fromRedirect: true,
    });
  });

  it.each([
    { label: 'missing state', value: undefined },
    {
      label: 'protocol-relative unsafe path',
      value: {
        from: {
          pathname: '//evil.com/steal',
          state: { width: 1280, height: 720 },
        },
      },
    },
    {
      label: 'auth loop /login path',
      value: {
        from: {
          pathname: '/login',
          state: { width: 1280, height: 720 },
        },
      },
    },
  ])(
    'falls back to /dashboard without leaking state ($label)',
    ({ value }) => {
      expect(resolvePostAuthDestination(value)).toEqual({
        to: '/dashboard',
        state: undefined,
        fromRedirect: false,
      });
    }
  );

  it('strips recursive { from: ... } wrapper inside from.state', () => {
    expect(
      resolvePostAuthDestination({
        from: {
          pathname: '/dashboard/preset-editor/custom',
          state: { from: { pathname: '/dashboard/other' } },
        },
      })
    ).toEqual({
      to: '/dashboard/preset-editor/custom',
      state: undefined,
      fromRedirect: true,
    });
  });
});

describe('post-auth redirect sessionStorage helpers', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it('saves and consumes a redirect exactly once', () => {
    const presetState = { width: 1080, height: 1920, platform: 'Shorts' };
    savePostAuthRedirect({
      to: '/dashboard/preset-editor/custom?mode=fast',
      state: presetState,
      fromRedirect: true,
    });

    expect(consumePostAuthRedirect()).toEqual({
      to: '/dashboard/preset-editor/custom?mode=fast',
      state: presetState,
      fromRedirect: true,
    });
    expect(consumePostAuthRedirect()).toBeNull();
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('clears any previously stored redirect when saving a fallback destination', () => {
    savePostAuthRedirect({
      to: '/dashboard/preset-editor/custom',
      state: { width: 1280, height: 720 },
      fromRedirect: true,
    });
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).not.toBeNull();

    savePostAuthRedirect({ to: '/dashboard', fromRedirect: false });

    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('returns null and removes expired entries older than POST_AUTH_REDIRECT_TTL_MS', () => {
    const savedAt = 1_000_000;
    window.sessionStorage.setItem(
      POST_AUTH_REDIRECT_STORAGE_KEY,
      JSON.stringify({
        to: '/dashboard/preset-editor/custom',
        state: { width: 1280, height: 720 },
        savedAt,
      })
    );

    expect(
      consumePostAuthRedirect(savedAt + POST_AUTH_REDIRECT_TTL_MS + 1)
    ).toBeNull();
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('returns null and removes entries with a future savedAt timestamp', () => {
    const now = 1_000_000;
    window.sessionStorage.setItem(
      POST_AUTH_REDIRECT_STORAGE_KEY,
      JSON.stringify({
        to: '/dashboard/preset-editor/custom',
        state: { width: 1280, height: 720 },
        savedAt: now + 5_000,
      })
    );

    expect(consumePostAuthRedirect(now)).toBeNull();
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('returns null, drops state, and removes tampered unsafe paths', () => {
    const now = Date.now();
    window.sessionStorage.setItem(
      POST_AUTH_REDIRECT_STORAGE_KEY,
      JSON.stringify({
        to: '//evil.com',
        state: { secret: 'should-drop' },
        savedAt: now,
      })
    );

    expect(consumePostAuthRedirect(now)).toBeNull();
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('returns null and removes corrupted JSON from sessionStorage', () => {
    window.sessionStorage.setItem(
      POST_AUTH_REDIRECT_STORAGE_KEY,
      '{not-valid-json'
    );

    expect(consumePostAuthRedirect()).toBeNull();
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('no-ops gracefully when sessionStorage throws SecurityError', () => {
    const throwSecurityError = () => {
      throw new DOMException('Storage access denied', 'SecurityError');
    };

    jest
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(throwSecurityError);
    jest
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(throwSecurityError);
    jest
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(throwSecurityError);

    expect(() =>
      savePostAuthRedirect({
        to: '/dashboard/preset-editor/custom',
        state: { width: 1280, height: 720 },
        fromRedirect: true,
      })
    ).not.toThrow();
    expect(consumePostAuthRedirect()).toBeNull();
    expect(() => clearPostAuthRedirect()).not.toThrow();
  });
});
