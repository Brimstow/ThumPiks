import {
  redactTelemetryString,
  normalizeStackSummary,
  canonicalizeMessageForFingerprint,
  computeEventFingerprint,
  sanitizeBreadcrumbs,
} from '../telemetry-redactor.util';

describe('telemetry-redactor.util', () => {
  it('redacts tokens, JWTs, cookies, API keys (including fal_sk_), emails, URL creds, and data URIs', () => {
    const input = [
      'Authorization: Bearer secret-token-123',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123',
      'Cookie: accessToken=abc; refreshToken=xyz',
      'https://alice:hunter2@api.example.com/v1',
      'key=fal_sk_1234567890:secretpart',
      'sk_live_51AbcDefGhIjKlMn',
      'user=alice@example.com',
      'img=data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA',
    ].join(' | ');

    const out = redactTelemetryString(input, 2000);
    expect(out).not.toContain('secret-token-123');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).not.toContain('refreshToken=xyz');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('fal_sk_1234567890');
    expect(out).not.toContain('sk_live_51AbcDefGhIjKlMn');
    expect(out).not.toContain('alice@example.com');
    expect(out).not.toContain('iVBORw0KGgoAAAANSUhEUgAA');
    expect(out).toContain('[REDACTED_DATA_URI]');
    expect(out).toContain('[REDACTED_JWT]');
    expect(out).toContain('[REDACTED_EMAIL]');
  });

  it('redacts quoted JSON, escaped JSON, and single-quoted secrets without mangling prose', () => {
    const input = [
      '{"cookie":"sid=SECRET_COOKIE","password":"SECRET_PASSWORD"}',
      '{\\"token\\":\\"SECRET_TOKEN\\"}',
      "{'secret':'SECRET_SINGLE'}",
      'authorization: "Bearer SECRET_AUTH_HDR"',
      'missing Bearer token in request',
    ].join(' | ');

    const out = redactTelemetryString(input, 2000);
    expect(out).not.toContain('SECRET_COOKIE');
    expect(out).not.toContain('SECRET_PASSWORD');
    expect(out).not.toContain('SECRET_TOKEN');
    expect(out).not.toContain('SECRET_SINGLE');
    expect(out).not.toContain('SECRET_AUTH_HDR');
    expect(out).toContain('missing Bearer token in request');
  });

  it('truncates oversized input BEFORE regex scrubbing (ReDoS protection)', () => {
    const huge = `Bearer ${'a'.repeat(50_000)}`;
    const start = Date.now();
    const out = redactTelemetryString(huge, 200);
    expect(Date.now() - start).toBeLessThan(200);
    expect(out.length).toBeLessThanOrEqual(200);
  });

  it('normalizes stack traces across Vite chunk hashes and line/column jitter while filtering node_modules', () => {
    const stackA = [
      'TypeError: Cannot read properties of undefined',
      '    at renderToolbar (https://staging--app.netlify.app/assets/main-CioJFSTC.js:120:45)',
      '    at node_modules/react-dom/cjs/react-dom.production.min.js:10:2',
      '    at chrome-extension://abcdef/content.js:1:1',
      '    at CanvasEngine (https://staging--app.netlify.app/assets/studio-AbCdEf12.js:88:12)',
    ].join('\n');

    const stackB = [
      'TypeError: Cannot read properties of undefined',
      '    at renderToolbar (https://thumpiks.com/assets/main-ZyXwVu98.js:499:7)',
      '    at node_modules/react-dom/cjs/react-dom.production.min.js:999:99',
      '    at CanvasEngine (https://thumpiks.com/assets/studio-11223344.js:102:3)',
    ].join('\n');

    const sumA = normalizeStackSummary(stackA);
    const sumB = normalizeStackSummary(stackB);
    expect(sumA).toBe(sumB);
    expect(sumA).not.toContain('node_modules');
    expect(sumA).not.toContain('chrome-extension');

    const fpA = computeEventFingerprint({
      kind: 'react_crash',
      message: 'boom',
      stackSummary: sumA,
    });
    const fpB = computeEventFingerprint({
      kind: 'react_crash',
      message: 'boom',
      stackSummary: sumB,
    });
    expect(fpA).toMatch(/^[0-9a-f]{16}$/);
    expect(fpA).toBe(fpB);
  });

  it('canonicalizes UUIDs and 4+ digit IDs while preserving 3-digit HTTP status codes', () => {
    const m1 = canonicalizeMessageForFingerprint(
      'Request failed (429) for job 550e8400-e29b-41d4-a716-446655440000 id 987654'
    );
    const m2 = canonicalizeMessageForFingerprint(
      'Request failed (429) for job 11111111-2222-3333-4444-555555555555 id 123456'
    );
    expect(m1).toBe(m2);
    expect(m1).toContain('429');

    const fp429 = computeEventFingerprint({
      kind: 'tool_error',
      action: 'remove-background',
      message: 'Request failed (429)',
    });
    const fp500 = computeEventFingerprint({
      kind: 'tool_error',
      action: 'remove-background',
      message: 'Request failed (500)',
    });
    expect(fp429).not.toBe(fp500);
  });

  it('sanitizes breadcrumbs to strict scalar fields and strips data URIs', () => {
    const out = sanitizeBreadcrumbs([
      {
        ts: 12345,
        kind: 'tool_error',
        action: 'remove-background',
        status: 500,
        meta: {
          preview: 'data:image/png;base64,AAAA',
          nested: { bad: true },
          ok: true,
        },
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out?.[0]?.meta).toEqual({
      preview: '[REDACTED_DATA_URI]',
      ok: true,
    });
  });

  it('delegates to secret-redactor.util: scrubs tpk_ keys, SVG data URIs, blob URLs, query params while preserving prose', () => {
    const input = [
      'tpk_live_SecretKey12345',
      'data:image/svg+xml;utf8,%3Csvg%3Esecret%3C%2Fsvg%3E',
      'blob:https://app.thumpiks.com/abc-123-def',
      'https://app.thumpiks.com/oauth?code=secretOauth&state=secretState',
      'error code=INVALID_TIER',
      'contact user@example.com',
    ].join(' | ');

    const out = redactTelemetryString(input, 2000);
    expect(out).not.toContain('SecretKey12345');
    expect(out).not.toContain('%3Csvg%3Esecret');
    expect(out).not.toContain('abc-123-def');
    expect(out).not.toContain('secretOauth');
    expect(out).not.toContain('secretState');
    expect(out).not.toContain('user@example.com');
    expect(out).toContain('[REDACTED_API_KEY]');
    expect(out).toContain('[REDACTED_DATA_URI]');
    expect(out).toContain('[REDACTED_BLOB_URL]');
    expect(out).toContain('[REDACTED_EMAIL]');
    expect(out).toContain('code=INVALID_TIER');
  });
});
