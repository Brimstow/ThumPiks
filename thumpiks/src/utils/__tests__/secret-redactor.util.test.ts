import {
  DEFAULT_LOG_REDACT_MAX_LEN,
  TPK_API_KEY_RE,
  DATA_URI_RE,
  BLOB_URL_RE,
  URL_CREDS_RE,
  BEARER_TOKEN_RE,
  JWT_RE,
  PROVIDER_PREFIX_KEY_RE,
  SK_DASH_KEY_RE,
  AWS_KEY_RE,
  GOOGLE_API_KEY_RE,
  ALWAYS_SENSITIVE_KV_RE,
  QUERY_ONLY_SENSITIVE_PARAM_RE,
  EMAIL_RE,
  stripControlChars,
  redactDataUris,
  redactSecretString,
  redactSecretsInValue,
} from '../secret-redactor.util';

describe('secret-redactor.util', () => {
  it('exports DEFAULT_LOG_REDACT_MAX_LEN as 16384 and expected exports (no unused DATA_SVG_URI_RE)', () => {
    expect(DEFAULT_LOG_REDACT_MAX_LEN).toBe(16_384);
    expect(typeof redactDataUris).toBe('function');
    for (const re of [
      TPK_API_KEY_RE,
      DATA_URI_RE,
      BLOB_URL_RE,
      URL_CREDS_RE,
      BEARER_TOKEN_RE,
      JWT_RE,
      PROVIDER_PREFIX_KEY_RE,
      SK_DASH_KEY_RE,
      AWS_KEY_RE,
      GOOGLE_API_KEY_RE,
      ALWAYS_SENSITIVE_KV_RE,
      QUERY_ONLY_SENSITIVE_PARAM_RE,
      EMAIL_RE,
    ]) {
      expect(re).toBeInstanceOf(RegExp);
    }
  });

  it('redacts tpk_ keys, provider prefixes (incl. r8_, gsk_, hf_, fal_sk_), sk-, AWS, Google, Bearer, JWT, URL creds, blob URLs', () => {
    const tpk = 'tpk_live_AbCdEfGh12345678';
    const googleKey = `AIza${'S'.repeat(35)}`;
    const awsKey = 'AKIAIOSFODNN7EXAMPLE';
    const input = [
      `Authorization: Bearer ${tpk}`,
      'Authorization: Bearer opaque-bearer-secret-999',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sigValue123',
      'https://alice:s3cr3t@api.example.com/v1',
      'blob:https://app.thumpiks.com/550e8400-e29b-41d4-a716-446655440000',
      'fal_sk_123456:secretpart',
      'sk_live_51AbcDef',
      'sk_test_51AbcDef',
      'pk_live_51AbcDef',
      'pk_test_51AbcDef',
      'rk_live_51AbcDef',
      'rk_test_51AbcDef',
      'whsec_abc123',
      'ghp_abc123',
      'gho_abc123',
      'ghu_abc123',
      'ghs_abc123',
      'ghr_abc123',
      'github_pat_abc123',
      'polar_oat_abc123',
      're_resendSecret123',
      'r8_replicateSecret123',
      'gsk_groqSecret123',
      'hf_huggingFaceSecret123',
      'sk-openaiSecret12345',
      awsKey,
      googleKey,
    ].join(' | ');

    const out = redactSecretString(input, { redactEmails: true });
    expect(out).toContain('[REDACTED_API_KEY]');
    expect(out).toContain('[REDACTED_JWT]');
    expect(out).toContain('[REDACTED_BLOB_URL]');
    expect(out).not.toContain(tpk);
    expect(out).not.toContain('opaque-bearer-secret-999');
    expect(out).not.toContain('sigValue123');
    expect(out).not.toContain('s3cr3t');
    expect(out).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(out).not.toContain('secretpart');
    expect(out).not.toContain('51AbcDef');
    expect(out).not.toContain('whsec_abc123');
    expect(out).not.toContain('ghp_abc123');
    expect(out).not.toContain('gho_abc123');
    expect(out).not.toContain('ghu_abc123');
    expect(out).not.toContain('ghs_abc123');
    expect(out).not.toContain('ghr_abc123');
    expect(out).not.toContain('github_pat_abc123');
    expect(out).not.toContain('polar_oat_abc123');
    expect(out).not.toContain('resendSecret123');
    expect(out).not.toContain('replicateSecret123');
    expect(out).not.toContain('groqSecret123');
    expect(out).not.toContain('huggingFaceSecret123');
    expect(out).not.toContain('openaiSecret12345');
    expect(out).not.toContain(awsKey);
    expect(out).not.toContain(googleKey);
  });

  it('redacts raw and URL-encoded data:image/svg+xml URIs and generic data URIs', () => {
    const rawSvg =
      'img=data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><text>secret</text></svg> ok=1';
    const encodedSvg =
      'bg=url("data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Ctext%3Esecret2%3C%2Ftext%3E%3C%2Fsvg%3E") done';
    const pngDataUri =
      'pic=data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA next=ok';

    const outRaw = redactSecretString(rawSvg);
    expect(outRaw).not.toContain('secret');
    expect(outRaw).toContain('[REDACTED_DATA_URI]');
    expect(outRaw).toContain('ok=1');

    const outEncoded = redactSecretString(encodedSvg);
    expect(outEncoded).not.toContain('secret2');
    expect(outEncoded).toContain('[REDACTED_DATA_URI]');
    expect(outEncoded).toContain('done');

    const outPng = redactSecretString(pngDataUri);
    expect(outPng).not.toContain('iVBORw0KGgo');
    expect(outPng).toContain('[REDACTED_DATA_URI]');
    expect(outPng).toContain('next=ok');
  });

  it('scrubs percent-encoded SVGs with literal spaces/quotes, pre-truncated SVGs, base64 SVGs, and preserves trailing text', () => {
    const pctWithSpacesQuotes =
      'bg=data:image/svg+xml;utf8,%3Csvg width="100"%3Esecret%3C/svg%3E after';
    const outPct = redactSecretString(pctWithSpacesQuotes);
    expect(outPct).toBe('bg=[REDACTED_DATA_URI] after');

    const pctTruncated =
      'bg=data:image/svg+xml;utf8,%3Csvg width="100"%3Esecret';
    const outPctTrunc = redactSecretString(pctTruncated);
    expect(outPctTrunc).toBe('bg=[REDACTED_DATA_URI]');

    const rawClosed =
      'img=data:image/svg+xml;utf8,<svg width="100"><text>secret raw</text></svg> after';
    expect(redactSecretString(rawClosed)).toBe('img=[REDACTED_DATA_URI] after');

    const rawTruncated =
      'img=data:image/svg+xml;utf8,<svg width="100"><text>secret unclosed';
    expect(redactSecretString(rawTruncated)).toBe('img=[REDACTED_DATA_URI]');

    const base64Svg =
      'icon=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTAwIj48L3N2Zz4= after';
    expect(redactSecretString(base64Svg)).toBe(
      'icon=[REDACTED_DATA_URI] after'
    );

    // Unrelated raw <svg> later on the same line must NOT be eaten past a closed %3C/svg%3E
    const pctThenUnrelated =
      'a=data:image/svg+xml;utf8,%3Csvg%3Es1%3C/svg%3E b=<svg>keep</svg>';
    expect(redactSecretString(pctThenUnrelated)).toBe(
      'a=[REDACTED_DATA_URI] b=<svg>keep</svg>'
    );

    // Pre-truncated 16_384-char unclosed SVG finishes linearly in < 50ms
    const hugeUnclosed = `data:image/svg+xml;utf8,%3Csvg width="100"%3E${'x'.repeat(16_384)}`;
    const start = performance.now();
    const outHuge = redactSecretString(hugeUnclosed, { maxLen: 16_384 });
    expect(performance.now() - start).toBeLessThan(50);
    expect(outHuge).toBe('[REDACTED_DATA_URI]');

    // 2,000 repeated quoted data URIs with no blank lines must stay O(n) (< 50ms)
    const manyQuoted = '"data:a/b,x\n'.repeat(2000);
    const startMany = performance.now();
    const outMany = redactDataUris(manyQuoted);
    expect(performance.now() - startMany).toBeLessThan(50);
    expect(outMany).not.toContain('data:a/b,x');
    expect(outMany).toContain('"[REDACTED_DATA_URI]');

    const manyClosed = '"data:a/b,x"\n'.repeat(2000);
    const startClosed = performance.now();
    const outClosed = redactDataUris(manyClosed);
    expect(performance.now() - startClosed).toBeLessThan(50);
    expect(outClosed).toBe('"[REDACTED_DATA_URI]"\n'.repeat(2000));
  });

  it('eliminates O(n^2) scans for unclosed url(), SVG closers, missing commas, and repeated unclosed quotes', () => {
    // 1. url(data:a/b,x\n with zero ')'
    const manyUnclosedUrl = 'url(data:a/b,x\n'.repeat(2000);
    const tUrl = performance.now();
    const outUrl = redactDataUris(manyUnclosedUrl);
    expect(performance.now() - tUrl).toBeLessThan(50);
    expect(outUrl).toBe('url([REDACTED_DATA_URI]\n'.repeat(2000));

    // 2. data:image/svg+xml;utf8,x\n with zero SVG closers
    const manyUnclosedSvg = 'data:image/svg+xml;utf8,x\n'.repeat(2000);
    const tSvg = performance.now();
    const outSvg = redactDataUris(manyUnclosedSvg);
    expect(performance.now() - tSvg).toBeLessThan(50);
    expect(outSvg).toBe('[REDACTED_DATA_URI]\n'.repeat(2000));

    // 3. 'data:foo ' with zero commas
    const manyNoComma = 'data:foo '.repeat(5000);
    const tComma = performance.now();
    const outComma = redactDataUris(manyNoComma);
    expect(performance.now() - tComma).toBeLessThan(50);
    expect(outComma).toBe(manyNoComma);

    // 4. Repeated unclosed single-quoted URIs with no closing quote anywhere (escaped quotes inside)
    // Wait: two unescaped ' pair across lines, so construct unclosed quote with escaped \' before data:
    // Every opening ' has no unescaped closing ' before EOF when subsequent ones are preceded by \
    const manyUnclosedQuote =
      `'data:a/b,x\\${"\\'".repeat(0)}\n` + "\\'data:a/b,x\n".repeat(2000);
    const tQuote = performance.now();
    const outQuote = redactDataUris(manyUnclosedQuote);
    expect(performance.now() - tQuote).toBeLessThan(50);
    expect(outQuote).not.toContain('data:a/b,x');
    expect(outQuote).toContain('[REDACTED_DATA_URI]');
  });

  it('handles delimiter-aware forgiving-base64 bridging, quoted/url() contexts, and unclosed SVG line boundaries', () => {
    // Forgiving-base64 bridging
    expect(redactDataUris('data:image/png;base64,AAAA BBBB')).toBe(
      '[REDACTED_DATA_URI]'
    );
    expect(redactDataUris('data:image/png;base64,AAAA\nBBBB')).toBe(
      '[REDACTED_DATA_URI]'
    );
    expect(redactDataUris('data:image/png;base64,AAAA\n\nBBBB')).toBe(
      '[REDACTED_DATA_URI]\n\nBBBB'
    );
    expect(redactDataUris('data:image/png;base64,AAAA== after')).toBe(
      '[REDACTED_DATA_URI] after'
    );
    expect(redactDataUris('data:image/png;base64,AAAA key=val')).toBe(
      '[REDACTED_DATA_URI] key=val'
    );

    // Quoted / url(...) context
    expect(
      redactDataUris('url("data:image/png;base64,AAAA BBBB") trailing')
    ).toBe('url("[REDACTED_DATA_URI]") trailing');
    expect(
      redactDataUris('url(data:image/png;base64,AAAA BBBB) trailing')
    ).toBe('url([REDACTED_DATA_URI]) trailing');
    expect(
      redactDataUris('msg="data:image/png;base64,AAAA\nnext diagnostic line')
    ).toBe('msg="[REDACTED_DATA_URI]\nnext diagnostic line');

    // Unclosed SVG MUST NOT erase subsequent diagnostic/stack lines
    expect(
      redactDataUris(
        'err=data:image/svg+xml;utf8,<svg width="100">unclosed\n    at render (app.ts:42:1)'
      )
    ).toBe('err=[REDACTED_DATA_URI]\n    at render (app.ts:42:1)');
    expect(
      redactDataUris(
        'err=data:image/svg+xml;utf8,<svg>unclosed\n\ndiagnostic kept'
      )
    ).toBe('err=[REDACTED_DATA_URI]\n\ndiagnostic kept');
  });

  it('handles JSON escaped quotes, leading newlines, multiline quoted URIs, and preserves plain English words after base64', () => {
    // 1. Escaped quotes inside JSON strings must NOT terminate data URI early
    const jsonEscaped =
      '{"src":"data:image/svg+xml;utf8,<svg width=\\"100\\"><text>SECRET</text></svg>"}';
    expect(redactDataUris(jsonEscaped)).toBe('{"src":"[REDACTED_DATA_URI]"}');
    expect(redactDataUris(jsonEscaped)).not.toContain('SECRET');

    // Double backslash before closing quote DOES terminate (no runaway consumption)
    const doubleBackslashEnd =
      '{"src":"data:image/svg+xml;utf8,<svg>a\\\\"} next=kept';
    expect(redactDataUris(doubleBackslashEnd)).toBe(
      '{"src":"[REDACTED_DATA_URI]"} next=kept'
    );

    // Doubly-JSON-stringified escaped outer quotes
    const doubleStringified =
      '{\\"src\\":\\"data:image/svg+xml;utf8,<svg width=\\\\\\"100\\\\\\"><text>SECRET2</text></svg>\\"} after';
    const outDouble = redactDataUris(doubleStringified);
    expect(outDouble).not.toContain('SECRET2');
    expect(outDouble).toContain('after');

    // 2. Leading newline after comma and multiline quoted URIs
    expect(
      redactDataUris('data:image/png;base64,\niVBORw0KGgoAAAANSUhEUgAA')
    ).toBe('[REDACTED_DATA_URI]');
    expect(redactDataUris('data:image/svg+xml;utf8,\n<svg>SECRET_TOKEN')).toBe(
      '[REDACTED_DATA_URI]'
    );
    expect(redactDataUris('msg="data:image/png;base64,AAAA\nBBBB"')).toBe(
      'msg="[REDACTED_DATA_URI]"'
    );
    expect(
      redactDataUris('msg="data:image/png;base64,AAAA\n\nunrelated log line')
    ).toBe('msg="[REDACTED_DATA_URI]\n\nunrelated log line');
    expect(
      redactDataUris(
        'msg="data:image/png;base64,AAAA\n\nunrelated "quoted" word'
      )
    ).toBe('msg="[REDACTED_DATA_URI]\n\nunrelated "quoted" word');

    // 3. Plain English diagnostic words after unquoted base64 are NOT swallowed
    expect(
      redactDataUris('img=data:image/png;base64,iVBORw0KGgo Failed to decode')
    ).toBe('img=[REDACTED_DATA_URI] Failed to decode');
    expect(
      redactDataUris(
        'img=data:image/png;base64,iVBORw0KGgo\nSomething went wrong'
      )
    ).toBe('img=[REDACTED_DATA_URI]\nSomething went wrong');
    expect(
      redactDataUris('img=data:image/png;base64,iVBORw0KGgo ERROR invalid')
    ).toBe('img=[REDACTED_DATA_URI] ERROR invalid');
    // Real spaced/wrapped base64 still fully redacted
    expect(
      redactDataUris('data:image/png;base64,iVBORw0KGgo AAAANSUhEUgAA')
    ).toBe('[REDACTED_DATA_URI]');
    expect(
      redactDataUris('data:image/png;base64,iVBORw0KGgo\nAAAANSUhEUgAA')
    ).toBe('[REDACTED_DATA_URI]');
  });

  it('redacts 50 KiB base64 data URI before head+tail slicing and preserves tail stack frames with truncation marker', () => {
    const hugeBase64 = `prefix data:image/png;base64,${'A'.repeat(50_000)} tail=keep`;
    const outB64 = redactSecretString(hugeBase64, { maxLen: 200 });
    expect(outB64).toBe('prefix [REDACTED_DATA_URI] tail=keep');
    expect(outB64).not.toContain('AAAAAAAAAA');

    const head = 'HEAD_CONTEXT '.repeat(30);
    const tail = '\n    at criticalCrashFrame (editor.ts:99:7)';
    const longErr = `${head}${'m'.repeat(1000)}${tail}`;
    const outTrunc = redactSecretString(longErr, {
      maxLen: 300,
      preserveNewlines: true,
    });
    expect(outTrunc.length).toBeLessThanOrEqual(300);
    expect(outTrunc).toMatch(/\.\.\.\[TRUNCATED \d+ chars\]\.\.\./);
    expect(outTrunc).toContain('HEAD_CONTEXT');
    expect(outTrunc).toContain('criticalCrashFrame (editor.ts:99:7)');
  });

  it('fast-path handles short strings while still redacting short emails/kv secrets', () => {
    expect(redactSecretString('ok')).toBe('ok');
    expect(redactSecretString('404')).toBe('404');
    expect(redactSecretString('a@b.co', { redactEmails: true })).toBe(
      '[REDACTED_EMAIL]'
    );
    expect(redactSecretString('pwd=x')).toBe('pwd=[REDACTED]');
  });

  it('scopes query-only params to ? and & so prose like code=INVALID_TIER is preserved', () => {
    const input =
      'Error code=INVALID_TIER state=loading key=Enter on https://app.thumpiks.com/cb?code=oauth-secret&state=csrf-token&sig=hmac-sig&key=api-secret-query';
    const out = redactSecretString(input);

    expect(out).toContain('code=INVALID_TIER');
    expect(out).toContain('state=loading');
    expect(out).toContain('key=Enter');
    expect(out).not.toContain('oauth-secret');
    expect(out).not.toContain('csrf-token');
    expect(out).not.toContain('hmac-sig');
    expect(out).not.toContain('api-secret-query');
    expect(out).toContain('?code=[REDACTED]');
    expect(out).toContain('&state=[REDACTED]');
    expect(out).toContain('&sig=[REDACTED]');
    expect(out).toContain('&key=[REDACTED]');
  });

  it('toggles email redaction via redactEmails option and handles quoted/escaped JSON secrets and headers', () => {
    const sample =
      'user=alice@example.com {"cookie":"sid=SECRET_C"} {\\"token\\":\\"SECRET_T\\"} {\'password\':\'SECRET_P\'} authorization: "Bearer SECRET_HDR" missing Bearer token';

    const withEmails = redactSecretString(sample, { redactEmails: true });
    expect(withEmails).toContain('[REDACTED_EMAIL]');
    expect(withEmails).not.toContain('alice@example.com');
    expect(withEmails).not.toContain('SECRET_C');
    expect(withEmails).not.toContain('SECRET_T');
    expect(withEmails).not.toContain('SECRET_P');
    expect(withEmails).not.toContain('SECRET_HDR');
    expect(withEmails).toContain('missing Bearer token');

    const withoutEmails = redactSecretString(sample, { redactEmails: false });
    expect(withoutEmails).toContain('alice@example.com');
    expect(withoutEmails).not.toContain('SECRET_C');
    expect(withoutEmails).not.toContain('SECRET_T');
    expect(withoutEmails).not.toContain('SECRET_P');
    expect(withoutEmails).not.toContain('SECRET_HDR');
  });

  it('strips ASCII control chars optionally preserving normalized newlines', () => {
    expect(stripControlChars('a\x00b\r\nc\td\x7f', false)).toBe('ab c d');
    expect(stripControlChars('a\x00b\r\nc\td\x7f', true)).toBe('ab\nc d');
  });

  it('truncates BEFORE running regexes and finishes 100 KB adversarial inputs in < 50ms', () => {
    const inputs = [
      `Bearer ${'a'.repeat(100_000)}`,
      `${'a.b.'.repeat(25_000)}@`,
      `data:image/svg+xml;utf8,<svg>${'x'.repeat(100_000)}`,
      `{"token":"${'z'.repeat(100_000)}`,
    ];

    for (const adversarial of inputs) {
      const start = performance.now();
      const out = redactSecretString(adversarial, {
        maxLen: 2000,
        stripControl: true,
        redactEmails: true,
      });
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(50);
      expect(out.length).toBeLessThanOrEqual(2000);
    }
  });

  it('redactSecretsInValue recursively redacts objects and arrays safely with circular references', () => {
    const circular: Record<string, unknown> = {
      msg: 'Bearer tpk_live_12345678',
      nested: [{ url: 'https://u:p@example.com', email: 'bob@example.com' }],
      date: new Date('2026-01-01T00:00:00.000Z'),
      count: 42,
      ok: true,
    };
    circular.self = circular;

    const redacted = redactSecretsInValue(circular, {
      redactEmails: true,
    }) as Record<string, unknown>;
    expect(redacted.msg).toContain('[REDACTED_API_KEY]');
    expect(redacted.msg).not.toContain('tpk_live_12345678');
    expect(redacted.self).toBe('[Circular]');
    expect(redacted.count).toBe(42);
    expect(redacted.ok).toBe(true);
    const nested = redacted.nested as Array<Record<string, unknown>>;
    expect(nested[0]?.url).toBe('https://[REDACTED]@example.com');
    expect(nested[0]?.email).toBe('[REDACTED_EMAIL]');
  });
});
