import { Webhook } from 'standardwebhooks';
import {
  PolarWebhookPayloadError,
  PolarWebhookVerificationError,
  verifyPolarWebhookEvent,
} from '../polar-webhook-verifier.util';

interface SignedWebhookRequest {
  rawBody: Buffer;
  headers: Record<string, string>;
}

function signStandardWebhook(
  payload: string | Buffer,
  secret: string,
  options?: { msgId?: string; timestamp?: Date }
): SignedWebhookRequest {
  const rawBody = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload, 'utf-8');
  const msgId = options?.msgId ?? 'msg_polar_test_1';
  const timestamp = options?.timestamp ?? new Date();
  const timestampSec = String(Math.floor(timestamp.getTime() / 1000));
  const signature = new Webhook(secret).sign(msgId, timestamp, rawBody);

  return {
    rawBody,
    headers: {
      'webhook-id': msgId,
      'webhook-timestamp': timestampSec,
      'webhook-signature': signature,
    },
  };
}

function signLegacyPolarWebhook(
  payload: string | Buffer,
  secret: string,
  options?: { msgId?: string; timestamp?: Date }
): SignedWebhookRequest {
  const legacyBase64Secret = Buffer.from(secret, 'utf-8').toString('base64');
  return signStandardWebhook(payload, legacyBase64Secret, options);
}

describe('verifyPolarWebhookEvent', () => {
  const sampleEvent = {
    type: 'order.paid',
    data: {
      id: 'order_123',
      billing_reason: 'subscription_cycle',
      subscription_id: 'sub_456',
    },
  };
  const samplePayload = JSON.stringify(sampleEvent);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('verifies a valid post-Sep 8 Standard Webhooks whsec_<base64> signature', () => {
    const rawKey = Buffer.from('0123456789abcdef0123456789abcdef', 'utf-8');
    const secret = `whsec_${rawKey.toString('base64')}`;
    const { rawBody, headers } = signStandardWebhook(samplePayload, secret);

    const result = verifyPolarWebhookEvent(rawBody, headers, secret);

    expect(result).toEqual({
      event: sampleEvent,
      scheme: 'standard',
    });
  });

  it('verifies non-UTF-8 binary key bytes without UTF-8 replacement corruption', () => {
    const binaryKey = Buffer.from([
      0xff, 0xfe, 0xfd, 0x80, 0x81, 0x90, 0xa0, 0xb0, 0xc0, 0xc1, 0xd0, 0xe0,
      0xf0, 0xf1, 0xfa, 0xfb, 0x00, 0x7f, 0x82, 0x83, 0x9f, 0xaf, 0xbf, 0xcf,
      0xdf, 0xef, 0xfc, 0xaa, 0xbb, 0xcc, 0xdd, 0xee,
    ]);
    // Confirm this key cannot round-trip through UTF-8 intact
    expect(Buffer.from(binaryKey.toString('utf8'), 'utf8')).not.toEqual(
      binaryKey
    );

    const secret = `whsec_${binaryKey.toString('base64')}`;
    const { rawBody, headers } = signStandardWebhook(samplePayload, secret);

    const result = verifyPolarWebhookEvent(rawBody, headers, secret);

    expect(result).toEqual({
      event: sampleEvent,
      scheme: 'standard',
    });
  });

  it('falls back to legacy HMAC for non-base64 polar_whs_... secret', () => {
    const legacySecret = 'polar_whs_legacy-custom-secret-!@#';
    const { rawBody, headers } = signLegacyPolarWebhook(
      samplePayload,
      legacySecret
    );

    const result = verifyPolarWebhookEvent(rawBody, headers, legacySecret);

    expect(result).toEqual({
      event: sampleEvent,
      scheme: 'legacy',
    });
  });

  it('falls back to legacy UTF-8 HMAC when a whsec_<base64> secret was signed using full UTF-8 bytes', () => {
    const secret = `whsec_${Buffer.from('legacy-whsec-key-material', 'utf-8').toString('base64')}`;
    const { rawBody, headers } = signLegacyPolarWebhook(samplePayload, secret);

    const result = verifyPolarWebhookEvent(rawBody, headers, secret);

    expect(result).toEqual({
      event: sampleEvent,
      scheme: 'legacy',
    });
  });

  it('throws PolarWebhookVerificationError on tampered body', () => {
    const secret = `whsec_${Buffer.from('tamper-check-secret-bytes', 'utf-8').toString('base64')}`;
    const { headers } = signStandardWebhook(samplePayload, secret);
    const tamperedBody = Buffer.from(
      JSON.stringify({ ...sampleEvent, data: { id: 'order_tampered' } }),
      'utf-8'
    );

    expect(() =>
      verifyPolarWebhookEvent(tamperedBody, headers, secret)
    ).toThrow(PolarWebhookVerificationError);
  });

  it('throws PolarWebhookVerificationError on wrong secret', () => {
    const signingSecret = `whsec_${Buffer.from('signing-secret-bytes-1234', 'utf-8').toString('base64')}`;
    const wrongSecret = `whsec_${Buffer.from('different-secret-bytes-99', 'utf-8').toString('base64')}`;
    const { rawBody, headers } = signStandardWebhook(
      samplePayload,
      signingSecret
    );

    expect(() =>
      verifyPolarWebhookEvent(rawBody, headers, wrongSecret)
    ).toThrow(PolarWebhookVerificationError);
  });

  it('throws PolarWebhookVerificationError immediately on expired timestamp without falling back to legacy', () => {
    const secret = `whsec_${Buffer.from('expired-ts-secret-bytes-1', 'utf-8').toString('base64')}`;
    const staleDate = new Date(Date.now() - 6 * 60 * 1000);
    const { rawBody, headers } = signStandardWebhook(samplePayload, secret, {
      timestamp: staleDate,
    });
    const verifySpy = jest.spyOn(Webhook.prototype, 'verify');

    let caught: unknown;
    try {
      verifyPolarWebhookEvent(rawBody, headers, secret);
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PolarWebhookVerificationError);
    expect((caught as Error).message).toMatch(/too old|timestamp/i);
    expect((caught as Error).message).not.toMatch(/no matching signature/i);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it.each(['webhook-id', 'webhook-timestamp', 'webhook-signature'] as const)(
    'throws PolarWebhookVerificationError when %s header is missing',
    missingHeader => {
      const secret = `whsec_${Buffer.from('missing-header-secret-123', 'utf-8').toString('base64')}`;
      const { rawBody, headers } = signStandardWebhook(samplePayload, secret);
      const incompleteHeaders: Record<string, string | undefined> = {
        ...headers,
      };
      delete incompleteHeaders[missingHeader];

      expect(() =>
        verifyPolarWebhookEvent(rawBody, incompleteHeaders, secret)
      ).toThrow(PolarWebhookVerificationError);
    }
  );

  it('throws PolarWebhookVerificationError when secret is empty or whitespace', () => {
    const validSecret = `whsec_${Buffer.from('empty-test-secret-123456', 'utf-8').toString('base64')}`;
    const { rawBody, headers } = signStandardWebhook(
      samplePayload,
      validSecret
    );

    expect(() => verifyPolarWebhookEvent(rawBody, headers, '')).toThrow(
      PolarWebhookVerificationError
    );
    expect(() => verifyPolarWebhookEvent(rawBody, headers, '   ')).toThrow(
      PolarWebhookVerificationError
    );
  });

  it.each([
    { label: 'malformed JSON', payload: '{not-valid-json' },
    {
      label: 'payload missing type',
      payload: JSON.stringify({ data: { id: 'sub_1' } }),
    },
    {
      label: 'payload missing data',
      payload: JSON.stringify({ type: 'subscription.updated' }),
    },
    {
      label: 'payload with array data',
      payload: JSON.stringify({ type: 'subscription.updated', data: [] }),
    },
  ])(
    'throws PolarWebhookPayloadError for valid signature with $label',
    ({ payload }) => {
      const secret = `whsec_${Buffer.from('payload-validation-secret', 'utf-8').toString('base64')}`;
      const { rawBody, headers } = signStandardWebhook(payload, secret);

      expect(() => verifyPolarWebhookEvent(rawBody, headers, secret)).toThrow(
        PolarWebhookPayloadError
      );
    }
  );

  it('normalizes and accepts mixed-case webhook header keys', () => {
    const secret = `whsec_${Buffer.from('mixed-case-header-secret1', 'utf-8').toString('base64')}`;
    const { rawBody, headers } = signStandardWebhook(samplePayload, secret);

    const mixedCaseHeaders: Record<string, string | undefined> = {
      'Webhook-Id': headers['webhook-id'],
      'Webhook-Timestamp': headers['webhook-timestamp'],
      'Webhook-Signature': headers['webhook-signature'],
    };

    const result = verifyPolarWebhookEvent(rawBody, mixedCaseHeaders, secret);

    expect(result).toEqual({
      event: sampleEvent,
      scheme: 'standard',
    });
  });
});
