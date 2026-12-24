// Mock dependencies before imports
const mockSafeFetchExternalUrl = jest.fn();

jest.mock('../../../utils/safe-fetch.util', () => {
  const actual = jest.requireActual('../../../utils/safe-fetch.util');
  return {
    ...actual,
    safeFetchExternalUrl: (...args: unknown[]) =>
      mockSafeFetchExternalUrl(...args),
  };
});

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { ensureBase64 } from '../thumbnail.shared';
import { SafeUrlError } from '../../../utils/safe-fetch.util';

describe('thumbnail.shared ensureBase64', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rethrows SafeUrlError unchanged instead of wrapping in a generic Error', async () => {
    const ssrfErr = new SafeUrlError('URL resolves to a restricted IP address');
    mockSafeFetchExternalUrl.mockRejectedValueOnce(ssrfErr);

    await expect(
      ensureBase64('https://rebind.example.com/image.png')
    ).rejects.toBe(ssrfErr);
  });

  it('wraps non-SafeUrlError fetch failures in a generic Error', async () => {
    mockSafeFetchExternalUrl.mockRejectedValueOnce(new Error('ECONNRESET'));

    await expect(
      ensureBase64('https://cdn.example.com/image.png')
    ).rejects.toThrow(
      'Could not fetch the image URL. Please try with a different image.'
    );
  });
});
