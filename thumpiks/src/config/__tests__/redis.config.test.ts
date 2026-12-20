import {
  DEFAULT_REDIS_PORT,
  LOCAL_REDIS_PORT,
  getBullMQWorkerRedisOptions,
  getFailFastRedisOptions,
  getRedisConfig,
  isRedisConfigured,
  parseRedisBaseOptions,
} from '../redis.config';

describe('redis.config', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.REDIS_URL;
    delete process.env.REDIS_HOST;
    delete process.env.REDIS_PORT;
    delete process.env.REDIS_PASSWORD;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('parseRedisBaseOptions', () => {
    it('parses host, port, username, password, and family=0 from redis:// URL', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'redis://default:secret@redis.railway.internal:6379',
      });

      expect(config).toEqual({
        host: 'redis.railway.internal',
        port: 6379,
        username: 'default',
        password: 'secret',
        family: 0,
      });
    });

    it('defaults port to 6379 when omitted in REDIS_URL', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'redis://redis.railway.internal',
      });

      expect(config.port).toBe(DEFAULT_REDIS_PORT);
      expect(config.family).toBe(0);
    });

    it('decodes percent-encoded username and password credentials', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'redis://user%40name:p%40ss%3Aword%2F1@redis.host:6379',
      });

      expect(config.username).toBe('user@name');
      expect(config.password).toBe('p@ss:word/1');
    });

    it('enables TLS with servername for rediss:// URLs', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'rediss://default:secret@secure.redis.example.com:6380/2',
      });

      expect(config).toEqual({
        host: 'secure.redis.example.com',
        port: 6380,
        username: 'default',
        password: 'secret',
        db: 2,
        family: 0,
        tls: { servername: 'secure.redis.example.com' },
      });
    });

    it('strips brackets around IPv6 hostnames in REDIS_URL', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'redis://[::1]:6379',
      });

      expect(config.host).toBe('::1');
      expect(config.port).toBe(6379);
      expect(config.family).toBe(0);
    });

    it('omits password and username when URL has no credentials', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'redis://redis.host:6379',
      });

      expect(config.username).toBeUndefined();
      expect(config.password).toBeUndefined();
    });

    it('falls back to localhost:8520 when REDIS_URL is absent', () => {
      const config = parseRedisBaseOptions({});

      expect(config).toEqual({
        host: 'localhost',
        port: LOCAL_REDIS_PORT,
        family: 0,
      });
    });

    it('uses REDIS_HOST, REDIS_PORT, and REDIS_PASSWORD for local fallback', () => {
      const config = parseRedisBaseOptions({
        REDIS_HOST: 'custom-host',
        REDIS_PORT: '6380',
        REDIS_PASSWORD: 'local-pass',
      });

      expect(config).toEqual({
        host: 'custom-host',
        port: 6380,
        password: 'local-pass',
        family: 0,
      });
    });

    it('falls back to manual config when REDIS_URL is malformed', () => {
      const config = parseRedisBaseOptions({
        REDIS_URL: 'not-a-valid-url',
      });

      expect(config.host).toBe('localhost');
      expect(config.port).toBe(LOCAL_REDIS_PORT);
      expect(config.family).toBe(0);
    });

    it('parses password-only URL, ignores non-numeric db path, and guards NaN REDIS_PORT', () => {
      const passwordOnly = parseRedisBaseOptions({
        REDIS_URL: 'redis://:secret@redis.host:6379/abc',
      });
      expect(passwordOnly.username).toBeUndefined();
      expect(passwordOnly.password).toBe('secret');
      expect(passwordOnly.db).toBeUndefined();

      const badPort = parseRedisBaseOptions({ REDIS_PORT: 'not-a-number' });
      expect(badPort.port).toBe(LOCAL_REDIS_PORT);
    });
  });

  describe('getBullMQWorkerRedisOptions / getRedisConfig', () => {
    it('sets maxRetriesPerRequest to null for BullMQ workers', () => {
      const config = getBullMQWorkerRedisOptions({
        REDIS_URL: 'redis://default:secret@redis.railway.internal:6379',
      });

      expect(config.host).toBe('redis.railway.internal');
      expect(config.maxRetriesPerRequest).toBeNull();
      expect(config.family).toBe(0);
    });

    it('preserves getRedisConfig compatibility reading process.env', () => {
      process.env.REDIS_URL = 'redis://default:secret@redis.host:6379';
      const config = getRedisConfig();

      expect(config.host).toBe('redis.host');
      expect(config.password).toBe('secret');
      expect(config.maxRetriesPerRequest).toBeNull();
    });
  });

  describe('getFailFastRedisOptions', () => {
    it('uses safe defaults (maxRetriesPerRequest=1, connectTimeout=3000) and applies overrides', () => {
      const defaults = getFailFastRedisOptions(undefined, {
        REDIS_URL: 'redis://redis.railway.internal:6379',
      });
      expect(defaults.enableOfflineQueue).toBe(false);
      expect(defaults.maxRetriesPerRequest).toBe(1);
      expect(defaults.connectTimeout).toBe(3000);

      const config = getFailFastRedisOptions(
        { maxRetriesPerRequest: 2, lazyConnect: true },
        { REDIS_URL: 'redis://redis.railway.internal:6379' }
      );

      expect(config.host).toBe('redis.railway.internal');
      expect(config.enableOfflineQueue).toBe(false);
      expect(config.maxRetriesPerRequest).toBe(2);
      expect(config.lazyConnect).toBe(true);
      expect(config.family).toBe(0);
    });
  });

  describe('isRedisConfigured', () => {
    it('returns false when neither REDIS_URL nor REDIS_HOST is set', () => {
      expect(isRedisConfigured({})).toBe(false);
    });

    it('returns true when REDIS_URL is set', () => {
      expect(isRedisConfigured({ REDIS_URL: 'redis://localhost:6379' })).toBe(
        true
      );
    });

    it('returns true when REDIS_HOST is set', () => {
      expect(isRedisConfigured({ REDIS_HOST: 'redis.local' })).toBe(true);
    });
  });
});
