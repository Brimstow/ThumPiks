/**
 * PR #29 — Staging Smoke Canary Tests (Red Phase)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  runCanary,
  renderMarkdownSummary,
} from '../staging-smoke-canary.mjs';

const VALID_NETLIFY_CSP = [
  "default-src 'self'",
  "script-src 'self' 'nonce-abc123' https://js.stripe.com",
  "style-src 'self' 'nonce-abc123'",
  "img-src 'self' data: https: blob:",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

function makeResponse({ status = 200, headers = {}, body = {} } = {}) {
  const hdrs = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: name => hdrs.get(name.toLowerCase()) ?? null,
    },
    json: async () => body,
    text: async () =>
      typeof body === 'string' ? body : JSON.stringify(body),
  };
}

const VALID_API_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'content-security-policy': "default-src 'none';frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
};

function makeHealthyFetch({
  apiOverrides = {},
  webOverrides = {},
  healthBody = {
    status: 'OK',
    buildSha: 'abcdef123456',
    services: { database: 'healthy' },
    cache: { enabled: true, redisStatus: 'ready' },
  },
  apiHealthHeaders = {},
  webHeaders = {},
  templatesStatus = 200,
  authGateStatus = 401,
  corsOriginHeader = null,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const u = String(url);

    if (u.endsWith('/health')) {
      return (
        apiOverrides.health?.(u, opts) ??
        makeResponse({
          status: 200,
          headers: {
            ...VALID_API_HEADERS,
            ...apiHealthHeaders,
          },
          body: healthBody,
        })
      );
    }

    if (u.includes('/api/templates')) {
      const hdrs = {};
      if (corsOriginHeader !== null) {
        hdrs['access-control-allow-origin'] = corsOriginHeader;
      }
      return makeResponse({
        status: templatesStatus,
        headers: hdrs,
        body: [],
      });
    }

    if (u.includes('/api/auth/logout')) {
      return makeResponse({ status: 200, body: { ok: true } });
    }

    if (u.includes('/api/thumbnails/share/')) {
      return makeResponse({ status: 404, body: { error: 'Not found' } });
    }

    if (
      u.includes('/api/thumbnails') ||
      u.includes('/api/subscription/demo-complete') ||
      u.includes('/api/admin/reviews') ||
      u.includes('/api/performance/metrics') ||
      u.includes('/api/video/info') ||
      u.includes('/api/account/api-keys')
    ) {
      return makeResponse({
        status: authGateStatus,
        body: { error: 'Unauthorized' },
      });
    }

    // Netlify web root / SPA routes
    return (
      webOverrides.root?.(u, opts) ??
      makeResponse({
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'strict-transport-security': 'max-age=31536000; includeSubDomains',
          'content-security-policy': VALID_NETLIFY_CSP,
          ...webHeaders,
        },
        body: '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
      })
    );
  };

  return { fetchImpl, calls };
}

function makeClock() {
  let now = 1_000_000;
  return {
    nowImpl: () => now,
    sleepImpl: async ms => {
      now += ms;
    },
  };
}

describe('runCanary', () => {
  const baseOpts = {
    apiUrl: 'https://api-staging.example.com',
    webUrl: 'https://web-staging.example.com',
    settleTimeoutMs: 5_000,
    settleIntervalMs: 1_000,
    retryDelayMs: 10,
  };

  it('passes full happy path with matching gated SHA', async () => {
    const { fetchImpl, calls } = makeHealthyFetch();
    const clock = makeClock();

    const report = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef1234567890fedcba',
      canaryToken: 'probe-secret',
      fetchImpl,
      ...clock,
    });

    assert.equal(report.ok, true);
    assert.equal(report.shaVerification, 'matched');
    assert.deepEqual(report.failedChecks, []);
    assert.ok(report.checks.length > 0);
    assert.equal(typeof report.durationMs, 'number');

    const healthCall = calls.find(c => c.url.endsWith('/health'));
    assert.ok(healthCall);
    assert.equal(
      healthCall.opts?.headers?.['X-Canary-Token'] ??
        healthCall.opts?.headers?.['x-canary-token'],
      'probe-secret'
    );
  });

  it('polls until buildSha matches expectedSha.slice(0, 12)', async () => {
    let attempts = 0;
    const { fetchImpl } = makeHealthyFetch({
      apiOverrides: {
        health: () => {
          attempts += 1;
          return makeResponse({
            status: 200,
            headers: VALID_API_HEADERS,
            body: {
              status: 'OK',
              buildSha: attempts < 3 ? '000000000000' : 'abcdef123456',
              services: { database: 'healthy' },
              cache: { enabled: true, redisStatus: 'ready' },
            },
          });
        },
      },
    });
    const clock = makeClock();

    const report = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef123456999999',
      canaryToken: 'probe-secret',
      fetchImpl,
      ...clock,
    });

    assert.equal(report.ok, true);
    assert.equal(report.shaVerification, 'matched');
    assert.ok(attempts >= 3);
  });

  it('times out with sha_match failure when replica stays stale', async () => {
    const { fetchImpl } = makeHealthyFetch({
      healthBody: {
        status: 'OK',
        buildSha: 'stale0000000',
        services: { database: 'healthy' },
        cache: { enabled: true, redisStatus: 'ready' },
      },
    });
    const clock = makeClock();

    const report = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef123456999999',
      canaryToken: 'probe-secret',
      fetchImpl,
      ...clock,
    });

    assert.equal(report.ok, false);
    assert.equal(report.shaVerification, 'mismatch_timeout');
    assert.ok(report.failedChecks.some(c => c.name === 'sha_match'));
  });

  it('fails closed when expectedSha is set without canaryToken unless allowMissingToken is true', async () => {
    const { fetchImpl } = makeHealthyFetch({
      healthBody: {
        status: 'OK',
        services: { database: 'healthy' },
        cache: { enabled: true, redisStatus: 'ready' },
      },
    });

    const strictReport = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef123456999999',
      canaryToken: '',
      fetchImpl,
      ...makeClock(),
    });
    assert.equal(strictReport.ok, false);
    assert.equal(strictReport.shaVerification, 'missing_token');
    assert.ok(strictReport.failedChecks.some(c => c.name === 'sha_match'));

    const relaxedReport = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef123456999999',
      canaryToken: '',
      allowMissingToken: true,
      fetchImpl,
      ...makeClock(),
    });
    assert.equal(relaxedReport.ok, true);
    assert.equal(relaxedReport.shaVerification, 'skipped_no_token');
  });

  it('fails api_health when services.database or cache contract fields are missing', async () => {
    for (const incomplete of [
      { status: 'OK' },
      { status: 'OK', services: {}, cache: { enabled: true, redisStatus: 'ready' } },
      { status: 'OK', services: { database: 'healthy' }, cache: { enabled: true } },
      { status: 'OK', services: { database: 'healthy' } },
    ]) {
      const { fetchImpl } = makeHealthyFetch({ healthBody: incomplete });
      const report = await runCanary({ ...baseOpts, fetchImpl, ...makeClock() });
      assert.equal(report.ok, false, `Expected failure for ${JSON.stringify(incomplete)}`);
      assert.ok(report.failedChecks.some(c => c.name === 'api_health'));
    }
  });

  it('fails loudly on security regressions (HSTS, X-Powered-By, nosniff, CSP, auth-gate, CORS)', async () => {
    const cases = [
      ['weak HSTS', { apiHealthHeaders: { 'strict-transport-security': 'max-age=60' } }],
      ['exposed X-Powered-By', { apiHealthHeaders: { 'x-powered-by': 'Express' } }],
      ['missing nosniff', { apiHealthHeaders: { 'x-content-type-options': '' } }],
      ['missing x-frame-options', { apiHealthHeaders: { 'x-frame-options': '' } }],
      ['missing api frame-ancestors none', { apiHealthHeaders: { 'content-security-policy': "default-src 'none'" } }],
      ['missing referrer-policy', { apiHealthHeaders: { 'referrer-policy': '' } }],
      [
        'permissive script-src https:',
        {
          webHeaders: {
            'content-security-policy': VALID_NETLIFY_CSP.replace(
              "script-src 'self' 'nonce-abc123' https://js.stripe.com",
              "script-src 'self' https:"
            ),
          },
        },
      ],
      [
        'missing media-src',
        {
          webHeaders: {
            'content-security-policy': VALID_NETLIFY_CSP.replace(
              "media-src 'self' data: blob:; ",
              ''
            ),
          },
        },
      ],
      [
        'missing frame-ancestors none',
        {
          webHeaders: {
            'content-security-policy': VALID_NETLIFY_CSP.replace(
              "frame-ancestors 'none'",
              "frame-ancestors *"
            ),
          },
        },
      ],
      [
        'missing object-src none',
        {
          webHeaders: {
            'content-security-policy': VALID_NETLIFY_CSP.replace(
              "object-src 'none'; ",
              ''
            ),
          },
        },
      ],
      ['auth-gate returns 200', { authGateStatus: 200 }],
      ['CORS echoes evil origin', { corsOriginHeader: 'https://evil.example' }],
      ['CORS wildcard *', { corsOriginHeader: '*' }],
    ];

    for (const [label, override] of cases) {
      const { fetchImpl } = makeHealthyFetch(override);
      const clock = makeClock();
      const report = await runCanary({ ...baseOpts, fetchImpl, ...clock });
      assert.equal(report.ok, false, `Expected failure for: ${label}`);
      assert.ok(
        report.failedChecks.length >= 1,
        `Expected failedChecks entry for: ${label}`
      );
    }
  });

  it('retries once on transient failure and fails after 2 consecutive failures', async () => {
    let healthCount = 0;
    const transient = makeHealthyFetch({
      apiOverrides: {
        health: () => {
          healthCount += 1;
          if (healthCount === 1) {
            return makeResponse({ status: 503, body: { status: 'down' } });
          }
          return makeResponse({
            status: 200,
            headers: VALID_API_HEADERS,
            body: {
              status: 'OK',
              services: { database: 'healthy' },
              cache: { enabled: true, redisStatus: 'ready' },
            },
          });
        },
      },
    });
    const transientReport = await runCanary({
      ...baseOpts,
      fetchImpl: transient.fetchImpl,
      ...makeClock(),
    });
    assert.equal(transientReport.ok, true);
    assert.ok(healthCount >= 2);

    const alwaysFail = makeHealthyFetch({
      apiOverrides: {
        health: () => makeResponse({ status: 503, body: { status: 'down' } }),
      },
    });
    const failReport = await runCanary({
      ...baseOpts,
      fetchImpl: alwaysFail.fetchImpl,
      ...makeClock(),
    });
    assert.equal(failReport.ok, false);
  });

  it('classifies and redacts network/timeout errors safely', async () => {
    const fetchImpl = async () => {
      throw new TypeError('fetch failed Bearer secret_leak_123', {
        cause: { code: 'ECONNREFUSED' },
      });
    };

    const report = await runCanary({
      ...baseOpts,
      fetchImpl,
      ...makeClock(),
    });

    assert.equal(report.ok, false);
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('secret_leak_123'), false);
    assert.match(serialized, /ECONNREFUSED/i);
  });

  it('forceFailure appends synthetic force_failure_probe without breaking real probes', async () => {
    const { fetchImpl } = makeHealthyFetch();
    const report = await runCanary({
      ...baseOpts,
      forceFailure: true,
      fetchImpl,
      ...makeClock(),
    });

    assert.equal(report.ok, false);
    assert.deepEqual(
      report.failedChecks.map(c => c.name),
      ['force_failure_probe']
    );
  });

  it('accepts cache disabled (redisStatus: null), transient settle drop, and 0ms CLI flags, and requires explicit flag for demo-complete 404', async () => {
    const { parseArgs } = await import('../staging-smoke-canary.mjs');
    const parsed = parseArgs(['--retry-delay-ms', '0', '--settle-interval-ms', '0', '--expect-demo-unmounted']);
    assert.equal(parsed.retryDelayMs, 0);
    assert.equal(parsed.settleIntervalMs, 0);
    assert.equal(parsed.expectDemoUnmounted, true);

    let healthAttempt = 0;
    const { fetchImpl } = makeHealthyFetch({
      apiOverrides: {
        health: () => {
          healthAttempt += 1;
          if (healthAttempt <= 2) {
            throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
          }
          return makeResponse({
            status: 200,
            headers: VALID_API_HEADERS,
            body: {
              status: 'OK',
              buildSha: 'abcdef123456',
              services: { database: 'healthy' },
              cache: { enabled: false, backend: 'disabled', status: 'disabled', redisStatus: null },
            },
          });
        },
      },
    });

    const wrappedFetch = async (url, opts) => {
      if (String(url).includes('/api/subscription/demo-complete')) {
        return makeResponse({ status: 404, body: { error: 'Not found' } });
      }
      return fetchImpl(url, opts);
    };

    const strictDemoReport = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef1234567890',
      canaryToken: 'probe-secret',
      fetchImpl: wrappedFetch,
      ...makeClock(),
    });
    assert.equal(strictDemoReport.ok, false);
    assert.ok(strictDemoReport.failedChecks.some(c => c.name === 'api_auth_gate_demo_complete'));

    healthAttempt = 0;
    const report = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef1234567890',
      canaryToken: 'probe-secret',
      expectDemoUnmounted: true,
      fetchImpl: wrappedFetch,
      ...makeClock(),
    });
    assert.equal(report.ok, true);
    assert.equal(report.shaVerification, 'matched');
    assert.ok(healthAttempt >= 3);
  });

  it('sets redirect: manual on every fetch call and fails on 302 redirect without following', async () => {
    const { fetchImpl, calls } = makeHealthyFetch({
      apiOverrides: {
        health: () =>
          makeResponse({
            status: 302,
            headers: {
              ...VALID_API_HEADERS,
              location: 'https://attacker.example/steal',
            },
            body: '',
          }),
      },
    });

    const report = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef1234567890',
      canaryToken: 'super-secret-canary',
      fetchImpl,
      ...makeClock(),
    });

    assert.equal(report.ok, false);
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.equal(c.opts?.redirect, 'manual', `Expected redirect: manual for ${c.url}`);
      assert.equal(c.url.includes('attacker.example'), false);
    }
  });

  it('replaces untrusted /health strings with invalid_value and enforces maxDurationMs budget', async () => {
    const { fetchImpl } = makeHealthyFetch({
      healthBody: {
        status: '[phish](https://evil.test) @everyone <!-- hack -->',
        buildSha: '![x](https://evil.test)',
        services: { database: '<script>alert(1)</script>' },
        cache: { enabled: true, redisStatus: '&#64;admin' },
      },
    });

    const markupReport = await runCanary({
      ...baseOpts,
      expectedSha: 'abcdef1234567890',
      canaryToken: 'probe-secret',
      fetchImpl,
      ...makeClock(),
    });
    assert.equal(markupReport.ok, false);
    const serialized = JSON.stringify(markupReport);
    assert.equal(serialized.includes('evil.test'), false);
    assert.equal(serialized.includes('<script>'), false);
    assert.equal(serialized.includes('@everyone'), false);
    assert.equal(serialized.includes('&#64;admin'), false);
    assert.ok(serialized.includes('invalid_value'));

    const budgetFetch = makeHealthyFetch().fetchImpl;
    let tick = 1_000_000;
    const budgetReport = await runCanary({
      ...baseOpts,
      maxDurationMs: 500,
      fetchImpl: async (url, opts) => {
        tick += 600;
        return budgetFetch(url, opts);
      },
      nowImpl: () => tick,
      sleepImpl: async ms => {
        tick += ms;
      },
    });
    assert.equal(budgetReport.ok, false);
    assert.ok(budgetReport.failedChecks.some(c => c.name === 'canary_budget_exceeded'));
  });

  it('renderMarkdownSummary outputs status, check table, and redacted errors', () => {
    const md = renderMarkdownSummary({
      ok: false,
      shaVerification: 'mismatch_timeout',
      durationMs: 1500,
      checks: [
        { name: 'api_health', ok: true, status: 200 },
        {
          name: 'sha_match',
          ok: false,
          status: 200,
          error: 'Bearer leaked_token_xyz',
        },
      ],
      failedChecks: [
        {
          name: 'sha_match',
          ok: false,
          status: 200,
          error: 'Bearer leaked_token_xyz',
        },
      ],
    });

    assert.equal(typeof md, 'string');
    assert.ok(md.includes('|'));
    assert.ok(md.includes('api_health'));
    assert.ok(md.includes('sha_match'));
    assert.equal(md.includes('leaked_token_xyz'), false);
  });

  it('ignores ambient process.env.EXPECTED_SHA and requires explicit --expected-sha flag', async () => {
    const { parseArgs } = await import('../staging-smoke-canary.mjs');
    const prev = process.env.EXPECTED_SHA;
    process.env.EXPECTED_SHA = 'deadbeef1234567890';
    try {
      assert.equal(parseArgs([]).expectedSha, '');
      assert.equal(parseArgs(['--expected-sha', 'abc123456789']).expectedSha, 'abc123456789');
    } finally {
      if (prev === undefined) {
        delete process.env.EXPECTED_SHA;
      } else {
        process.env.EXPECTED_SHA = prev;
      }
    }
  });

  it('workflow isolates secrets under staging-canary with deployment: false and uses RESOLVED_SHA', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workflowPath = path.resolve(
      import.meta.dirname,
      '../../.github/workflows/staging-smoke-canary.yml'
    );
    const yaml = await fs.readFile(workflowPath, 'utf8');
    assert.match(yaml, /environment:\s*\r?\n\s+name:\s*staging-canary\s*\r?\n\s+deployment:\s*false/);
    assert.ok(yaml.includes('RESOLVED_SHA:'), 'Expected RESOLVED_SHA env var in workflow');
    assert.equal(/\bEXPECTED_SHA\s*:/.test(yaml), false, 'Workflow must not set ambient EXPECTED_SHA');
  });
});
