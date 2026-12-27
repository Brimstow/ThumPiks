import {
  EXIT_CODES,
  MAX_RETRY_AFTER_MS,
  MAX_VERIFICATION_URL_LENGTH,
} from './constants.js';
import { CliError } from './errors.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CONTROL_CHAR_OR_SPACE_RE = /[\x00-\x1f\x7f\s"']/;

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function normalizeApiOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new CliError('API URL cannot be empty.', {
      code: 'INVALID_API_URL',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliError(`Invalid API URL: "${trimmed}"`, {
      code: 'INVALID_API_URL',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (parsed.username || parsed.password) {
    throw new CliError('API URL must not contain embedded credentials.', {
      code: 'INVALID_API_URL',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp =
    parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);

  if (!isHttps && !isLoopbackHttp) {
    throw new CliError(
      'API URL must use HTTPS (HTTP is allowed only for localhost, 127.0.0.1, or [::1]).',
      {
        code: 'INSECURE_API_URL',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }

  return parsed.origin.toLowerCase();
}

export function validateVerificationUrl(
  rawUrl: string,
  expectedOrigin?: string
): string {
  if (!rawUrl || rawUrl.length > MAX_VERIFICATION_URL_LENGTH) {
    throw new CliError('Invalid verification URL returned by server.', {
      code: 'INVALID_VERIFICATION_URL',
      exitCode: EXIT_CODES.ERROR,
    });
  }
  if (CONTROL_CHAR_OR_SPACE_RE.test(rawUrl)) {
    throw new CliError('Verification URL contains unsafe characters.', {
      code: 'INVALID_VERIFICATION_URL',
      exitCode: EXIT_CODES.ERROR,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CliError('Malformed verification URL returned by server.', {
      code: 'INVALID_VERIFICATION_URL',
      exitCode: EXIT_CODES.ERROR,
    });
  }

  if (parsed.username || parsed.password) {
    throw new CliError('Verification URL must not contain credentials.', {
      code: 'INVALID_VERIFICATION_URL',
      exitCode: EXIT_CODES.ERROR,
    });
  }

  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp =
    parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new CliError('Verification URL must use HTTPS.', {
      code: 'INVALID_VERIFICATION_URL',
      exitCode: EXIT_CODES.ERROR,
    });
  }

  const normalizedOrigin = parsed.origin.toLowerCase();
  if (expectedOrigin && normalizedOrigin !== expectedOrigin.toLowerCase()) {
    throw new CliError(
      `Verification URL origin (${normalizedOrigin}) does not match expected origin (${expectedOrigin}).`,
      {
        code: 'VERIFICATION_ORIGIN_MISMATCH',
        exitCode: EXIT_CODES.ERROR,
      }
    );
  }

  return parsed.toString();
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return undefined;
  const deltaMs = parsedDate - nowMs;
  if (deltaMs < 0) return undefined;
  return Math.min(deltaMs, MAX_RETRY_AFTER_MS);
}
