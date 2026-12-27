import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateClientTelemetrySummary,
  runClientCrashCheck,
} from '../check-client-crashes.mjs';
import {
  INCIDENT_LABEL_CLIENT_CRASH,
  INCIDENT_LABEL_PROBE_HEALTH,
  reconcileCanaryIncident,
} from '../lib/canary-incident.mjs';

test('evaluateClientTelemetrySummary enforces deterministic crash and tool thresholds', () => {
  const clean = evaluateClientTelemetrySummary({
    totals: { reactCrashes: 2, toolErrors: 9 },
    topFingerprints: [
      { fingerprint: 'aaaa1111bbbb2222', kind: 'react_crash', count: 2, affectedSessions: 1, sampleMessage: 'minor' },
      { fingerprint: 'cccc3333dddd4444', kind: 'react_crash', count: 4, affectedSessions: 1, sampleMessage: 'solo below 5' },
    ],
    toolErrorRates: [
      { action: 'remove-background', errorCount: 9, distinctSessions: 4, sampleHttpStatuses: [500] },
    ],
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.probeFailed, false);
  assert.equal(clean.failedChecks.length, 0);

  // Malformed {} summary must fail with probeFailed: true so open crash issues are NEVER falsely closed
  const malformed = evaluateClientTelemetrySummary({});
  assert.equal(malformed.ok, false);
  assert.equal(malformed.probeFailed, true);
  assert.equal(malformed.failedChecks[0].name, 'telemetry_summary_invalid_schema');

  // Isolated topCrashFingerprints triggers alert even when topFingerprints is full of non-crashes
  const isolatedCrash = evaluateClientTelemetrySummary({
    totals: { reactCrashes: 3, toolErrors: 25 },
    topFingerprints: Array.from({ length: 20 }, (_, i) => ({
      fingerprint: `noise${String(i).padStart(11, '0')}`,
      kind: 'window_error',
      count: 50,
      affectedSessions: 10,
      sampleMessage: 'noise',
    })),
    topCrashFingerprints: [
      { fingerprint: 'aaaa1111bbbb2222', kind: 'react_crash', count: 3, affectedSessions: 2, sampleMessage: 'TypeError Bearer secret-tok' },
    ],
    toolErrorRates: [],
  });
  assert.equal(isolatedCrash.ok, false);
  assert.equal(isolatedCrash.probeFailed, false);
  assert.equal(isolatedCrash.crashAlerts, 1);
  assert.ok(!isolatedCrash.failedChecks[0].error.includes('secret-tok'));

  const soloCrashAndTool = evaluateClientTelemetrySummary({
    totals: { reactCrashes: 5, toolErrors: 10 },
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

test('runClientCrashCheck uses redirect: manual and rejects 3xx responses with probeFailed', async () => {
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
  assert.equal(report.probeFailed, true);
  assert.equal(report.failedChecks[0].name, 'telemetry_summary_redirect');
});

test('reconcileCanaryIncident isolates aiops-probe-health and aiops-client-crash labels', async () => {
  const issues = [];
  const octokit = {
    rest: {
      issues: {
        listForRepo: async ({ labels }) => ({
          data: issues.filter(i => i.state === 'open' && i.labels.includes(labels)),
        }),
        createLabel: async () => ({}),
        create: async ({ title, body, labels }) => {
          const item = { number: 99 + issues.length, state: 'open', title, body, labels, locked: false };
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

  const probeOpened = await reconcileCanaryIncident({
    octokit,
    owner: 'Brimstow',
    repo: 'ThumPiks',
    report: {
      ok: false,
      probeFailed: true,
      shaVerification: 'telemetry_window_24h',
      durationMs: 50,
      failedChecks: [{ name: 'telemetry_summary_http', status: 401, error: 'HTTP 401' }],
    },
    targetEnv: 'staging',
    incidentLabel: INCIDENT_LABEL_PROBE_HEALTH,
    markerKey: 'staging-telemetry-probe',
    titlePrefix: '[Telemetry Probe]',
  });
  assert.equal(probeOpened.action, 'opened');
  assert.equal(probeOpened.label, 'aiops-probe-health');
  assert.ok(issues[1].title.startsWith('[Telemetry Probe]'));
  assert.equal(issues[0].state, 'open');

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
  assert.equal(issues[1].state, 'open');
});
