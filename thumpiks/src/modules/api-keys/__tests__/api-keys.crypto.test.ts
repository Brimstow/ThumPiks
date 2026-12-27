import crypto from 'crypto';
import {
  crc32,
  generateApiKeyToken,
  isSyntacticallyValidApiKey,
  hashApiKey,
  timingSafeHashEquals,
} from '../api-keys.crypto';
import { API_KEY_SCOPES, validateRequestedScopes } from '../api-keys.scopes';

const KEY_PATTERN = /^tpk_(live|test)_[A-Za-z0-9_-]{43}_[0-9a-f]{8}$/;

function buildFakeKeyWithBadCrc(validKey: string): string {
  const lastChar = validKey[validKey.length - 1];
  const flipped = lastChar === '0' ? '1' : '0';
  return validKey.slice(0, -1) + flipped;
}

describe('api-keys.crypto', () => {
  describe('crc32', () => {
    it('computes IEEE 802.3 CRC32 for "hello" as 907060870', () => {
      expect(crc32(Buffer.from('hello'))).toBe(907060870);
    });

    it('computes deterministic CRC32 for empty buffer', () => {
      expect(crc32(Buffer.alloc(0))).toBe(0);
    });
  });

  describe('generateApiKeyToken', () => {
    it.each(['live', 'test'] as const)(
      'generates a valid %s token with prefix and SHA-256 hash',
      env => {
        const result = generateApiKeyToken(env);

        expect(result.plaintext).toMatch(KEY_PATTERN);
        expect(result.plaintext.startsWith(`tpk_${env}_`)).toBe(true);
        expect(result.keyPrefix.length).toBeGreaterThan(0);
        expect(result.keyPrefix.length).toBeLessThanOrEqual(16);
        expect(result.plaintext.startsWith(result.keyPrefix)).toBe(true);
        expect(result.keyHash).toMatch(/^[0-9a-f]{64}$/);
      }
    );

    it('produces unique tokens on consecutive invocations', () => {
      const first = generateApiKeyToken('live');
      const second = generateApiKeyToken('live');

      expect(first.plaintext).not.toBe(second.plaintext);
      expect(first.keyHash).not.toBe(second.keyHash);
    });
  });

  describe('isSyntacticallyValidApiKey', () => {
    it('accepts generated live and test tokens', () => {
      const live = generateApiKeyToken('live');
      const test = generateApiKeyToken('test');

      expect(isSyntacticallyValidApiKey(live.plaintext)).toBe(true);
      expect(isSyntacticallyValidApiKey(test.plaintext)).toBe(true);
    });

    it('rejects missing prefix', () => {
      const fake = ['sk', 'live', 'a'.repeat(43), '00000000'].join('_');
      expect(isSyntacticallyValidApiKey(fake)).toBe(false);
    });

    it('rejects wrong length random segment', () => {
      const tooShort = ['tpk', 'live', 'A'.repeat(42), '00000000'].join('_');
      const tooLong = ['tpk', 'live', 'A'.repeat(44), '00000000'].join('_');

      expect(isSyntacticallyValidApiKey(tooShort)).toBe(false);
      expect(isSyntacticallyValidApiKey(tooLong)).toBe(false);
    });

    it('rejects mutated character causing bad CRC32 checksum', () => {
      const { plaintext } = generateApiKeyToken('live');
      const mutatedBody =
        plaintext.slice(0, 12) +
        (plaintext[12] === 'A' ? 'B' : 'A') +
        plaintext.slice(13);

      expect(isSyntacticallyValidApiKey(mutatedBody)).toBe(false);
      expect(
        isSyntacticallyValidApiKey(buildFakeKeyWithBadCrc(plaintext))
      ).toBe(false);
    });

    it('rejects leading or trailing whitespace', () => {
      const { plaintext } = generateApiKeyToken('live');

      expect(isSyntacticallyValidApiKey(` ${plaintext}`)).toBe(false);
      expect(isSyntacticallyValidApiKey(`${plaintext} `)).toBe(false);
      expect(isSyntacticallyValidApiKey(`${plaintext}\n`)).toBe(false);
    });

    it('rejects invalid environment segment', () => {
      const { plaintext } = generateApiKeyToken('live');
      const bodyAndChecksum = plaintext.slice('tpk_live_'.length);
      const wrongEnv = ['tpk', 'dev', bodyAndChecksum].join('_');

      expect(isSyntacticallyValidApiKey(wrongEnv)).toBe(false);
    });
  });

  describe('hashApiKey', () => {
    it('returns lowercase SHA-256 hex when no pepper is supplied', () => {
      const { plaintext } = generateApiKeyToken('live');
      const expected = crypto
        .createHash('sha256')
        .update(plaintext)
        .digest('hex');

      expect(hashApiKey(plaintext)).toBe(expected);
      expect(hashApiKey(plaintext)).toMatch(/^[0-9a-f]{64}$/);
    });

    it('uses HMAC-SHA256 when pepper is supplied and differs from unpeppered', () => {
      const { plaintext } = generateApiKeyToken('test');
      const pepper = 'test-pepper';
      const unpeppered = hashApiKey(plaintext);
      const peppered = hashApiKey(plaintext, pepper);
      const expectedHmac = crypto
        .createHmac('sha256', pepper)
        .update(plaintext)
        .digest('hex');

      expect(peppered).toBe(expectedHmac);
      expect(peppered).not.toBe(unpeppered);
    });
  });

  describe('timingSafeHashEquals', () => {
    it('returns true for equal 64-char hex hashes', () => {
      const digest = crypto.createHash('sha256').update('sample').digest('hex');
      expect(timingSafeHashEquals(digest, digest)).toBe(true);
    });

    it('returns false for unequal 64-char hex hashes', () => {
      const a = 'a'.repeat(64);
      const b = 'b'.repeat(64);
      expect(timingSafeHashEquals(a, b)).toBe(false);
    });

    it('returns false without throwing RangeError for mismatched lengths or non-hex', () => {
      const valid = 'a'.repeat(64);

      expect(() => timingSafeHashEquals(valid, 'a'.repeat(32))).not.toThrow();
      expect(timingSafeHashEquals(valid, 'a'.repeat(32))).toBe(false);
      expect(timingSafeHashEquals(valid, '')).toBe(false);
      expect(() => timingSafeHashEquals('z'.repeat(64), valid)).not.toThrow();
      expect(timingSafeHashEquals('z'.repeat(64), valid)).toBe(false);
    });
  });
});

describe('api-keys.scopes', () => {
  const expectedScopes = [
    'brand-kit:read',
    'thumbnails:read',
    'thumbnails:generate',
    'projects:read',
    'projects:write',
    'editor:write',
  ];

  it('defines all required API key scopes', () => {
    for (const scope of expectedScopes) {
      expect(API_KEY_SCOPES).toContain(scope);
    }
  });

  it('accepts valid unique scopes', () => {
    const requested = ['brand-kit:read', 'thumbnails:read'];
    expect(validateRequestedScopes(requested)).toEqual(requested);
  });

  it('rejects empty scope arrays with INVALID_SCOPE', () => {
    expect(() => validateRequestedScopes([])).toThrow(
      expect.objectContaining({ code: 'INVALID_SCOPE' })
    );
  });

  it('rejects duplicate scopes with INVALID_SCOPE', () => {
    expect(() =>
      validateRequestedScopes(['brand-kit:read', 'brand-kit:read'])
    ).toThrow(expect.objectContaining({ code: 'INVALID_SCOPE' }));
  });

  it('rejects unknown scopes with INVALID_SCOPE', () => {
    expect(() =>
      validateRequestedScopes(['brand-kit:read', 'admin:delete'])
    ).toThrow(expect.objectContaining({ code: 'INVALID_SCOPE' }));
  });
});
