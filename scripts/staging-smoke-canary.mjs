#!/usr/bin/env node
/**
 * Staging Smoke & Security Canary (Zero-dep Node 22 ESM)
 *
 * Probes Railway API and Netlify frontend for liveness, header-gated deploy
 * SHA settlement, security headers/CSP invariants, auth-gate fail-closed
 * behavior, and CORS rejection. Emits strictly redacted telemetry (LLM02:2026).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  redactTelemetryText,
  sanitizeCodeToken,
  sanitizeMarkdownCell,
  formatDurationMs,
} from './lib/canary-incident.mjs';

export const DEFAULT_API_URL = 'https://thumbnail-maker-studio-staging.up.railway.app';
export const DEFAULT_WEB_URL = 'https://staging--thumbnail-maker-studio.netlify.app';
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_SETTLE_TIMEOUT_MS = 180_000;
export const DEFAULT_SETTLE_INTERVAL_MS = 10_000;
export const DEFAULT_RETRY_DELAY_MS = 5_000;
export const DEFAULT_MAX_DURATION_MS = 240_000;

const ALLOWED_HEALTH_STATUS = new Set(['ok', 'healthy', 'degraded', 'error']);
const ALLOWED_SERVICE_STATUS = new Set([
  'healthy',
  'unhealthy',
  'degraded',
  'not initialized',
  'disabled',
  'connecting',
  'ready',
  'disconnected',
]);
const SHA_RE = /^[0-9a-f]{7,40}$/i;

function sanitizeAllowlistedEnum(value, allowSet) {
  if (value === undefined || value === null || value === '') {
    return 'missing';
  }
  const normalized = String(value).trim().toLowerCase();
  return allowSet.has(normalized) ? normalized : 'invalid_value';
}

function sanitizeObservedSha(value) {
  if (value === undefined || value === null || value === '') {
    return 'missing';
  }
  const trimmed = String(value).trim();
  return SHA_RE.test(trimmed) ? trimmed.slice(0, 12) : 'invalid_sha';
}

function parseNonNegativeInt(raw, fallback) {
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function parseArgs(argv = []) {
  const opts = {
    apiUrl: process.env.CANARY_API_URL || DEFAULT_API_URL,
    webUrl: process.env.CANARY_WEB_URL || DEFAULT_WEB_URL,
    expectedSha: '',
    canaryToken: process.env.CANARY_PROBE_TOKEN || '',
    settleTimeoutMs: DEFAULT_SETTLE_TIMEOUT_MS,
    settleIntervalMs: DEFAULT_SETTLE_INTERVAL_MS,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    maxDurationMs: DEFAULT_MAX_DURATION_MS,
    json: false,
    markdown: false,
    output: '',
    forceFailure: false,
    allowMissingToken: false,
    expectDemoUnmounted: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--api-url':
        opts.apiUrl = argv[++i] ?? opts.apiUrl;
        break;
      case '--web-url':
        opts.webUrl = argv[++i] ?? opts.webUrl;
        break;
      case '--expected-sha':
        opts.expectedSha = argv[++i] ?? '';
        break;
      case '--settle-timeout-ms':
        opts.settleTimeoutMs = parseNonNegativeInt(argv[++i], DEFAULT_SETTLE_TIMEOUT_MS);
        break;
      case '--settle-interval-ms':
        opts.settleIntervalMs = parseNonNegativeInt(argv[++i], DEFAULT_SETTLE_INTERVAL_MS);
        break;
      case '--retry-delay-ms':
        opts.retryDelayMs = parseNonNegativeInt(argv[++i], DEFAULT_RETRY_DELAY_MS);
        break;
      case '--max-duration-ms':
        opts.maxDurationMs = parseNonNegativeInt(argv[++i], DEFAULT_MAX_DURATION_MS);
        break;
      case '--output':
        opts.output = argv[++i] ?? '';
        break;
      case '--json':
        opts.json = true;
        break;
      case '--markdown':
        opts.markdown = true;
        break;
      case '--force-failure':
        opts.forceFailure = true;
        break;
      case '--allow-missing-token':
        opts.allowMissingToken = true;
        break;
      case '--expect-demo-unmounted':
        opts.expectDemoUnmounted = true;
        break;
      default:
        break;
    }
  }

  return opts;
}

function classifyNetworkError(err) {
  const name = err?.name ? String(err.name) : 'Error';
  const causeName = err?.cause?.name ? String(err.cause.name) : '';
  const causeCode = err?.cause?.code ? String(err.cause.code) : '';
  const parts = [name];
  if (causeName && causeName !== name) {
    parts.push(`cause=${causeName}`);
  }
  if (causeCode) {
    parts.push(`code=${causeCode}`);
  }
  const message = err?.message ? redactTelemetryText(err.message, 140) : '';
  return redactTelemetryText(
    message ? `${parts.join(' ')}: ${message}` : parts.join(' '),
    220
  );
}

async function consumeBodyText(res) {
  try {
    if (typeof res?.text === 'function') {
      return await res.text();
    }
    if (res?.body?.cancel) {
      await res.body.cancel();
    }
  } catch {
    // Ignore stream drain errors
  }
  return '';
}

function parseHstsMaxAge(headerVal) {
  if (!headerVal) {
    return null;
  }
  const match = String(headerVal).match(/max-age\s*=\s*(\d+)/i);
  return match ? Number(match[1]) : null;
}

function parseCspDirectives(cspHeader) {
  const directives = new Map();
  if (!cspHeader) {
    return directives;
  }
  for (const part of String(cspHeader).split(';')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0].toLowerCase();
    directives.set(name, tokens.slice(1));
  }
  return directives;
}

function getHeader(res, name) {
  return res?.headers?.get?.(name) ?? res?.headers?.get?.(name.toLowerCase()) ?? null;
}

async function fetchWithRetry(
  url,
  opts,
  {
    fetchImpl,
    sleepImpl,
    retryDelayMs,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    overallDeadlineMs = Infinity,
    nowImpl = () => Date.now(),
  }
) {
  let lastRes = null;
  let lastErr = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remainingMs = overallDeadlineMs - nowImpl();
    const effectiveTimeoutMs = Number.isFinite(overallDeadlineMs)
      ? Math.min(timeoutMs, Math.max(1_000, remainingMs))
      : timeoutMs;

    try {
      const res = await fetchImpl(url, {
        ...opts,
        // Never auto-follow redirects so X-Canary-Token cannot leak cross-origin.
        redirect: 'manual',
        headers: {
          'Cache-Control': 'no-cache',
          ...(opts?.headers ?? {}),
        },
        signal: AbortSignal.timeout(effectiveTimeoutMs),
      });
      lastRes = res;
      if (res.status >= 500 && attempt === 0) {
        if (Number.isFinite(overallDeadlineMs) && nowImpl() + retryDelayMs >= overallDeadlineMs) {
          return { res, error: null };
        }
        await consumeBodyText(res);
        await sleepImpl(retryDelayMs);
        continue;
      }
      return { res, error: null };
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        if (Number.isFinite(overallDeadlineMs) && nowImpl() + retryDelayMs >= overallDeadlineMs) {
          break;
        }
        await sleepImpl(retryDelayMs);
        continue;
      }
    }
  }

  return { res: lastRes, error: lastErr };
}

function evaluateHealthSecurityHeaders(res, checks) {
  const hsts = parseHstsMaxAge(getHeader(res, 'strict-transport-security'));
  checks.push({
    name: 'api_hsts',
    ok: typeof hsts === 'number' && hsts >= 31_536_000,
    status: res.status,
    ...(hsts !== null && hsts >= 31_536_000
      ? {}
      : { error: `Expected HSTS max-age >= 31536000, got ${hsts ?? 'missing'}` }),
  });

  const nosniff = (getHeader(res, 'x-content-type-options') || '').toLowerCase();
  checks.push({
    name: 'api_nosniff',
    ok: nosniff === 'nosniff',
    status: res.status,
    ...(nosniff === 'nosniff'
      ? {}
      : { error: `Expected x-content-type-options: nosniff, got ${nosniff || 'missing'}` }),
  });

  const xFrameOptions = (getHeader(res, 'x-frame-options') || '').toUpperCase();
  checks.push({
    name: 'api_x_frame_options',
    ok: xFrameOptions === 'SAMEORIGIN' || xFrameOptions === 'DENY',
    status: res.status,
    ...(xFrameOptions === 'SAMEORIGIN' || xFrameOptions === 'DENY'
      ? {}
      : { error: `Expected x-frame-options SAMEORIGIN/DENY, got ${xFrameOptions || 'missing'}` }),
  });

  const apiCsp = getHeader(res, 'content-security-policy') || '';
  const apiDirectives = parseCspDirectives(apiCsp);
  const apiFrameAncestors = (apiDirectives.get('frame-ancestors') ?? []).map(t =>
    t.toLowerCase()
  );
  const apiFrameLocked =
    apiFrameAncestors.length === 1 && apiFrameAncestors[0] === "'none'";
  checks.push({
    name: 'api_csp_frame_ancestors',
    ok: apiFrameLocked,
    status: res.status,
    ...(apiFrameLocked
      ? {}
      : { error: "API CSP frame-ancestors must be strictly 'none'" }),
  });

  const referrerPolicy = (getHeader(res, 'referrer-policy') || '').trim();
  checks.push({
    name: 'api_referrer_policy',
    ok: referrerPolicy.length > 0,
    status: res.status,
    ...(referrerPolicy.length > 0
      ? {}
      : { error: 'Expected referrer-policy header to be present' }),
  });

  const poweredBy = getHeader(res, 'x-powered-by');
  checks.push({
    name: 'api_no_x_powered_by',
    ok: !poweredBy,
    status: res.status,
    ...(!poweredBy ? {} : { error: 'x-powered-by header must not be exposed' }),
  });
}

function evaluateWebSecurityHeaders(res, checks) {
  const hsts = parseHstsMaxAge(getHeader(res, 'strict-transport-security'));
  checks.push({
    name: 'web_hsts',
    ok: typeof hsts === 'number' && hsts >= 31_536_000,
    status: res.status,
    ...(hsts !== null && hsts >= 31_536_000
      ? {}
      : { error: `Expected HSTS max-age >= 31536000, got ${hsts ?? 'missing'}` }),
  });

  const csp = getHeader(res, 'content-security-policy') || '';
  const directives = parseCspDirectives(csp);

  const scriptSrc = directives.get('script-src') ?? [];
  const hasBareHttps = scriptSrc.some(token => token.toLowerCase() === 'https:');
  checks.push({
    name: 'web_csp_script_src',
    ok: scriptSrc.length > 0 && !hasBareHttps,
    status: res.status,
    ...(scriptSrc.length === 0
      ? { error: 'CSP missing script-src directive' }
      : hasBareHttps
        ? { error: 'CSP script-src must not contain bare https: wildcard' }
        : {}),
  });

  const hasMediaSrc = directives.has('media-src');
  checks.push({
    name: 'web_csp_media_src',
    ok: hasMediaSrc,
    status: res.status,
    ...(hasMediaSrc ? {} : { error: 'CSP missing media-src directive' }),
  });

  const frameAncestors = (directives.get('frame-ancestors') ?? []).map(t =>
    t.toLowerCase()
  );
  const frameLocked =
    frameAncestors.length === 1 && frameAncestors[0] === "'none'";
  checks.push({
    name: 'web_csp_frame_ancestors',
    ok: frameLocked,
    status: res.status,
    ...(frameLocked
      ? {}
      : { error: "CSP frame-ancestors must be strictly 'none'" }),
  });

  const objectSrc = (directives.get('object-src') ?? []).map(t => t.toLowerCase());
  const objectLocked = objectSrc.length === 1 && objectSrc[0] === "'none'";
  checks.push({
    name: 'web_csp_object_src',
    ok: objectLocked,
    status: res.status,
    ...(objectLocked ? {} : { error: "CSP object-src must be strictly 'none'" }),
  });
}

/**
 * Runs staging smoke & security canary probes and returns a redacted report.
 */
export async function runCanary(options = {}) {
  const apiUrl = String(options.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const webUrl = String(options.webUrl || DEFAULT_WEB_URL).replace(/\/+$/, '');
  const expectedSha = String(options.expectedSha || '').trim().slice(0, 12);
  const canaryToken = String(options.canaryToken || '').trim();
  const settleTimeoutMs =
    Number(options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS);
  const settleIntervalMs =
    Number(options.settleIntervalMs ?? DEFAULT_SETTLE_INTERVAL_MS);
  const retryDelayMs = Number(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const maxDurationMs = parseNonNegativeInt(
    options.maxDurationMs,
    DEFAULT_MAX_DURATION_MS
  );
  const forceFailure = Boolean(options.forceFailure);
  const allowMissingToken = Boolean(options.allowMissingToken);
  const expectDemoUnmounted = Boolean(options.expectDemoUnmounted);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const sleepImpl =
    options.sleepImpl ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));

  const startMs = nowImpl();
  const overallDeadlineMs =
    maxDurationMs > 0 ? startMs + maxDurationMs : Infinity;
  const checks = [];
  const ioDeps = {
    fetchImpl,
    sleepImpl,
    retryDelayMs,
    overallDeadlineMs,
    nowImpl,
  };
  let budgetExceeded = false;
  const hasBudget = () => nowImpl() < overallDeadlineMs;

  const missingTokenForSha = Boolean(expectedSha && !canaryToken);
  let shaVerification = 'skipped_no_expected_sha';
  if (missingTokenForSha) {
    shaVerification = allowMissingToken ? 'skipped_no_token' : 'missing_token';
  }

  // 1. Railway /health (+ optional header-gated SHA settle loop)
  const healthHeaders = canaryToken ? { 'X-Canary-Token': canaryToken } : {};
  const healthUrl = `${apiUrl}/health`;
  const shouldSettleSha = Boolean(expectedSha && canaryToken);
  const deadlineMs = Math.min(startMs + settleTimeoutMs, overallDeadlineMs);

  let healthResult = null;
  let healthBody = null;
  let shaMatched = false;

  while (true) {
    if (!hasBudget()) {
      budgetExceeded = true;
      break;
    }
    const attempt = await fetchWithRetry(
      healthUrl,
      { method: 'GET', headers: healthHeaders },
      ioDeps
    );
    healthResult = attempt;

    if (!attempt.res) {
      if (!shouldSettleSha || nowImpl() + settleIntervalMs > deadlineMs) {
        break;
      }
      await sleepImpl(settleIntervalMs);
      continue;
    }

    const rawText = await consumeBodyText(attempt.res);
    try {
      healthBody = rawText ? JSON.parse(rawText) : {};
    } catch {
      healthBody = {};
    }

    if (!shouldSettleSha) {
      break;
    }

    const observedSha = sanitizeObservedSha(healthBody?.buildSha);
    if (attempt.res.ok && observedSha === expectedSha.toLowerCase()) {
      shaMatched = true;
      break;
    }

    if (nowImpl() + settleIntervalMs > deadlineMs) {
      break;
    }
    await sleepImpl(settleIntervalMs);
  }

  if (!healthResult?.res) {
    checks.push({
      name: 'api_health',
      ok: false,
      status: null,
      error: budgetExceeded
        ? 'Health probe skipped: max duration budget exceeded'
        : classifyNetworkError(healthResult?.error),
    });
    if (shouldSettleSha) {
      shaVerification = 'mismatch_timeout';
      checks.push({
        name: 'sha_match',
        ok: false,
        status: null,
        error: 'Unable to verify buildSha: /health unreachable',
      });
    }
  } else {
    const safeStatus = sanitizeAllowlistedEnum(healthBody?.status, ALLOWED_HEALTH_STATUS);
    const dbStatus = healthBody?.services?.database;
    const safeDb = sanitizeAllowlistedEnum(dbStatus, ALLOWED_SERVICE_STATUS);
    const cacheEnabled = healthBody?.cache?.enabled;
    const redisStatus = healthBody?.cache?.redisStatus;
    const safeRedis = sanitizeAllowlistedEnum(redisStatus, ALLOWED_SERVICE_STATUS);
    const dbOk = dbStatus === 'healthy';
    const cacheContractOk = typeof cacheEnabled === 'boolean';
    const redisOk =
      cacheContractOk &&
      (cacheEnabled === false
        ? redisStatus === null || redisStatus === undefined
        : redisStatus === 'ready');
    const healthOk =
      healthResult.res.ok &&
      (safeStatus === 'ok' || safeStatus === 'healthy') &&
      dbOk &&
      redisOk;

    checks.push({
      name: 'api_health',
      ok: healthOk,
      status: healthResult.res.status,
      ...(healthOk
        ? {}
        : {
            error: `Health check degraded (status=${safeStatus}, db=${safeDb}, cacheEnabled=${cacheContractOk ? cacheEnabled : 'missing'}, redis=${safeRedis})`,
          }),
    });

    evaluateHealthSecurityHeaders(healthResult.res, checks);

    if (shouldSettleSha) {
      const observedSha = sanitizeObservedSha(healthBody?.buildSha);
      if (shaMatched) {
        shaVerification = 'matched';
        checks.push({
          name: 'sha_match',
          ok: true,
          status: healthResult.res.status,
        });
      } else {
        shaVerification = 'mismatch_timeout';
        checks.push({
          name: 'sha_match',
          ok: false,
          status: healthResult.res.status,
          error: `Expected buildSha ${sanitizeObservedSha(expectedSha)}, got ${observedSha} before settle timeout`,
        });
      }
    } else if (missingTokenForSha && !allowMissingToken) {
      checks.push({
        name: 'sha_match',
        ok: false,
        status: null,
        error: 'CANARY_PROBE_TOKEN is required when expectedSha is set',
      });
    }
  }

  // 2. Public templates endpoint + CORS rejection
  const evilOrigin = 'https://evil.example';
  if (!hasBudget()) {
    budgetExceeded = true;
  } else {
    const templatesAttempt = await fetchWithRetry(
      `${apiUrl}/api/templates`,
      { method: 'GET', headers: { Origin: evilOrigin } },
      ioDeps
    );
    if (!templatesAttempt.res) {
      checks.push({
        name: 'api_templates',
        ok: false,
        status: null,
        error: classifyNetworkError(templatesAttempt.error),
      });
    } else {
      await consumeBodyText(templatesAttempt.res);
      const templatesOk = templatesAttempt.res.status === 200;
      checks.push({
        name: 'api_templates',
        ok: templatesOk,
        status: templatesAttempt.res.status,
        ...(templatesOk ? {} : { error: `Expected 200, got ${templatesAttempt.res.status}` }),
      });

      const acao = (getHeader(templatesAttempt.res, 'access-control-allow-origin') || '').trim();
      const corsOk = acao !== '*' && acao.toLowerCase() !== evilOrigin;
      checks.push({
        name: 'api_cors_reject_evil_origin',
        ok: corsOk,
        status: templatesAttempt.res.status,
        ...(corsOk
          ? {}
          : { error: `Disallowed Access-Control-Allow-Origin: ${redactTelemetryText(acao, 80)}` }),
      });
    }
  }

  // 3. Anonymous logout + public share 404 probes
  const simpleApiProbes = [
    { name: 'api_logout', method: 'POST', url: `${apiUrl}/api/auth/logout`, expected: 200 },
    { name: 'api_share_meta_404', method: 'GET', url: `${apiUrl}/api/thumbnails/share/nonexistent-canary-probe`, expected: 404 },
    { name: 'api_share_image_404', method: 'GET', url: `${apiUrl}/api/thumbnails/share/nonexistent-canary-probe/image`, expected: 404 },
    { name: 'api_auth_gate', method: 'GET', url: `${apiUrl}/api/thumbnails`, expected: [401] },
    {
      name: 'api_auth_gate_demo_complete',
      method: 'POST',
      url: `${apiUrl}/api/subscription/demo-complete`,
      expected: expectDemoUnmounted ? [401, 404] : [401],
    },
    { name: 'api_auth_gate_admin_reviews', method: 'GET', url: `${apiUrl}/api/admin/reviews`, expected: [401] },
    { name: 'api_auth_gate_perf_metrics', method: 'GET', url: `${apiUrl}/api/performance/metrics`, expected: [401] },
    { name: 'api_auth_gate_video_info', method: 'GET', url: `${apiUrl}/api/video/info?url=https://youtube.com/watch?v=dQw4w9WgXcQ`, expected: [401] },
    { name: 'api_auth_gate_api_keys', method: 'GET', url: `${apiUrl}/api/account/api-keys`, expected: [401] },
    {
      name: 'api_auth_gate_invalid_tpk',
      method: 'GET',
      url: `${apiUrl}/api/thumbnails`,
      headers: {
        // Constructed dynamically so secretlint never flags the canary script.
        Authorization: `Bearer tpk_live_${'0'.repeat(43)}_00000000`,
      },
      expected: [401],
    },
  ];

  for (const probe of simpleApiProbes) {
    if (!hasBudget()) {
      budgetExceeded = true;
      break;
    }
    const fetchOpts = probe.headers
      ? { method: probe.method, headers: probe.headers }
      : { method: probe.method };
    const attempt = await fetchWithRetry(probe.url, fetchOpts, ioDeps);
    if (!attempt.res) {
      checks.push({
        name: probe.name,
        ok: false,
        status: null,
        error: classifyNetworkError(attempt.error),
      });
    } else {
      await consumeBodyText(attempt.res);
      const allowed = Array.isArray(probe.expected) ? probe.expected : [probe.expected];
      const ok = allowed.includes(attempt.res.status);
      checks.push({
        name: probe.name,
        ok,
        status: attempt.res.status,
        ...(ok
          ? {}
          : { error: `Expected ${allowed.join('/')}, got ${attempt.res.status}` }),
      });
    }
  }

  // 4. Netlify web root (+ HSTS + CSP invariants) & SPA routes + proxied API
  if (!hasBudget()) {
    budgetExceeded = true;
  } else {
    const webAttempt = await fetchWithRetry(`${webUrl}/`, { method: 'GET' }, ioDeps);
    if (!webAttempt.res) {
      checks.push({
        name: 'web_root',
        ok: false,
        status: null,
        error: classifyNetworkError(webAttempt.error),
      });
    } else {
      await consumeBodyText(webAttempt.res);
      const webOk = webAttempt.res.status === 200;
      checks.push({
        name: 'web_root',
        ok: webOk,
        status: webAttempt.res.status,
        ...(webOk ? {} : { error: `Expected 200, got ${webAttempt.res.status}` }),
      });
      evaluateWebSecurityHeaders(webAttempt.res, checks);
    }
  }

  const webRouteProbes = [
    { name: 'web_pricing', url: `${webUrl}/dashboard/pricing`, expected: 200 },
    { name: 'web_admin_dashboard', url: `${webUrl}/admin/dashboard`, expected: 200 },
    { name: 'web_proxied_templates', url: `${webUrl}/api/templates`, expected: 200 },
  ];

  for (const probe of webRouteProbes) {
    if (!hasBudget()) {
      budgetExceeded = true;
      break;
    }
    const attempt = await fetchWithRetry(probe.url, { method: 'GET' }, ioDeps);
    if (!attempt.res) {
      checks.push({
        name: probe.name,
        ok: false,
        status: null,
        error: classifyNetworkError(attempt.error),
      });
    } else {
      await consumeBodyText(attempt.res);
      const ok = attempt.res.status === probe.expected;
      checks.push({
        name: probe.name,
        ok,
        status: attempt.res.status,
        ...(ok ? {} : { error: `Expected ${probe.expected}, got ${attempt.res.status}` }),
      });
    }
  }

  if (budgetExceeded) {
    checks.push({
      name: 'canary_budget_exceeded',
      ok: false,
      status: null,
      error: 'Canary exceeded max duration budget before completing all probes',
    });
  }

  // 5. Synthetic force-failure probe (only when explicitly requested)
  if (forceFailure) {
    checks.push({
      name: 'force_failure_probe',
      ok: false,
      status: 500,
      error: 'Synthetic force-failure canary test probe',
    });
  }

  const failedChecks = checks.filter(c => !c.ok);
  const durationMs = Math.max(0, nowImpl() - startMs);

  return {
    ok: failedChecks.length === 0,
    shaVerification,
    durationMs,
    checks,
    failedChecks,
  };
}

/**
 * Renders a concise, redacted Markdown summary suitable for $GITHUB_STEP_SUMMARY.
 */
export function renderMarkdownSummary(report) {
  const statusEmoji = report?.ok ? 'PASS' : 'FAIL';
  const rows = (report?.checks ?? [])
    .map(c => {
      const icon = c.ok ? 'PASS' : 'FAIL';
      const status = c.status === undefined || c.status === null ? 'n/a' : String(c.status);
      const err = c.error ? sanitizeMarkdownCell(c.error, 200) : '';
      return `| \`${sanitizeCodeToken(c.name, 80)}\` | ${icon} | \`${sanitizeCodeToken(status, 24)}\` | ${err} |`;
    })
    .join('\n');

  return [
    `## Staging Smoke Canary: ${statusEmoji}`,
    '',
    `- **SHA Verification:** \`${sanitizeCodeToken(report?.shaVerification || 'unknown', 40)}\``,
    `- **Duration:** \`${formatDurationMs(report?.durationMs ?? 0)}\``,
    `- **Failed Checks:** \`${(report?.failedChecks ?? []).length}\``,
    '',
    '| Check | Result | HTTP Status | Details |',
    '| --- | --- | --- | --- |',
    rows,
  ].join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const report = await runCanary(opts);

    if (opts.output) {
      await fs.mkdir(path.dirname(path.resolve(opts.output)), { recursive: true });
      await fs.writeFile(opts.output, JSON.stringify(report, null, 2), 'utf8');
    }

    if (opts.markdown) {
      process.stdout.write(`${renderMarkdownSummary(report)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }

    process.exitCode = report.ok ? 0 : 1;
  } catch (err) {
    const safeError = classifyNetworkError(err);
    if (opts.output) {
      const crashReport = {
        ok: false,
        shaVerification: 'runner_crash',
        durationMs: 0,
        checks: [
          {
            name: 'canary_runner_crash',
            ok: false,
            status: null,
            error: safeError,
          },
        ],
        failedChecks: [
          {
            name: 'canary_runner_crash',
            ok: false,
            status: null,
            error: safeError,
          },
        ],
      };
      try {
        await fs.mkdir(path.dirname(path.resolve(opts.output)), { recursive: true });
        await fs.writeFile(opts.output, JSON.stringify(crashReport, null, 2), 'utf8');
      } catch {
        // Reconcile step synthesizes a crash report if file write also failed.
      }
    }
    process.stderr.write(`${safeError}\n`);
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main();
}
