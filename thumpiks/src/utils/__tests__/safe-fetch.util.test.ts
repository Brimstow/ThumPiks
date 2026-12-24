import dns from 'dns';
import http from 'http';
import https from 'https';
import zlib from 'zlib';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  isPrivateOrReservedIp,
  assertAndResolveSafeExternalUrl,
  safeFetchExternalUrl,
  SafeUrlError,
} from '../safe-fetch.util';

interface MockResponseOptions {
  statusCode: number;
  headers?: http.IncomingHttpHeaders;
  body?: Buffer | string;
  error?: Error;
}

function createMockRequestResponse(
  responseOpts: MockResponseOptions,
  captured: { options?: https.RequestOptions }
) {
  const req = new EventEmitter() as http.ClientRequest & EventEmitter;
  req.destroy = jest.fn(() => {
    req.emit('close');
    return req;
  });
  req.end = jest.fn(() => req);

  const impl = (
    options: string | URL | https.RequestOptions,
    cb?: (res: http.IncomingMessage) => void
  ) => {
    captured.options = options as https.RequestOptions;
    const res = new PassThrough() as unknown as http.IncomingMessage &
      PassThrough;
    res.statusCode = responseOpts.statusCode;
    res.headers = responseOpts.headers ?? {};

    if (cb) {
      process.nextTick(() => {
        cb(res);
        if (responseOpts.error) {
          res.destroy(responseOpts.error);
          return;
        }
        if (responseOpts.body !== undefined) {
          const buf = Buffer.isBuffer(responseOpts.body)
            ? responseOpts.body
            : Buffer.from(responseOpts.body);
          if (buf.length > 0) {
            res.write(buf);
          }
        }
        res.end();
      });
    }

    return req;
  };

  return { req, impl };
}

describe('safe-fetch.util', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('isPrivateOrReservedIp (transition & special IPv6 ranges)', () => {
    it.each([
      '::127.0.0.1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b:1::1',
      '2002:7f00:1::1',
      '2001:0000::1',
      '100::1',
      '2001:db8::1',
    ])('rejects reserved/transition IPv6 address %s', ip => {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    });

    it.each(['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34'])(
      'allows public global IP %s',
      ip => {
        expect(isPrivateOrReservedIp(ip)).toBe(false);
      }
    );
  });

  describe('assertAndResolveSafeExternalUrl', () => {
    it('returns parsed url and all validated DNS addresses when all records are public', async () => {
      const publicRecords: dns.LookupAddress[] = [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ];
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce(publicRecords as never);

      const result = await assertAndResolveSafeExternalUrl(
        'https://example.com/image.png'
      );

      expect(result.url.toString()).toBe('https://example.com/image.png');
      expect(result.addresses).toEqual(publicRecords);
    });

    it('rejects when ANY returned A/AAAA record is private', async () => {
      jest.spyOn(dns.promises, 'lookup').mockResolvedValueOnce([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ] as never);

      await expect(
        assertAndResolveSafeExternalUrl('https://rebind.example.com/pic.png')
      ).rejects.toThrow(SafeUrlError);
    });
  });

  describe('safeFetchExternalUrl DNS-rebinding pinning & redirect handling', () => {
    it('resolves DNS once per hop, pins lookup (both all:true and single-value), and sets HTTPS servername', async () => {
      const lookupSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          body: Buffer.from('png-bytes'),
        },
        captured
      );
      jest.spyOn(https, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl(
        'https://cdn.example.com/a.png'
      );

      expect(result.status).toBe(200);
      expect(result.contentType).toBe('image/png');
      expect(result.buffer).toEqual(Buffer.from('png-bytes'));
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(lookupSpy).toHaveBeenCalledWith('cdn.example.com', { all: true });

      expect(captured.options?.servername).toBe('cdn.example.com');
      const pinnedLookup = captured.options?.lookup as (
        host: string,
        opts: unknown,
        cb?: (...args: unknown[]) => void
      ) => void;
      expect(typeof pinnedLookup).toBe('function');

      // all: true callback contract
      const allCb = jest.fn();
      pinnedLookup('cdn.example.com', { all: true }, allCb);
      expect(allCb).toHaveBeenCalledWith(null, [
        { address: '93.184.216.34', family: 4 },
      ]);

      // single-value callback with options object
      const singleOptsCb = jest.fn();
      pinnedLookup('cdn.example.com', { family: 4 }, singleOptsCb);
      expect(singleOptsCb).toHaveBeenCalledWith(null, '93.184.216.34', 4);

      // single-value callback with 2-arg signature
      const twoArgCb = jest.fn();
      pinnedLookup('cdn.example.com', twoArgCb);
      expect(twoArgCb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    });

    it('omits servername for HTTPS IP literal and HTTP requests', async () => {
      const httpsCaptured: { options?: https.RequestOptions } = {};
      const { impl: httpsImpl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'ok',
        },
        httpsCaptured
      );
      jest.spyOn(https, 'request').mockImplementationOnce(httpsImpl as never);

      await safeFetchExternalUrl('https://93.184.216.34/file');
      expect(httpsCaptured.options?.servername).toBeUndefined();

      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);
      const httpCaptured: { options?: https.RequestOptions } = {};
      const { impl: httpImpl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'ok',
        },
        httpCaptured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(httpImpl as never);

      await safeFetchExternalUrl('http://cdn.example.com/file', {
        allowHttp: true,
      });
      expect(httpCaptured.options?.servername).toBeUndefined();
      expect(
        (httpCaptured.options as Record<string, unknown>)?.autoSelectFamily
      ).toBe(false);
    });

    it('strips Authorization, Cookie, and Proxy-Authorization case-insensitively on cross-origin 302 redirect and re-validates hop', async () => {
      const lookupSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never)
        .mockResolvedValueOnce([
          { address: '151.101.1.69', family: 4 },
        ] as never);

      const hop1: { options?: https.RequestOptions } = {};
      const hop2: { options?: https.RequestOptions } = {};
      const { impl: impl1 } = createMockRequestResponse(
        {
          statusCode: 302,
          headers: { location: 'https://other-origin.example.org/final.png' },
        },
        hop1
      );
      const { impl: impl2 } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: Buffer.from('final'),
        },
        hop2
      );

      jest
        .spyOn(https, 'request')
        .mockImplementationOnce(impl1 as never)
        .mockImplementationOnce(impl2 as never);

      const result = await safeFetchExternalUrl(
        'https://origin.example.com/start',
        {
          headers: {
            Authorization: 'Bearer secret',
            cookie: 'session=abc',
            'PROXY-AUTHORIZATION': 'Basic xyz',
            Accept: 'image/*',
          },
        }
      );

      expect(result.finalUrl).toBe(
        'https://other-origin.example.org/final.png'
      );
      expect(lookupSpy).toHaveBeenCalledTimes(2);
      expect(lookupSpy).toHaveBeenNthCalledWith(1, 'origin.example.com', {
        all: true,
      });
      expect(lookupSpy).toHaveBeenNthCalledWith(2, 'other-origin.example.org', {
        all: true,
      });

      // Hop 1 keeps headers (plus default Accept-Encoding)
      expect(hop1.options?.headers).toEqual({
        Authorization: 'Bearer secret',
        cookie: 'session=abc',
        'PROXY-AUTHORIZATION': 'Basic xyz',
        Accept: 'image/*',
        'Accept-Encoding': 'gzip, br',
      });

      // Hop 2 strips sensitive headers case-insensitively and preserves Accept & Accept-Encoding
      expect(hop2.options?.headers).toEqual({
        Accept: 'image/*',
        'Accept-Encoding': 'gzip, br',
      });
      expect(hop2.options?.servername).toBe('other-origin.example.org');
    });

    it('rejects redirect pointing to a private IP without making a second request', async () => {
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never)
        .mockResolvedValueOnce([
          { address: '169.254.169.254', family: 4 },
        ] as never);

      const hop1: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 302,
          headers: { location: 'https://metadata.example.com/latest' },
        },
        hop1
      );
      const reqSpy = jest
        .spyOn(https, 'request')
        .mockImplementationOnce(impl as never);

      await expect(
        safeFetchExternalUrl('https://origin.example.com/redir')
      ).rejects.toThrow(SafeUrlError);

      expect(reqSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('safeFetchExternalUrl content-encoding decompression', () => {
    it('decodes gzip-compressed HTML response body', async () => {
      const rawHtml = '<html><title>Brand</title></html>';
      const gzipped = zlib.gzipSync(Buffer.from(rawHtml));
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-encoding': 'gzip',
          },
          body: gzipped,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl('http://brand.example.com/', {
        allowHttp: true,
      });

      expect(result.buffer.toString('utf8')).toBe(rawHtml);
    });

    it('decodes br-compressed HTML response body', async () => {
      const rawHtml = '<html><title>Brotli</title></html>';
      const brotli = zlib.brotliCompressSync(Buffer.from(rawHtml));
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-encoding': 'br',
          },
          body: brotli,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl('http://brotli.example.com/', {
        allowHttp: true,
      });

      expect(result.buffer.toString('utf8')).toBe(rawHtml);
    });

    it('rejects gzip zip-bomb when decompressed size exceeds maxBytes with SafeUrlError', async () => {
      const gzippedBomb = zlib.gzipSync(Buffer.alloc(2048, 'a'));
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/html',
            'content-encoding': 'gzip',
          },
          body: gzippedBomb,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      await expect(
        safeFetchExternalUrl('http://bomb.example.com/', {
          allowHttp: true,
          maxBytes: 128,
        })
      ).rejects.toThrow(SafeUrlError);
    });

    it('decodes multi-encoded Content-Encoding: gzip, br in reverse order', async () => {
      const rawHtml = '<html><title>Multi</title></html>';
      const compressed = zlib.brotliCompressSync(
        zlib.gzipSync(Buffer.from(rawHtml))
      );
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-encoding': 'gzip, br',
          },
          body: compressed,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl('http://multi.example.com/', {
        allowHttp: true,
      });

      expect(result.buffer.toString('utf8')).toBe(rawHtml);
    });

    it('rejects excessive Content-Encoding chain with SafeUrlError', async () => {
      const body = zlib.gzipSync(Buffer.from('hello'));
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/plain',
            'content-encoding': 'gzip, gzip, gzip',
          },
          body,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      await expect(
        safeFetchExternalUrl('http://chain.example.com/', { allowHttp: true })
      ).rejects.toThrow(
        new SafeUrlError('Too many Content-Encoding layers (3)')
      );
    });

    it('decodes RFC 1950 zlib-wrapped deflate response body', async () => {
      const rawText = 'zlib-wrapped deflate payload';
      const deflated = zlib.deflateSync(Buffer.from(rawText));
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/plain',
            'content-encoding': 'deflate',
          },
          body: deflated,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl('http://deflate.example.com/', {
        allowHttp: true,
      });

      expect(result.buffer.toString('utf8')).toBe(rawText);
    });

    it('decodes legacy RFC 1951 raw deflate response body', async () => {
      const rawText = 'legacy raw deflate payload';
      const deflatedRaw = zlib.deflateRawSync(Buffer.from(rawText));
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: {
            'content-type': 'text/plain',
            'content-encoding': 'deflate',
          },
          body: deflatedRaw,
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl(
        'http://deflate-raw.example.com/',
        { allowHttp: true }
      );

      expect(result.buffer.toString('utf8')).toBe(rawText);
    });

    it('resolves 204 No Content with Content-Encoding: gzip and empty body to empty buffer', async () => {
      jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const captured: { options?: https.RequestOptions } = {};
      const { impl } = createMockRequestResponse(
        {
          statusCode: 204,
          headers: {
            'content-encoding': 'gzip',
          },
        },
        captured
      );
      jest.spyOn(http, 'request').mockImplementationOnce(impl as never);

      const result = await safeFetchExternalUrl(
        'http://nocontent.example.com/',
        { allowHttp: true }
      );

      expect(result.status).toBe(204);
      expect(result.buffer.length).toBe(0);
    });
  });

  describe('safeFetchExternalUrl dual-stack IPv6 fallback', () => {
    it('falls back to IPv4 when IPv6 connection fails with ENETUNREACH without re-resolving DNS', async () => {
      const lookupSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([
          { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
          { address: '93.184.216.34', family: 4 },
        ] as never);

      const attempt1: { options?: https.RequestOptions } = {};
      const attempt2: { options?: https.RequestOptions } = {};

      const failImpl = (options: string | URL | https.RequestOptions) => {
        attempt1.options = options as https.RequestOptions;
        const req = new EventEmitter() as http.ClientRequest & EventEmitter;
        req.destroy = jest.fn(() => req);
        req.end = jest.fn(() => {
          process.nextTick(() => {
            req.emit(
              'error',
              Object.assign(new Error('connect ENETUNREACH'), {
                code: 'ENETUNREACH',
              })
            );
          });
          return req;
        });
        return req;
      };

      const { impl: okImpl } = createMockRequestResponse(
        {
          statusCode: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'ok',
        },
        attempt2
      );

      const reqSpy = jest
        .spyOn(http, 'request')
        .mockImplementationOnce(failImpl as never)
        .mockImplementationOnce(okImpl as never);

      const result = await safeFetchExternalUrl(
        'http://dualstack.example.com/ok',
        { allowHttp: true }
      );

      expect(result.buffer.toString('utf8')).toBe('ok');
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(reqSpy).toHaveBeenCalledTimes(2);
      expect(
        (attempt1.options as Record<string, unknown>)?.autoSelectFamily
      ).toBe(false);
      expect(
        (attempt2.options as Record<string, unknown>)?.autoSelectFamily
      ).toBe(false);

      const secondLookup = attempt2.options?.lookup as (
        host: string,
        opts: unknown,
        cb?: (...args: unknown[]) => void
      ) => void;
      expect(typeof secondLookup).toBe('function');
      const secondCb = jest.fn();
      secondLookup('dualstack.example.com', { family: 0 }, secondCb);
      expect(secondCb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    });
  });
});
