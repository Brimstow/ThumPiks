import dns from 'dns';
import net from 'net';
import { isProductionLike } from './env';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal'];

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

function extractMappedIpv4(ip: string): string | null {
  // Dotted-quad form: ::ffff:127.0.0.1
  const dottedMatch = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dottedMatch?.[1]) {
    return dottedMatch[1];
  }

  // Hex form: ::ffff:7f00:1 or 0:0:0:0:0:ffff:7f00:0001
  const hexMatch = ip.match(
    /^(?:::|(?:0{1,4}:){5})ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i
  );
  if (hexMatch?.[1] && hexMatch?.[2]) {
    const high = parseInt(hexMatch[1], 16);
    const low = parseInt(hexMatch[2], 16);
    return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
  }

  return null;
}

function expandIpv6FirstGroup(ip: string): number | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  if (left.length === 0) {
    return 0;
  }
  const first = left[0];
  if (!first) return null;
  const parsed = parseInt(first, 16);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to a loopback,
 * private, link-local, metadata, multicast, or otherwise non-public range.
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

  const mappedIpv4 = extractMappedIpv4(ip);
  if (mappedIpv4) {
    return isPrivateOrReservedIpv4(mappedIpv4);
  }

  if (ip === '::' || ip === '::1') return true;
  if (ip === '0:0:0:0:0:0:0:0' || ip === '0:0:0:0:0:0:0:1') return true;

  const firstGroup = expandIpv6FirstGroup(ip);
  if (firstGroup === null) return true;

  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)

  return false;
}

/**
 * Strictly validate an external URL against SSRF vectors before fetching or
 * passing to external tools (yt-dlp / ffmpeg / vision LLMs / brand scraper).
 */
export async function assertSafeExternalUrl(
  rawUrl: string,
  options: AssertSafeUrlOptions = {}
): Promise<URL> {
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

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SafeUrlError('URL resolves to a restricted IP address');
    }
    return parsed;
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

  return parsed;
}

async function readResponseWithLimit(
  response: globalThis.Response,
  maxBytes: number
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = parseInt(contentLengthHeader, 10);
    if (!Number.isNaN(contentLength) && contentLength > maxBytes) {
      throw new SafeUrlError(
        `Response exceeds maximum allowed size (${maxBytes} bytes)`
      );
    }
  }

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new SafeUrlError(
        `Response exceeds maximum allowed size (${maxBytes} bytes)`
      );
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    let reading = true;
    while (reading) {
      const { done, value } = await reader.read();
      if (done) {
        reading = false;
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new SafeUrlError(
            `Response exceeds maximum allowed size (${maxBytes} bytes)`
          );
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Fetch an external URL safely with SSRF validation on every redirect hop,
 * strict AbortController timeout, and streaming byte-size enforcement.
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

  let currentUrl = (await assertSafeExternalUrl(rawUrl, urlOptions)).toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const fetchInit: globalThis.RequestInit = {
        redirect: 'manual',
        signal: controller.signal,
      };
      if (options.headers) {
        fetchInit.headers = options.headers;
      }

      const response = await fetch(currentUrl, fetchInit);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new SafeUrlError('Redirect response missing Location header');
        }
        if (hop === maxRedirects) {
          throw new SafeUrlError('Too many redirects');
        }
        const resolved = new URL(location, currentUrl).toString();
        currentUrl = (
          await assertSafeExternalUrl(resolved, urlOptions)
        ).toString();
        continue;
      }

      if (!response.ok) {
        throw new Error(`Failed to fetch URL (${response.status})`);
      }

      const buffer = await readResponseWithLimit(response, maxBytes);
      const contentType =
        response.headers.get('content-type') || 'application/octet-stream';

      return {
        buffer,
        contentType,
        finalUrl: currentUrl,
        status: response.status,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new SafeUrlError('Too many redirects');
}
