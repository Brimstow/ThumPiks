/**
 * Pure Functional Core for Personal API Key generation, syntax/CRC32
 * verification, hashing, and constant-time digest comparison.
 *
 * Token shape: tpk_<live|test>_<43-char-base64url(256-bit)>_<8-char-hex-crc32>
 * Underscore delimiters allow double-click selection and clean secret scanning.
 */

import crypto from 'crypto';

export type ApiKeyEnvironment = 'live' | 'test';

export interface GeneratedApiKeyToken {
  plaintext: string;
  keyPrefix: string;
  keyHash: string;
}

const SECRET_BYTE_LENGTH = 32;
const KEY_PREFIX_LENGTH = 16;
const HEX_SHA256_LENGTH = 64;
const CRC32_POLYNOMIAL = 0xedb88320;
const CRC32_INIT = 0xffffffff;
const CRC32_BITS = 8;
const CRC32_HEX_LENGTH = 8;
const BITS_IN_BYTE = 8;
const TABLE_SIZE = 256;

const API_KEY_TOKEN_RE = /^tpk_(live|test)_([A-Za-z0-9_-]{43})_([0-9a-f]{8})$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(TABLE_SIZE);
  for (let i = 0; i < TABLE_SIZE; i += 1) {
    let entry = i;
    for (let bit = 0; bit < BITS_IN_BYTE; bit += 1) {
      entry =
        (entry & 1) !== 0 ? (entry >>> 1) ^ CRC32_POLYNOMIAL : entry >>> 1;
    }
    table[i] = entry >>> 0;
  }
  return table;
})();

/**
 * Pure IEEE 802.3 CRC32 (runtime-safe across all Node 20+ versions; avoids
 * `zlib.crc32` which is missing on Node < 20.15 / < 22.2).
 */
export function crc32(buffer: Buffer): number {
  let crc = CRC32_INIT;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i] ?? 0;
    const tableIndex = (crc ^ byte) & 0xff;
    crc = ((crc >>> CRC32_BITS) ^ (CRC32_TABLE[tableIndex] ?? 0)) >>> 0;
  }
  return (crc ^ CRC32_INIT) >>> 0;
}

function computeChecksumHex(body: string): string {
  return crc32(Buffer.from(body, 'utf8'))
    .toString(16)
    .padStart(CRC32_HEX_LENGTH, '0');
}

/**
 * Hash a high-entropy API key using SHA-256 (or HMAC-SHA256 when a server
 * pepper is supplied). Password KDFs are intentionally NOT used for 256-bit
 * random machine tokens.
 */
export function hashApiKey(rawKey: string, pepper?: string): string {
  if (pepper && pepper.length > 0) {
    return crypto.createHmac('sha256', pepper).update(rawKey).digest('hex');
  }
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/**
 * Generate a new CSPRNG-backed API key token plus its non-secret display
 * prefix and stored hash digest.
 */
export function generateApiKeyToken(
  env: ApiKeyEnvironment = 'live',
  pepper?: string
): GeneratedApiKeyToken {
  const secretPart = crypto
    .randomBytes(SECRET_BYTE_LENGTH)
    .toString('base64url');
  const body = `tpk_${env}_${secretPart}`;
  const checksum = computeChecksumHex(body);
  const plaintext = `${body}_${checksum}`;
  const keyPrefix = plaintext.slice(0, KEY_PREFIX_LENGTH);
  const keyHash = hashApiKey(plaintext, pepper);

  return { plaintext, keyPrefix, keyHash };
}

/**
 * Offline format + IEEE 802.3 CRC32 verification (zero DB calls).
 * Rejects typos, missing prefixes, wrong lengths, whitespace, and forged keys.
 */
export function isSyntacticallyValidApiKey(rawKey: string): boolean {
  if (typeof rawKey !== 'string') {
    return false;
  }
  const match = API_KEY_TOKEN_RE.exec(rawKey);
  if (!match) {
    return false;
  }
  const env = match[1];
  const secretPart = match[2];
  const providedChecksum = match[3];
  if (!env || !secretPart || !providedChecksum) {
    return false;
  }
  const body = `tpk_${env}_${secretPart}`;
  return computeChecksumHex(body) === providedChecksum;
}

/**
 * Constant-time comparison for 64-char hex SHA-256 digests.
 * Returns false (never throws RangeError) for mismatched lengths or non-hex.
 */
export function timingSafeHashEquals(aHex: string, bHex: string): boolean {
  if (
    typeof aHex !== 'string' ||
    typeof bHex !== 'string' ||
    aHex.length !== HEX_SHA256_LENGTH ||
    bHex.length !== HEX_SHA256_LENGTH ||
    !HEX_SHA256_RE.test(aHex) ||
    !HEX_SHA256_RE.test(bHex)
  ) {
    return false;
  }
  const aBuf = Buffer.from(aHex, 'hex');
  const bBuf = Buffer.from(bHex, 'hex');
  if (aBuf.byteLength !== bBuf.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

/**
 * Extract the non-secret display prefix used for composite brute-force keys.
 */
export function extractApiKeyPrefix(rawKey: string): string {
  return rawKey.slice(0, KEY_PREFIX_LENGTH);
}

/**
 * Lightweight check indicating a bearer token claims to be a ThumPiks API key.
 */
export function looksLikeApiKey(rawToken: string | undefined): boolean {
  return typeof rawToken === 'string' && rawToken.startsWith('tpk_');
}
