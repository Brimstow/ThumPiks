/**
 * Pure Functional Core for RFC 8628 CLI Device Authorization codes.
 *
 * - `user_code`: 8 chars from base-20 consonant charset (BCDFGHJKLMNPQRSTVWXZ),
 *   formatted as XXXX-XXXX (~34.5 bits, avoids ambiguous 0/O/1/I/L and accidental words).
 * - `device_code`: 256-bit CSPRNG secret stored strictly as SHA-256 hex digest.
 */

import crypto from 'crypto';
import type { ApiKeyDeviceInfo } from '../api-keys/types';

export const USER_CODE_CHARSET = 'BCDFGHJKLMNPQRSTVWXZ';
export const USER_CODE_LENGTH = 8;
const DEVICE_CODE_BYTE_LENGTH = 32;
const MAX_DEVICE_NAME_LENGTH = 64;
const USER_CODE_CHARSET_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;

export interface GeneratedUserCode {
  display: string;
  normalized: string;
}

export interface GeneratedDeviceCode {
  plaintext: string;
  hash: string;
}

export function hashDeviceCode(rawDeviceCode: string): string {
  return crypto.createHash('sha256').update(rawDeviceCode).digest('hex');
}

export function generateDeviceCode(): GeneratedDeviceCode {
  const plaintext = crypto
    .randomBytes(DEVICE_CODE_BYTE_LENGTH)
    .toString('base64url');
  return {
    plaintext,
    hash: hashDeviceCode(plaintext),
  };
}

export function generateUserCode(): GeneratedUserCode {
  let normalized = '';
  for (let i = 0; i < USER_CODE_LENGTH; i += 1) {
    const idx = crypto.randomInt(0, USER_CODE_CHARSET.length);
    normalized += USER_CODE_CHARSET[idx] ?? 'B';
  }
  const display = `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}`;
  return { display, normalized };
}

/**
 * Normalize human-entered RFC 8628 user codes: uppercase, strip hyphens/spaces,
 * and verify exact 8-character membership in the base-20 consonant charset.
 */
export function normalizeUserCode(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const cleaned = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (!USER_CODE_CHARSET_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function sanitizeDeviceField(
  raw: unknown,
  maxLen: number
): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.slice(0, maxLen);
}

export function buildCliDeviceInfo(input: {
  os?: unknown;
  hostname?: unknown;
  cliVersion?: unknown;
}): ApiKeyDeviceInfo {
  const os = sanitizeDeviceField(input.os, 32);
  const hostname = sanitizeDeviceField(input.hostname, 32);
  const cliVersion = sanitizeDeviceField(input.cliVersion, 20);
  const info: ApiKeyDeviceInfo = {};
  if (os) info.os = os;
  if (hostname) info.hostname = hostname;
  if (cliVersion) info.cliVersion = cliVersion;
  return info;
}

export function buildCliDeviceName(info: ApiKeyDeviceInfo): string {
  const base = 'ThumPiks CLI';
  if (info.os && info.hostname) {
    return `${base} — ${info.os} (${info.hostname})`.slice(
      0,
      MAX_DEVICE_NAME_LENGTH
    );
  }
  if (info.os) {
    return `${base} — ${info.os}`.slice(0, MAX_DEVICE_NAME_LENGTH);
  }
  if (info.hostname) {
    return `${base} — ${info.hostname}`.slice(0, MAX_DEVICE_NAME_LENGTH);
  }
  return base;
}
