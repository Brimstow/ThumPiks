import crypto from 'crypto';

export interface VerifySvixOptions {
  rawBody: Buffer | string | undefined;
  headers: Record<string, string | string[] | undefined>;
  secret: string;
  toleranceSeconds?: number;
}

export interface VerifySvixResult {
  valid: boolean;
  reason?: string;
}

function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(value)) {
        return value[0];
      }
      return value;
    }
  }
  return undefined;
}

/**
 * Verify a Svix webhook signature (used by Resend webhooks).
 * Spec: https://docs.svix.com/receiving/verifying-payloads/how-manual
 */
export function verifySvixSignature(
  options: VerifySvixOptions
): VerifySvixResult {
  const { rawBody, headers, secret, toleranceSeconds = 300 } = options;

  if (!rawBody) {
    return { valid: false, reason: 'Missing raw request body' };
  }

  const svixId = getHeaderValue(headers, 'svix-id');
  const svixTimestamp = getHeaderValue(headers, 'svix-timestamp');
  const svixSignature = getHeaderValue(headers, 'svix-signature');

  if (!svixId || !svixTimestamp || !svixSignature) {
    return { valid: false, reason: 'Missing required Svix headers' };
  }

  if (!/^\d+$/.test(svixTimestamp)) {
    return { valid: false, reason: 'Invalid Svix timestamp' };
  }

  const timestampSec = parseInt(svixTimestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > toleranceSeconds) {
    return { valid: false, reason: 'Svix timestamp outside tolerance window' };
  }

  const secretKey = secret.startsWith('whsec_')
    ? secret.slice('whsec_'.length)
    : secret;
  const secretBytes = Buffer.from(secretKey, 'base64');
  if (secretBytes.length === 0) {
    return { valid: false, reason: 'Invalid webhook secret' };
  }

  const bodyText = Buffer.isBuffer(rawBody)
    ? rawBody.toString('utf8')
    : rawBody;
  const signedContent = `${svixId}.${svixTimestamp}.${bodyText}`;
  const expectedSig = crypto
    .createHmac('sha256', secretBytes)
    .update(signedContent)
    .digest('base64');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');

  const candidates = svixSignature.trim().split(/\s+/);
  for (const candidate of candidates) {
    const commaIdx = candidate.indexOf(',');
    if (commaIdx === -1) continue;
    const version = candidate.slice(0, commaIdx);
    const sig = candidate.slice(commaIdx + 1);
    if (version !== 'v1' || !sig) continue;

    const sigBuf = Buffer.from(sig, 'utf8');
    if (
      sigBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return { valid: true };
    }
  }

  return { valid: false, reason: 'No matching v1 signature' };
}
