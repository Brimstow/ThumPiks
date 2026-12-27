/**
 * Deterministic Client Crash & Tool Error Telemetry Check (Zero-dep Node 22 ESM)
 *
 * Queries GET /api/telemetry/summary with X-Canary-Token (redirect: 'manual')
 * and evaluates deterministic 24h alert thresholds for AIOps Loop 3.
 * Emits a strictly redacted JSON report compatible with reconcileCanaryIncident().
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  redactTelemetryText,
  sanitizeCodeToken,
  sanitizeMarkdownCell,
} from './lib/canary-incident.mjs';

export const DEFAULT_THRESHOLDS = {
  crashMinCount: 3,
  crashMinSessions: 2,
  crashSoloMinCount: 5,
  toolErrorMinCount: 10,
};

export function evaluateClientTelemetrySummary(summary, thresholds = DEFAULT_THRESHOLDS) {
  // Strictly validate summary shape so malformed HTTP 200 payloads (e.g. {})
  // NEVER appear healthy and falsely close open crash incidents.
  if (
    !summary ||
    typeof summary !== 'object' ||
    !summary.totals ||
    typeof summary.totals !== 'object' ||
    !Array.isArray(summary.topFingerprints) ||
    !Array.isArray(summary.toolErrorRates)
  ) {
    const check = {
      name: 'telemetry_summary_invalid_schema',
      ok: false,
      status: 'invalid_schema',
      error:
        'GET /api/telemetry/summary returned missing totals, topFingerprints, or toolErrorRates',
    };
    return {
      ok: false,
      probeFailed: true,
      crashAlerts: 0,
      toolAlerts: 0,
      checks: [check],
      failedChecks: [check],
    };
  }

  const cfg = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const checks = [];
  const failedChecks = [];

  // Prefer isolated topCrashFingerprints so noisy non-crash events can never hide react_crash alerts
  const crashSource = Array.isArray(summary.topCrashFingerprints)
    ? summary.topCrashFingerprints
    : summary.topFingerprints;
  const toolErrorRates = summary.toolErrorRates;

  let crashAlerts = 0;
  for (const fp of crashSource) {
    if (fp?.kind !== 'react_crash') continue;
    const count = Number(fp.count) || 0;
    const sessions = Number(fp.affectedSessions) || 0;
    const breached =
      (count >= cfg.crashMinCount && sessions >= cfg.crashMinSessions) ||
      count >= cfg.crashSoloMinCount;
    const checkName = `react_crash:${sanitizeCodeToken(fp.fingerprint || 'unknown', 24)}`;
    const detail = redactTelemetryText(
      `count=${count} sessions=${sessions} action=${fp.action || 'none'} msg=${fp.sampleMessage || ''}`,
      220
    );
    const entry = {
      name: checkName,
      ok: !breached,
      status: `${count}x/${sessions}s`,
      error: breached ? detail : '',
    };
    checks.push(entry);
    if (breached) {
      failedChecks.push(entry);
      crashAlerts += 1;
    }
  }

  let toolAlerts = 0;
  for (const tool of toolErrorRates) {
    const errorCount = Number(tool?.errorCount) || 0;
    const sessions = Number(tool?.distinctSessions) || 0;
    const breached = errorCount >= cfg.toolErrorMinCount;
    const checkName = `tool_error:${sanitizeCodeToken(tool?.action || 'unknown', 40)}`;
    const statuses = Array.isArray(tool?.sampleHttpStatuses)
      ? tool.sampleHttpStatuses.join(',')
      : '';
    const detail = redactTelemetryText(
      `errors=${errorCount} sessions=${sessions} statuses=[${statuses}]`,
      220
    );
    const entry = {
      name: checkName,
      ok: !breached,
      status: `${errorCount}err`,
      error: breached ? detail : '',
    };
    checks.push(entry);
    if (breached) {
      failedChecks.push(entry);
      toolAlerts += 1;
    }
  }

  if (checks.length === 0) {
    checks.push({
      name: 'telemetry_window_clean',
      ok: true,
      status: '200',
      error: '',
    });
  }

  return {
    ok: failedChecks.length === 0,
    probeFailed: false,
    crashAlerts,
    toolAlerts,
    checks,
    failedChecks,
  };
}

export async function runClientCrashCheck({
  apiUrl,
  probeToken,
  windowHours = 24,
  thresholds = DEFAULT_THRESHOLDS,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}) {
  const startedAt = Date.now();
  const base = String(apiUrl || '').replace(/\/+$/, '');
  if (!base) {
    throw new Error('apiUrl is required');
  }

  const url = `${base}/api/telemetry/summary?windowHours=${encodeURIComponent(String(windowHours))}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const headers = { Accept: 'application/json' };
    if (probeToken) {
      headers['X-Canary-Token'] = probeToken;
    }

    const resp = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });

    if (resp.status >= 300 && resp.status < 400) {
      const check = {
        name: 'telemetry_summary_redirect',
        ok: false,
        status: resp.status,
        error: 'Unexpected redirect from telemetry summary endpoint',
      };
      return {
        ok: false,
        probeFailed: true,
        windowHours,
        shaVerification: `telemetry_window_${windowHours}h`,
        durationMs: Date.now() - startedAt,
        checks: [check],
        failedChecks: [check],
      };
    }

    if (!resp.ok) {
      const check = {
        name: 'telemetry_summary_http',
        ok: false,
        status: resp.status,
        error: `GET /api/telemetry/summary returned HTTP ${resp.status}`,
      };
      return {
        ok: false,
        probeFailed: true,
        windowHours,
        shaVerification: `telemetry_window_${windowHours}h`,
        durationMs: Date.now() - startedAt,
        checks: [check],
        failedChecks: [check],
      };
    }

    const summary = await resp.json();
    const evaluation = evaluateClientTelemetrySummary(summary, thresholds);

    return {
      ok: evaluation.ok,
      probeFailed: Boolean(evaluation.probeFailed),
      windowHours,
      shaVerification: `telemetry_window_${windowHours}h`,
      durationMs: Date.now() - startedAt,
      totals:
        summary?.totals && typeof summary.totals === 'object'
          ? summary.totals
          : null,
      checks: evaluation.checks,
      failedChecks: evaluation.failedChecks,
    };
  } catch (err) {
    const check = {
      name: 'telemetry_summary_error',
      ok: false,
      status: null,
      error: redactTelemetryText(err instanceof Error ? err.message : String(err), 220),
    };
    return {
      ok: false,
      probeFailed: true,
      windowHours,
      shaVerification: `telemetry_window_${windowHours}h`,
      durationMs: Date.now() - startedAt,
      checks: [check],
      failedChecks: [check],
    };
  } finally {
    clearTimeout(timer);
  }
}

export function renderMarkdownSummary(report) {
  const statusLabel = report.ok ? 'PASS' : 'ALERT';
  const rows = (report.checks || [])
    .map(
      c =>
        `| \`${sanitizeCodeToken(c.name, 64)}\` | ${c.ok ? 'ok' : 'alert'} | \`${sanitizeCodeToken(c.status, 24)}\` | ${sanitizeMarkdownCell(c.error || '-', 160)} |`
    )
    .join('\n');

  return [
    `### Client Crash & Tool Telemetry Check: **${statusLabel}**`,
    '',
    `- **Window:** \`${report.windowHours}h\``,
    `- **Failed Checks:** \`${report.failedChecks.length}\``,
    '',
    '| Check | Result | Metric | Detail |',
    '| --- | --- | --- | --- |',
    rows,
  ].join('\n');
}

function parseCliArgs(argv) {
  const args = {
    output: '',
    markdown: false,
    windowHours: 24,
    crashMinCount: DEFAULT_THRESHOLDS.crashMinCount,
    crashMinSessions: DEFAULT_THRESHOLDS.crashMinSessions,
    crashSoloMinCount: DEFAULT_THRESHOLDS.crashSoloMinCount,
    toolErrorMinCount: DEFAULT_THRESHOLDS.toolErrorMinCount,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--markdown') {
      args.markdown = true;
    } else if (flag === '--output' && argv[i + 1]) {
      args.output = argv[++i];
    } else if (flag === '--window-hours' && argv[i + 1]) {
      args.windowHours = Math.max(1, Math.min(168, Number(argv[++i]) || 24));
    } else if (flag === '--crash-min-count' && argv[i + 1]) {
      args.crashMinCount = Math.max(1, Number(argv[++i]) || 3);
    } else if (flag === '--crash-min-sessions' && argv[i + 1]) {
      args.crashMinSessions = Math.max(1, Number(argv[++i]) || 2);
    } else if (flag === '--crash-solo-min-count' && argv[i + 1]) {
      args.crashSoloMinCount = Math.max(1, Number(argv[++i]) || 5);
    } else if (flag === '--tool-error-min-count' && argv[i + 1]) {
      args.toolErrorMinCount = Math.max(1, Number(argv[++i]) || 10);
    }
  }
  return args;
}

const isMainModule =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const args = parseCliArgs(process.argv.slice(2));
  const apiUrl = process.env.CANARY_API_URL || '';
  const probeToken = process.env.CANARY_PROBE_TOKEN || '';

  const report = await runClientCrashCheck({
    apiUrl,
    probeToken,
    windowHours: args.windowHours,
    thresholds: {
      crashMinCount: args.crashMinCount,
      crashMinSessions: args.crashMinSessions,
      crashSoloMinCount: args.crashSoloMinCount,
      toolErrorMinCount: args.toolErrorMinCount,
    },
  });

  if (args.output) {
    await fs.writeFile(args.output, JSON.stringify(report, null, 2), 'utf8');
  }
  if (args.markdown) {
    process.stdout.write(`${renderMarkdownSummary(report)}\n`);
  }
  process.exit(report.ok ? 0 : 1);
}
