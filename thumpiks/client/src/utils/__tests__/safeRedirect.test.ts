import {
  extractRedirectFromState,
  getSafeRedirectPath,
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
