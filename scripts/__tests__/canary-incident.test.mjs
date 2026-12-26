/**
 * PR #29 — Canary Incident Reconciler & Redaction Tests (Red Phase)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactTelemetryText,
  computeFailureSignature,
  formatDurationMs,
  reconcileCanaryIncident,
} from '../lib/canary-incident.mjs';

function makeOctokit(existingIssues = []) {
  const calls = {
    createLabel: [],
    listForRepo: [],
    create: [],
    update: [],
    createComment: [],
  };

  const octokit = {
    rest: {
      issues: {
        createLabel: async args => {
          calls.createLabel.push(args);
          return { data: args };
        },
        listForRepo: async args => {
          calls.listForRepo.push(args);
          return { data: existingIssues };
        },
        create: async args => {
          calls.create.push(args);
          return { data: { number: 101, ...args } };
        },
        update: async args => {
          calls.update.push(args);
          return { data: { number: args.issue_number, ...args } };
        },
        createComment: async args => {
          calls.createComment.push(args);
          return { data: { id: calls.createComment.length, ...args } };
        },
      },
    },
  };

  return { octokit, calls };
}

function makeFailingReport(failedChecks, extraSecret = '') {
  return {
    ok: false,
    shaVerification: 'matched',
    durationMs: 1200,
    checks: failedChecks.map(c => ({ ok: false, ...c })),
    failedChecks,
    ...(extraSecret ? { rawBody: extraSecret, rawHeaders: extraSecret } : {}),
  };
}

describe('redactTelemetryText', () => {
  it('strips Bearer tokens, JWTs, auth/cookie headers, URL creds, API keys, emails, and truncates', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456';
    const raw = [
      'Authorization: Bearer super_secret_bearer_token',
      `token=${jwt}`,
      'Cookie: session=abc123; refresh=xyz789',
      'Set-Cookie: token=secret_cookie; HttpOnly',
      'https://alice:hunter2@api.example.com/path',
      'keys sk_live_1234567890abcdef sk-proj1234567890abcd ghp_1234567890abcdef1234 re_1234567890abcdef',
      'X-Canary-Token: canary_secret_999',
      'X-Api-Key: api_secret_888',
      'X-Proxy-Secret: proxy_secret_777',
      'github_pat_1234567890abcdef',
      'polar_oat_1234567890abcdef',
      'contact admin@thumpiks.com for help',
    ].join(' | ');

    const redacted = redactTelemetryText(raw, 400);
    assert.ok(redacted.length <= 400, `Expected <= 400 chars, got ${redacted.length}`);
    for (const leak of [
      'super_secret_bearer_token',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'abc123',
      'secret_cookie',
      'alice:hunter2',
      'sk_live_1234567890abcdef',
      'sk-proj1234567890abcd',
      'ghp_1234567890abcdef1234',
      're_1234567890abcdef',
      'canary_secret_999',
      'api_secret_888',
      'proxy_secret_777',
      'github_pat_1234567890abcdef',
      'polar_oat_1234567890abcdef',
      'admin@thumpiks.com',
    ]) {
      assert.equal(redacted.includes(leak), false, `Secret leaked: ${leak}`);
    }
  });
});

describe('computeFailureSignature', () => {
  it('is deterministic regardless of check ordering and changes with name/status', () => {
    const a = computeFailureSignature([
      { name: 'api_health', status: 503 },
      { name: 'csp_check', status: 200 },
    ]);
    const b = computeFailureSignature([
      { name: 'csp_check', status: 200 },
      { name: 'api_health', status: 503 },
    ]);
    const c = computeFailureSignature([
      { name: 'api_health', status: 500 },
      { name: 'csp_check', status: 200 },
    ]);
    const d = computeFailureSignature([
      { name: 'other_check', status: 503 },
      { name: 'csp_check', status: 200 },
    ]);

    assert.equal(typeof a, 'string');
    assert.ok(a.length > 0);
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.notEqual(a, d);
  });
});

describe('formatDurationMs', () => {
  it('formats seconds, minutes+seconds, and hours+minutes', () => {
    assert.equal(formatDurationMs(45_000), '45s');
    assert.equal(formatDurationMs(135_000), '2m 15s');
    assert.equal(formatDurationMs((60 + 5) * 60_000), '1h 5m');
  });
});

describe('reconcileCanaryIncident', () => {
  const baseArgs = {
    owner: 'thumpiks',
    repo: 'app',
    runUrl: 'https://github.com/thumpiks/app/actions/runs/42',
    targetEnv: 'staging',
    nowIso: '2026-12-26T08:10:00.000Z',
  };

  it('opens a new incident issue with markers/metadata and never leaks raw secret fields', async () => {
    const { octokit, calls } = makeOctokit([]);
    const secret = 'Bearer top_secret_value_should_never_appear';
    const report = makeFailingReport(
      [{ name: 'api_health', status: 503, error: `Upstream failed: ${secret}` }],
      secret
    );

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report,
    });

    assert.equal(result.action, 'opened');
    assert.equal(result.issueNumber, 101);
    assert.equal(result.marker, '<!-- aiops-canary:staging -->');
    assert.equal(result.commentsPosted, 0);
    assert.equal(calls.create.length, 1);
    assert.ok(calls.createLabel.length >= 1);

    const body = calls.create[0].body;
    assert.ok(body.includes('<!-- aiops-canary:staging -->'));
    assert.ok(body.includes('<!-- aiops-meta:'));
    assert.equal(body.includes('top_secret_value_should_never_appear'), false);

    const metaMatch = body.match(/<!-- aiops-meta:(\{.*?\}) -->/s);
    assert.ok(metaMatch, 'Expected aiops-meta JSON comment');
    const meta = JSON.parse(metaMatch[1]);
    assert.equal(meta.consecutiveFailures, 1);
    assert.equal(meta.firstSeenAt, baseArgs.nowIso);
    assert.equal(meta.lastSeenAt, baseArgs.nowIso);
    assert.equal(
      meta.signature,
      computeFailureSignature(report.failedChecks)
    );
  });

  it('updates in place without posting a comment when failureSignature matches', async () => {
    const failedChecks = [{ name: 'api_health', status: 503, error: 'down' }];
    const sig = computeFailureSignature(failedChecks);
    const existing = [
      {
        number: 77,
        body:
          '<!-- aiops-canary:staging -->\n' +
          `<!-- aiops-meta:${JSON.stringify({
            signature: sig,
            firstSeenAt: '2026-12-26T08:00:00.000Z',
            lastSeenAt: '2026-12-26T08:05:00.000Z',
            consecutiveFailures: 1,
          })} -->`,
      },
    ];
    const { octokit, calls } = makeOctokit(existing);

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: makeFailingReport(failedChecks),
    });

    assert.equal(result.action, 'updated');
    assert.equal(result.issueNumber, 77);
    assert.equal(result.commentsPosted, 0);
    assert.equal(calls.create.length, 0);
    assert.equal(calls.createComment.length, 0);
    assert.equal(calls.update.length, 1);

    const metaMatch = calls.update[0].body.match(/<!-- aiops-meta:(\{.*?\}) -->/s);
    assert.ok(metaMatch);
    assert.equal(JSON.parse(metaMatch[1]).consecutiveFailures, 2);
  });

  it('updates in place and posts 1 comment when failureSignature changes', async () => {
    const existing = [
      {
        number: 78,
        body:
          '<!-- aiops-canary:staging -->\n' +
          `<!-- aiops-meta:${JSON.stringify({
            signature: 'old-sig',
            firstSeenAt: '2026-12-26T08:00:00.000Z',
            lastSeenAt: '2026-12-26T08:05:00.000Z',
            consecutiveFailures: 1,
          })} -->`,
      },
    ];
    const { octokit, calls } = makeOctokit(existing);
    const failedChecks = [{ name: 'csp_check', status: 200, error: 'bad csp' }];
    const newSig = computeFailureSignature(failedChecks);

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: makeFailingReport(failedChecks),
    });

    assert.equal(result.issueNumber, 78);
    assert.equal(result.commentsPosted, 1);
    assert.equal(calls.update.length, 1);
    assert.equal(calls.createComment.length, 1);
    assert.ok(calls.createComment[0].body.includes(newSig));
  });

  it('closes open incident with recovery comment and MTTR when canary passes', async () => {
    const existing = [
      {
        number: 79,
        body:
          '<!-- aiops-canary:staging -->\n' +
          `<!-- aiops-meta:${JSON.stringify({
            signature: 'old-sig',
            firstSeenAt: '2026-12-26T08:07:45.000Z',
            lastSeenAt: '2026-12-26T08:09:00.000Z',
            consecutiveFailures: 2,
          })} -->`,
      },
    ];
    const { octokit, calls } = makeOctokit(existing);

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: {
        ok: true,
        shaVerification: 'matched',
        durationMs: 900,
        checks: [{ name: 'api_health', ok: true, status: 200 }],
        failedChecks: [],
      },
    });

    assert.equal(result.action, 'resolved');
    assert.equal(result.issueNumber, 79);
    assert.equal(result.commentsPosted, 1);
    assert.equal(calls.createComment.length, 1);
    assert.ok(calls.createComment[0].body.includes('2m 15s'));
    assert.equal(calls.update.length, 1);
    assert.equal(calls.update[0].state, 'closed');
    assert.equal(calls.update[0].state_reason, 'completed');
  });

  it('is a noop when canary passes and no open incident exists', async () => {
    const { octokit, calls } = makeOctokit([]);
    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: { ok: true, checks: [], failedChecks: [], durationMs: 100 },
    });

    assert.equal(result.action, 'noop');
    assert.equal(calls.create.length, 0);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.createComment.length, 0);
  });

  it('ignores Pull Requests returned by listForRepo', async () => {
    const existing = [
      {
        number: 55,
        pull_request: { url: 'https://api.github.com/repos/x/y/pulls/55' },
        body: '<!-- aiops-canary:staging -->',
      },
    ];
    const { octokit, calls } = makeOctokit(existing);

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: makeFailingReport([{ name: 'api_health', status: 503 }]),
    });

    assert.equal(result.action, 'opened');
    assert.equal(calls.create.length, 1);
    assert.equal(calls.update.length, 0);
  });

  it('isolates forceFailure under <!-- aiops-canary:test --> and label aiops-test without touching staging issue', async () => {
    const existing = [
      {
        number: 80,
        body:
          '<!-- aiops-canary:staging -->\n' +
          `<!-- aiops-meta:${JSON.stringify({
            signature: 'staging-sig',
            firstSeenAt: '2026-12-26T08:00:00.000Z',
            lastSeenAt: '2026-12-26T08:05:00.000Z',
            consecutiveFailures: 1,
          })} -->`,
      },
    ];
    const { octokit, calls } = makeOctokit(existing);

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      forceFailure: true,
      report: makeFailingReport([{ name: 'force_failure_probe', status: 500 }]),
    });

    assert.equal(result.marker, '<!-- aiops-canary:test -->');
    assert.equal(result.label, 'aiops-test');
    assert.equal(result.action, 'opened');
    assert.equal(calls.update.length, 0);
    assert.equal(calls.create.length, 1);
    assert.ok(calls.create[0].body.includes('<!-- aiops-canary:test -->'));
  });

  it('performs zero write calls when dryRun is true', async () => {
    const { octokit, calls } = makeOctokit([]);
    await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      dryRun: true,
      report: makeFailingReport([{ name: 'api_health', status: 503 }]),
    });

    assert.equal(calls.create.length, 0);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.createComment.length, 0);
    assert.equal(calls.createLabel.length, 0);
  });

  it('paginates listForRepo beyond 100 items to find an older matching incident', async () => {
    const page1 = Array.from({ length: 100 }, (_, idx) => ({
      number: idx + 1,
      body: 'unrelated issue',
    }));
    const page2 = [
      {
        number: 205,
        body:
          '<!-- aiops-canary:staging -->\n' +
          `<!-- aiops-meta:${JSON.stringify({
            signature: 'older-sig',
            firstSeenAt: '2026-12-26T06:00:00.000Z',
            lastSeenAt: '2026-12-26T07:00:00.000Z',
            consecutiveFailures: 2,
          })} -->`,
      },
    ];
    const { octokit, calls } = makeOctokit([]);
    octokit.rest.issues.listForRepo = async args => {
      calls.listForRepo.push(args);
      return { data: args.page === 1 ? page1 : page2 };
    };

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: makeFailingReport([{ name: 'api_health', status: 503 }]),
    });
    assert.equal(calls.listForRepo.length, 2);
    assert.equal(result.action, 'updated');
    assert.equal(result.issueNumber, 205);
    assert.equal(calls.create.length, 0);
  });

  it('closes synthetic aiops-test incident with MTTR when resolveTestIncident is true', async () => {
    const existing = [
      {
        number: 80,
        body: '<!-- aiops-canary:staging -->\n<!-- aiops-meta:{"signature":"s","firstSeenAt":"2026-12-26T08:00:00.000Z","lastSeenAt":"2026-12-26T08:00:00.000Z","consecutiveFailures":1} -->',
      },
      {
        number: 99,
        body: '<!-- aiops-canary:test -->\n<!-- aiops-meta:{"signature":"t","firstSeenAt":"2026-12-26T08:00:00.000Z","lastSeenAt":"2026-12-26T08:00:00.000Z","consecutiveFailures":1} -->',
      },
    ];
    const { octokit, calls } = makeOctokit(existing);

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      targetEnv: 'test',
      resolveTestIncident: true,
      report: { ok: true, shaVerification: 'matched', durationMs: 500, checks: [], failedChecks: [] },
    });
    assert.equal(result.action, 'resolved');
    assert.equal(result.issueNumber, 99);
    assert.equal(calls.update.length, 1);
    assert.equal(calls.update[0].issue_number, 99);
    assert.equal(calls.update[0].state, 'closed');
  });

  it('closes issue BEFORE posting recovery comment, skips comment when locked, and tolerates comment failure', async () => {
    const order = [];
    const existing = [
      {
        number: 111,
        locked: false,
        body: '<!-- aiops-canary:staging -->\n<!-- aiops-meta:{"signature":"s","firstSeenAt":"2026-12-26T08:00:00.000Z","lastSeenAt":"2026-12-26T08:00:00.000Z","consecutiveFailures":1} -->',
      },
      {
        number: 112,
        locked: true,
        body: '<!-- aiops-canary:staging -->\n<!-- aiops-meta:{"signature":"s","firstSeenAt":"2026-12-26T08:00:00.000Z","lastSeenAt":"2026-12-26T08:00:00.000Z","consecutiveFailures":1} -->',
      },
    ];
    const { octokit } = makeOctokit(existing);
    octokit.rest.issues.update = async args => {
      order.push(`close:${args.issue_number}`);
      return { data: args };
    };
    octokit.rest.issues.createComment = async args => {
      order.push(`comment:${args.issue_number}`);
      throw new Error('transient 502 on comment');
    };

    const result = await reconcileCanaryIncident({
      octokit,
      ...baseArgs,
      report: { ok: true, shaVerification: 'matched', durationMs: 500, checks: [], failedChecks: [] },
    });

    assert.equal(result.action, 'resolved');
    assert.equal(result.commentsPosted, 0);
    assert.deepEqual(order, ['close:111', 'comment:111', 'close:112']);
  });

  it('sanitizeMarkdownCell neutralizes links, images, HTML comments/tags, and @mentions (incl. entities)', async () => {
    const { sanitizeMarkdownCell } = await import('../lib/canary-incident.mjs');
    const raw =
      '![beacon](https://evil.test/x) [phish](https://evil.test) <!-- aiops-canary:staging --> <script>x</script> @everyone &#64;admin &#x40;owner &commat;team';
    const safe = sanitizeMarkdownCell(raw, 240);
    assert.equal(safe.includes('<!--'), false);
    assert.equal(safe.includes('<script>'), false);
    assert.equal(safe.includes('![beacon]('), false);
    assert.equal(safe.includes('[phish]('), false);
    assert.equal(safe.includes('@everyone'), false);
    assert.equal(safe.includes('&#64;'), false);
    assert.equal(safe.includes('&#x40;'), false);
    assert.equal(safe.includes('&commat;'), false);
  });
});
