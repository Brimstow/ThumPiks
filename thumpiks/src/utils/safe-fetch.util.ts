import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { pipeline, Transform, Writable } from 'stream';
import zlib from 'zlib';
import { isProductionLike } from './env';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_REDIRECTS = 3;
const MAX_CONTENT_ENCODINGS = 2;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal'];

const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
]);

export class SafeUrlError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'SafeUrlError';
  }
}

export interface AssertSafeUrlOptions {
  allowHttp?: boolean;
  allowedHosts?: ReadonlySet<string>;
}

export interface SafeFetchOptions extends AssertSafeUrlOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface SafeFetchResult {
  buffer: Buffer;
  contentType: string;
  finalUrl: string;
  status: number;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(part => Number(part));
  if (
    parts.length !== 4 ||
    parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }

  const a = parts[0]!;
  const b = parts[1]!;

  if (a === 0) return true; // 0.0.0.0/8 ("this host on this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved

  return false;
}

function normalizeIpv6Address(rawIp: string): string {
  return (
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] || ''
  );
}

/**
 * Expand an IPv6 address (including trailing dotted-quad IPv4) into 8 16-bit groups.
 * Returns null if malformed.
 */
function expandIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    const high = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const low = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0] ?? '');
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(high: number, low: number): string {
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to a loopback,
 * private, link-local, metadata, multicast, transition/embedded IPv4, or
 * otherwise non-public range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = normalizeIpv6Address(rawIp);
  if (!ip) return true;

  const version = net.isIP(ip);
  if (version === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (version !== 6) {
    return true;
  }

  const g = expandIpv6Groups(ip);
  if (g?.length !== 8) return true;

  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // Unspecified (::) & loopback (::1) & deprecated IPv4-compatible (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96) — check embedded IPv4
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7));
  }

  // Discard prefix (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 <= 0x0001) return true;
  // Teredo (2001:0000::/32)
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // Documentation (2001:db8::/32)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 6to4 (2002::/16) — can embed private IPv4
  if (g0 === 0x2002) return true;

  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)

  return false;
}

/**
 * Validate an external URL against SSRF vectors and return both the parsed URL
 * and all validated DNS-resolved IP addresses so callers can pin the socket
 * connection to a validated address (preventing DNS-rebinding TOCTOU).
 */
export async function assertAndResolveSafeExternalUrl(
  rawUrl: string,
  options: AssertSafeUrlOptions = {}
): Promise<{ url: URL; addresses: dns.LookupAddress[] }> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new SafeUrlError('Invalid URL');
  }

  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('-')) {
    throw new SafeUrlError('Invalid URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SafeUrlError('Invalid URL format');
  }

  const allowHttp =
    options.allowHttp !== undefined ? options.allowHttp : !isProductionLike();
  const isHttps = parsed.protocol === 'https:';
  const isAllowedHttp = allowHttp && parsed.protocol === 'http:';

  if (!isHttps && !isAllowedHttp) {
    throw new SafeUrlError(
      allowHttp
        ? 'Only HTTP and HTTPS URLs are allowed'
        : 'Only HTTPS URLs are allowed'
    );
  }

  if (parsed.username || parsed.password) {
    throw new SafeUrlError('URLs with embedded credentials are not allowed');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new SafeUrlError('URL hostname is required');
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some(suffix => hostname.endsWith(suffix))
  ) {
    throw new SafeUrlError('URL host is not allowed');
  }

  if (options.allowedHosts && !options.allowedHosts.has(hostname)) {
    throw new SafeUrlError('URL host is not in allowlist');
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SafeUrlError('URL resolves to a restricted IP address');
    }
    return {
      url: parsed,
      addresses: [{ address: hostname, family: ipVersion }],
    };
  }

  let records: dns.LookupAddress[];
  try {
    records = await dns.promises.lookup(hostname, { all: true });
  } catch {
    throw new SafeUrlError('Unable to resolve URL hostname');
  }

  if (records.length === 0) {
    throw new SafeUrlError('Unable to resolve URL hostname');
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new SafeUrlError('URL resolves to a restricted IP address');
    }
  }

  return { url: parsed, addresses: records };
}

/**
 * Strictly validate an external URL against SSRF vectors before fetching or
 * passing to external tools (yt-dlp / ffmpeg / vision LLMs / brand scraper).
 */
export async function assertSafeExternalUrl(
  rawUrl: string,
  options: AssertSafeUrlOptions = {}
): Promise<URL> {
  const { url } = await assertAndResolveSafeExternalUrl(rawUrl, options);
  return url;
}

function stripSensitiveHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

interface PinnedHopResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  buffer: Buffer;
}

const RETRYABLE_CONNECT_ERROR_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
]);

interface ConnectPhaseError extends Error {
  code?: string;
  beforeResponse?: boolean;
}

function isRetryableConnectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof SafeUrlError) return false;
  const connectErr = err as ConnectPhaseError;
  if (connectErr.beforeResponse !== true) return false;
  if (
    typeof connectErr.code === 'string' &&
    RETRYABLE_CONNECT_ERROR_CODES.has(connectErr.code)
  ) {
    return true;
  }
  return (
    typeof connectErr.message === 'string' &&
    connectErr.message.startsWith('Request timed out')
  );
}

function createByteLimitTransform(maxBytes: number): Transform {
  let totalBytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        callback(
          new SafeUrlError(
            `Response exceeds maximum allowed size (${maxBytes} bytes)`
          )
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * RFC 1950 zlib-wrapped deflate vs legacy RFC 1951 raw deflate auto-detector.
 * Peeks the first 2 bytes before choosing `createInflate` or `createInflateRaw`.
 */
function createSmartInflateStream(): Transform {
  let inner: zlib.Inflate | zlib.InflateRaw | null = null;
  let pending = Buffer.alloc(0);

  const attachInner = (
    stream: zlib.Inflate | zlib.InflateRaw,
    target: Transform
  ) => {
    inner = stream;
    stream.on('data', (d: Buffer) => target.push(d));
    stream.on('error', err => target.destroy(err));
  };

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (inner) {
        inner.write(chunk, callback);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      if (pending.length < 2) {
        callback();
        return;
      }
      const b0 = pending[0]!;
      const b1 = pending[1]!;
      const isZlib = (b0 & 0x0f) === 0x08 && ((b0 << 8) | b1) % 31 === 0;
      const decoder = isZlib ? zlib.createInflate() : zlib.createInflateRaw();
      attachInner(decoder, this);
      const initial = pending;
      pending = Buffer.alloc(0);
      decoder.write(initial, callback);
    },
    flush(callback) {
      if (!inner) {
        if (pending.length === 0) {
          callback();
          return;
        }
        const decoder = zlib.createInflateRaw();
        attachInner(decoder, this);
        const initial = pending;
        pending = Buffer.alloc(0);
        decoder.write(initial);
      }
      const active = inner!;
      active.once('end', () => callback());
      active.once('error', err => callback(err));
      active.end();
    },
    destroy(err, callback) {
      if (inner) {
        inner.destroy();
      }
      callback(err);
    },
  });
}

function buildDecompressors(
  status: number,
  contentEncodingHeader: string | string[] | undefined
): NodeJS.ReadWriteStream[] {
  // RFC 9110 §6.4: 1xx, 204, 304 never carry a message body
  if (status === 204 || status === 304 || (status >= 100 && status < 200)) {
    return [];
  }

  const raw = Array.isArray(contentEncodingHeader)
    ? contentEncodingHeader.join(',')
    : contentEncodingHeader || '';

  const encodings = raw
    .split(',')
    .map(token => token.trim().toLowerCase())
    .filter(token => token.length > 0 && token !== 'identity')
    .map(token => {
      if (token === 'x-gzip') return 'gzip';
      if (token === 'x-deflate') return 'deflate';
      return token;
    });

  if (encodings.length > MAX_CONTENT_ENCODINGS) {
    throw new SafeUrlError(
      `Too many Content-Encoding layers (${encodings.length})`
    );
  }

  // RFC 9110 §8.4.1: codings are listed in the order applied; decode in reverse
  const decoders: NodeJS.ReadWriteStream[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const encoding = encodings[i]!;
    if (encoding === 'gzip') {
      decoders.push(zlib.createGunzip());
    } else if (encoding === 'deflate') {
      decoders.push(createSmartInflateStream());
    } else if (encoding === 'br') {
      decoders.push(zlib.createBrotliDecompress());
    } else {
      throw new SafeUrlError(`Unsupported Content-Encoding: ${encoding}`);
    }
  }
  return decoders;
}

function withDefaultAcceptEncoding(
  headers: Record<string, string>
): Record<string, string> {
  const hasAcceptEncoding = Object.keys(headers).some(
    key => key.toLowerCase() === 'accept-encoding'
  );
  if (hasAcceptEncoding) {
    return headers;
  }
  return {
    ...headers,
    'Accept-Encoding': 'gzip, br',
  };
}

/**
 * Execute a single HTTP(S) GET request pinned to a pre-validated IP address
 * using Node's native `lookup` hook. Keeps the original hostname for the HTTP
 * `Host` header and TLS SNI (`servername`, complying with Node DEP0123), and
 * never follows redirects automatically.
 */
function requestWithPinnedLookup(
  url: URL,
  pinned: dns.LookupAddress,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes: number
): Promise<PinnedHopResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const rawHostname = url.hostname.replace(/^\[|\]$/g, '');
    const isIpLiteral = net.isIP(rawHostname) !== 0;

    let settled = false;
    let responseReceived = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      if (!(err instanceof SafeUrlError)) {
        (err as ConnectPhaseError).beforeResponse = !responseReceived;
      }
      reject(err);
    };

    const pinnedLookup = (
      _hostname: string,
      opts:
        | dns.LookupOptions
        | ((
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number
          ) => void),
      callback?: (
        err: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number
      ) => void
    ) => {
      if (typeof opts === 'function') {
        opts(null, pinned.address, pinned.family);
        return;
      }
      if (!callback) return;
      if (opts?.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const reqOptions = {
      protocol: url.protocol,
      hostname: rawHostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: withDefaultAcceptEncoding(headers),
      lookup: pinnedLookup as https.RequestOptions['lookup'],
      autoSelectFamily: false,
      ...(isHttps && !isIpLiteral ? { servername: rawHostname } : {}),
    } as https.RequestOptions;

    const req = transport.request(reqOptions, res => {
      responseReceived = true;
      const status = res.statusCode ?? 0;

      // For redirects or no-body statuses, return immediately without buffering/decoding
      if (
        (status >= 300 && status < 400) ||
        status === 204 ||
        status === 304 ||
        (status >= 100 && status < 200)
      ) {
        res.resume();
        if (!settled) {
          settled = true;
          resolve({ status, headers: res.headers, buffer: Buffer.alloc(0) });
        }
        return;
      }

      const contentLengthHeader = res.headers['content-length'];
      if (contentLengthHeader) {
        const contentLength = parseInt(
          Array.isArray(contentLengthHeader)
            ? contentLengthHeader[0] || ''
            : contentLengthHeader,
          10
        );
        if (!Number.isNaN(contentLength) && contentLength > maxBytes) {
          res.destroy();
          req.destroy();
          finishError(
            new SafeUrlError(
              `Response exceeds maximum allowed size (${maxBytes} bytes)`
            )
          );
          return;
        }
      }

      let decoders: NodeJS.ReadWriteStream[] = [];
      try {
        decoders = buildDecompressors(status, res.headers['content-encoding']);
      } catch (err) {
        res.destroy();
        req.destroy();
        finishError(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const collector = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          totalBytes += chunk.byteLength;
          chunks.push(Buffer.from(chunk));
          callback();
        },
      });

      const stages: Array<
        NodeJS.ReadableStream | NodeJS.ReadWriteStream | NodeJS.WritableStream
      > = [res, createByteLimitTransform(maxBytes)];
      if (decoders.length > 0) {
        stages.push(...decoders, createByteLimitTransform(maxBytes));
      }
      stages.push(collector);

      (pipeline as (...args: unknown[]) => void)(
        ...stages,
        (err: Error | null | undefined) => {
          if (err) {
            req.destroy();
            finishError(err);
            return;
          }
          if (!settled) {
            settled = true;
            resolve({
              status,
              headers: res.headers,
              buffer: Buffer.concat(chunks, totalBytes),
            });
          }
        }
      );
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('close', () => clearTimeout(timer));
    req.on('error', err => {
      clearTimeout(timer);
      finishError(err);
    });

    req.end();
  });
}

/**
 * Fetch an external URL safely with DNS-rebinding-resistant pinned IP lookup
 * and SSRF validation on every redirect hop, strict timeout, cross-origin
 * sensitive-header stripping, and streaming byte-size enforcement.
 */
export async function safeFetchExternalUrl(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const urlOptions: AssertSafeUrlOptions = {};
  if (options.allowHttp !== undefined) {
    urlOptions.allowHttp = options.allowHttp;
  }
  if (options.allowedHosts !== undefined) {
    urlOptions.allowedHosts = options.allowedHosts;
  }

  let current = await assertAndResolveSafeExternalUrl(rawUrl, urlOptions);
  let activeHeaders: Record<string, string> = options.headers
    ? { ...options.headers }
    : {};

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let response: PinnedHopResponse | undefined;
    let lastConnectError: unknown;
    const hopDeadline = Date.now() + timeoutMs;

    for (let i = 0; i < current.addresses.length; i++) {
      const remainingMs = hopDeadline - Date.now();
      if (remainingMs <= 0) {
        lastConnectError = new Error(`Request timed out after ${timeoutMs}ms`);
        break;
      }
      const pinned = current.addresses[i]!;
      try {
        response = await requestWithPinnedLookup(
          current.url,
          pinned,
          activeHeaders,
          remainingMs,
          maxBytes
        );
        break;
      } catch (err) {
        lastConnectError = err;
        const hasNextAddress = i < current.addresses.length - 1;
        if (!hasNextAddress || !isRetryableConnectError(err)) {
          throw err;
        }
      }
    }

    if (!response) {
      throw lastConnectError instanceof Error
        ? lastConnectError
        : new SafeUrlError('Unable to reach URL host');
    }

    if (response.status >= 300 && response.status < 400) {
      const rawLocation = response.headers.location;
      const location = Array.isArray(rawLocation)
        ? rawLocation[0]
        : rawLocation;
      if (!location) {
        throw new SafeUrlError('Redirect response missing Location header');
      }
      if (hop === maxRedirects) {
        throw new SafeUrlError('Too many redirects');
      }
      const nextUrl = new URL(location, current.url.toString());
      if (nextUrl.origin !== current.url.origin) {
        activeHeaders = stripSensitiveHeaders(activeHeaders);
      }
      current = await assertAndResolveSafeExternalUrl(
        nextUrl.toString(),
        urlOptions
      );
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Failed to fetch URL (${response.status})`);
    }

    const rawContentType = response.headers['content-type'];
    const contentType =
      (Array.isArray(rawContentType) ? rawContentType[0] : rawContentType) ||
      'application/octet-stream';

    return {
      buffer: response.buffer,
      contentType,
      finalUrl: current.url.toString(),
      status: response.status,
    };
  }

  throw new SafeUrlError('Too many redirects');
}

/**
 * Convenience wrapper over `safeFetchExternalUrl` that returns only the
 * validated response bytes.
 */
export async function safeFetchBuffer(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<Buffer> {
  const result = await safeFetchExternalUrl(rawUrl, options);
  return result.buffer;
}
