import crypto from 'crypto';

export const DEMO_CHECKOUT_SCOPE = 'demo_credit_pack';
export const DEMO_CHECKOUT_TTL_SECONDS = 1800; // 30 minutes
export const MAX_DEMO_TOKEN_LENGTH = 512;

const DEMO_TOKEN_PREFIX = 'demo_pack_';
const DEMO_TOKEN_RE = /^demo_pack_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

export interface VerifiedDemoCreditPackSession {
  sid: string;
  uid: string;
  pid: string;
  exp: number;
}

function getDemoCheckoutSigningKey(): Buffer {
  const baseSecret =
    process.env.JWT_SECRET ||
    process.env.REFRESH_TOKEN_SECRET ||
    'thumpiks-dev-demo-checkout-secret';
  return crypto
    .createHmac('sha256', baseSecret)
    .update('thumpiks:demo-checkout:v1')
    .digest();
}

/**
 * Mint an HMAC-SHA256 signed demo credit-pack checkout session token
 * bound to a specific user ID, pack ID, random session ID, and expiry.
 */
export function signDemoCreditPackSession(
  userId: string,
  packId: string,
  ttlSeconds = DEMO_CHECKOUT_TTL_SECONDS
): string {
  const payload = {
    v: 1,
    scope: DEMO_CHECKOUT_SCOPE,
    sid: crypto.randomUUID(),
    uid: userId,
    pid: packId,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url'
  );
  const sigB64 = crypto
    .createHmac('sha256', getDemoCheckoutSigningKey())
    .update(payloadB64)
    .digest('base64url');
  return `${DEMO_TOKEN_PREFIX}${payloadB64}.${sigB64}`;
}

/**
 * Verify an HMAC-SHA256 signed demo credit-pack checkout token in constant time,
 * ensuring exact binding to `expectedUserId`, `expectedPackId`, scope, and expiry.
 */
export function verifyDemoCreditPackSession(
  token: string,
  expectedUserId: string,
  expectedPackId: string
): VerifiedDemoCreditPackSession | null {
  if (typeof token !== 'string' || token.length > MAX_DEMO_TOKEN_LENGTH) {
    return null;
  }

  const match = DEMO_TOKEN_RE.exec(token);
  if (!match?.[1] || !match[2]) {
    return null;
  }

  const payloadB64 = match[1];
  const sigB64 = match[2];

  const expectedSig = crypto
    .createHmac('sha256', getDemoCheckoutSigningKey())
    .update(payloadB64)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }

  if (
    expectedSig.length !== actualSig.length ||
    !crypto.timingSafeEqual(expectedSig, actualSig)
  ) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const json = JSON.parse(raw) as unknown;
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return null;
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return null;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    parsed.v !== 1 ||
    parsed.scope !== DEMO_CHECKOUT_SCOPE ||
    typeof parsed.sid !== 'string' ||
    parsed.sid.length === 0 ||
    parsed.uid !== expectedUserId ||
    parsed.pid !== expectedPackId ||
    typeof parsed.exp !== 'number' ||
    parsed.exp <= nowSeconds
  ) {
    return null;
  }

  return {
    sid: parsed.sid,
    uid: parsed.uid,
    pid: parsed.pid,
    exp: parsed.exp,
  };
}
