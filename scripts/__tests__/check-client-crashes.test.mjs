import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateClientTelemetrySummary,
  runClientCrashCheck,
} from '../check-client-crashes.mjs';
import {
  INCIDENT_LABEL_CLIENT_CRASH,
  reconcileCanaryIncident,
} from '../lib/canary-incident.mjs';

test('evaluateClientTelemetrySummary enforces deterministic crash and tool thresholds', () => {
  const clean = evaluateClientTelemetrySummary({
    topFingerprints: [
      { fingerprint: 'aaaa1111bbbb2222', kind: 'react_crash', count: 2, affectedSessions: 1, sampleMessage: 'minor' },
      { fingerprint: 'cccc3333dddd4444', kind: 'react_crash', count: 4, affectedSessions: 1, sampleMessage: 'solo below 5' },
    ],
    toolErrorRates: [
      { action: 'remove-background', errorCount: 9, distinctSessions: 4, sampleHttpStatuses: [500] },
    ],
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.failedChecks.length, 0);

  const multiSessionCrash = evaluateClientTelemetrySummary({
    topFingerprints: [
      { fingerprint: 'aaaa1111bbbb2222', kind: 'react_crash', count: 3, affectedSessions: 2, sampleMessage: 'TypeError Bearer secret-tok' },
    ],
    toolErrorRates: [],
  });
  assert.equal(multiSessionCrash.ok, false);
  assert.equal(multiSessionCrash.crashAlerts, 1);
  assert.ok(!multiSessionCrash.failedChecks[0].error.includes('secret-tok'));

  const soloCrashAndTool = evaluateClientTelemetrySummary({
    topFingerprints: [
      { fingerprint: 'eeee5555ffff6666', kind: 'react_crash', count: 5, affectedSessions: 1, sampleMessage: 'loop crash' },
    ],
    toolErrorRates: [
      { action: 'decompose', errorCount: 10, distinctSessions: 3, sampleHttpStatuses: [502, 504] },
    ],
  });
  assert.equal(soloCrashAndTool.ok, false);
  assert.equal(soloCrashAndTool.crashAlerts, 1);
  assert.equal(soloCrashAndTool.toolAlerts, 1);
});

test('runClientCrashCheck uses redirect: manual and rejects 3xx responses', async () => {
  let capturedOpts = null;
  const report = await runClientCrashCheck({
    apiUrl: 'https://staging.example.com',
    probeToken: 'canary-tok',
    fetchImpl: async (_url, opts) => {
      capturedOpts = opts;
      return {
        status: 302,
        ok: false,
      };
    },
  });

  assert.equal(capturedOpts.redirect, 'manual');
  assert.equal(capturedOpts.headers['X-Canary-Token'], 'canary-tok');
  assert.equal(report.ok, false);
  assert.equal(report.failedChecks[0].name, 'telemetry_summary_redirect');
});

test('reconcileCanaryIncident isolates client crash issues under aiops-client-crash label', async () => {
  const issues = [];
  const octokit = {
    rest: {
      issues: {
        listForRepo: async ({ labels }) => ({
          data: issues.filter(i => i.state === 'open' && i.labels.includes(labels)),
        }),
        createLabel: async () => ({}),
        create: async ({ title, body, labels }) => {
          const item = { number: 99, state: 'open', title, body, labels, locked: false };
          issues.push(item);
          return { data: item };
        },
        update: async ({ issue_number, body, state }) => {
          const item = issues.find(i => i.number === issue_number);
          if (body !== undefined) item.body = body;
          if (state !== undefined) item.state = state;
          return { data: item };
        },
        createComment: async () => ({}),
      },
    },
  };

  const failReport = {
    ok: false,
    shaVerification: 'telemetry_window_24h',
    durationMs: 120,
    failedChecks: [{ name: 'react_crash:abcd1234abcd1234', status: '3x/2s', error: 'count=3 sessions=2' }],
  };

  const opened = await reconcileCanaryIncident({
    octokit,
    owner: 'Brimstow',
    repo: 'ThumPiks',
    report: failReport,
    targetEnv: 'staging',
    incidentLabel: INCIDENT_LABEL_CLIENT_CRASH,
    markerKey: 'staging-client-crash',
    titlePrefix: '[Client Crash]',
  });
  assert.equal(opened.action, 'opened');
  assert.equal(opened.label, 'aiops-client-crash');
  assert.ok(issues[0].title.startsWith('[Client Crash]'));

  const resolved = await reconcileCanaryIncident({
    octokit,
    owner: 'Brimstow',
    repo: 'ThumPiks',
    report: { ok: true, shaVerification: 'telemetry_window_24h', durationMs: 80, failedChecks: [] },
    targetEnv: 'staging',
    incidentLabel: INCIDENT_LABEL_CLIENT_CRASH,
    markerKey: 'staging-client-crash',
    titlePrefix: '[Client Crash]',
  });
  assert.equal(resolved.action, 'resolved');
  assert.equal(issues[0].state, 'closed');
});
