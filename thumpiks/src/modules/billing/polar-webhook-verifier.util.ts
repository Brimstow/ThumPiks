/**
 * Polar Webhook Dual-Key Signature Verifier
 *
 * Supports both signing schemes used by Polar while staying on @polar-sh/sdk@0.46.4:
 * 1. Standard Webhooks (Polar-generated secrets created on/after 8 Sep 2026 00:00 UTC):
 *    `whsec_<base64>` passed directly to `standardwebhooks` (strips prefix, base64-decodes).
 * 2. Legacy Polar HMAC (secrets created before 8 Sep 2026 or custom secrets):
 *    UTF-8 bytes of the full secret string (base64-encoded before passing to `standardwebhooks`).
 *
 * Important security invariants:
 * - Never UTF-8-decode raw base64 key bytes (corrupts non-UTF-8 HMAC keys with U+FFFD).
 * - Only fall back from Standard Webhooks to Legacy HMAC on signature mismatch
 *   ("No matching signature found") or constructor base64-decode failure — NEVER
 *   on missing headers, malformed headers, or replay-window timestamp errors.
 */

import {
  Webhook,
  WebhookVerificationError as StdWebhookVerificationError,
} from 'standardwebhooks';

export type PolarDateValue = Date | string | null | undefined;

export interface PolarOrderSubscription {
  current_period_start?: PolarDateValue;
  currentPeriodStart?: PolarDateValue;
  current_period_end?: PolarDateValue;
  currentPeriodEnd?: PolarDateValue;
}

export interface PolarWebhookEvent {
  type: string;
  data: {
    id: string;
    status?: string;
    metadata?: Record<string, string>;
    customer_id?: string;
    customerId?: string;
    subscription_id?: string;
    subscriptionId?: string;
    subscription?: PolarOrderSubscription | null;
    product_id?: string;
    productId?: string;
    billing_reason?: string;
    billingReason?: string;
    current_period_start?: PolarDateValue;
    currentPeriodStart?: PolarDateValue;
    current_period_end?: PolarDateValue;
    currentPeriodEnd?: PolarDateValue;
    cancel_at_period_end?: boolean;
    cancelAtPeriodEnd?: boolean;
  };
}

export type PolarWebhookSigningScheme = 'standard' | 'legacy';

export interface VerifiedPolarWebhookResult {
  event: PolarWebhookEvent;
  scheme: PolarWebhookSigningScheme;
}

export class PolarWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolarWebhookVerificationError';
  }
}

export class PolarWebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolarWebhookPayloadError';
  }
}

function normalizeWebhookHeaders(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const getHeader = (name: string): string => {
    const direct = headers[name];
    const value =
      direct !== undefined
        ? direct
        : Object.entries(headers).find(
            ([key]) => key.toLowerCase() === name
          )?.[1];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return '';
  };

  return {
    'webhook-id': getHeader('webhook-id').trim(),
    'webhook-timestamp': getHeader('webhook-timestamp').trim(),
    'webhook-signature': getHeader('webhook-signature').trim(),
  };
}

function isSignatureMismatchError(err: unknown): boolean {
  return (
    err instanceof StdWebhookVerificationError &&
    /no matching signature/i.test(err.message)
  );
}

function assertValidPolarWebhookPayload(parsed: unknown): PolarWebhookEvent {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PolarWebhookPayloadError('Webhook payload must be a JSON object');
  }

  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.type !== 'string' ||
    candidate.type.trim().length === 0
  ) {
    throw new PolarWebhookPayloadError('Webhook payload missing event type');
  }

  if (
    !candidate.data ||
    typeof candidate.data !== 'object' ||
    Array.isArray(candidate.data)
  ) {
    throw new PolarWebhookPayloadError('Webhook payload missing data object');
  }

  return parsed as PolarWebhookEvent;
}

/**
 * Verify a raw Polar webhook request against Standard Webhooks first, falling
 * back to legacy Polar UTF-8 HMAC only on signature mismatch or non-base64
 * legacy secret construction errors.
 */
export function verifyPolarWebhookEvent(
  rawBody: string | Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string
): VerifiedPolarWebhookResult {
  const trimmedSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!trimmedSecret) {
    throw new PolarWebhookVerificationError('Webhook secret is empty');
  }

  const normalizedHeaders = normalizeWebhookHeaders(headers);
  let shouldTryLegacy = false;

  // Attempt 1: Standard Webhooks (post-Sep 8, 2026 `whsec_<base64>` secrets)
  let standardWebhook: Webhook | null = null;
  try {
    standardWebhook = new Webhook(trimmedSecret);
  } catch {
    // Legacy non-base64 secrets (e.g. `polar_whs_...` or custom strings) fail base64 decoding
    shouldTryLegacy = true;
  }

  if (standardWebhook) {
    try {
      const parsed = standardWebhook.verify(rawBody, normalizedHeaders);
      return {
        event: assertValidPolarWebhookPayload(parsed),
        scheme: 'standard',
      };
    } catch (err: unknown) {
      if (isSignatureMismatchError(err)) {
        shouldTryLegacy = true;
      } else if (err instanceof StdWebhookVerificationError) {
        // Missing headers, invalid signature format, or expired/future timestamp: fail immediately
        throw new PolarWebhookVerificationError(err.message);
      } else if (err instanceof PolarWebhookPayloadError) {
        throw err;
      } else {
        throw new PolarWebhookPayloadError(
          err instanceof Error ? err.message : 'Invalid webhook payload'
        );
      }
    }
  }

  if (!shouldTryLegacy) {
    throw new PolarWebhookVerificationError('Invalid webhook signature');
  }

  // Attempt 2: Legacy Polar HMAC (UTF-8 bytes of the full secret string)
  try {
    const legacyBase64Secret = Buffer.from(trimmedSecret, 'utf-8').toString(
      'base64'
    );
    const legacyWebhook = new Webhook(legacyBase64Secret);
    const parsed = legacyWebhook.verify(rawBody, normalizedHeaders);
    return {
      event: assertValidPolarWebhookPayload(parsed),
      scheme: 'legacy',
    };
  } catch (err: unknown) {
    if (err instanceof StdWebhookVerificationError) {
      throw new PolarWebhookVerificationError(err.message);
    }
    if (err instanceof PolarWebhookPayloadError) {
      throw err;
    }
    throw new PolarWebhookPayloadError(
      err instanceof Error ? err.message : 'Invalid webhook payload'
    );
  }
}
