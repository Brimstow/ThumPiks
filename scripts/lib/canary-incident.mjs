/**
 * Canary Incident Reconciler & Telemetry Redaction (Zero-dep Node 22 ESM)
 *
 * Implements strict allowlisted telemetry emission (OWASP LLM02:2026) and
 * idempotent GitHub Issue reconciliation for staging smoke canaries.
 */

import crypto from 'node:crypto';

export const DEFAULT_MAX_TEXT_LENGTH = 280;
export const INCIDENT_LABEL_STAGING = 'aiops-canary';
export const INCIDENT_LABEL_TEST = 'aiops-test';
export const INCIDENT_LABEL_CLIENT_CRASH = 'aiops-client-crash';
export const INCIDENT_LABEL_PROBE_HEALTH = 'aiops-probe-health';

const META_RE = /<!-- aiops-meta:(\{.*?\}) -->/s;

/**
 * Redacts credentials, tokens, cookies, API keys, URL userinfo, emails,
 * and control characters from telemetry strings, then truncates to maxLen.
 */
export function redactTelemetryText(input, maxLen = DEFAULT_MAX_TEXT_LENGTH) {
  if (input === null || input === undefined) {
    return '';
  }

  let text = String(input);

  // Strip ASCII control characters (except space)
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');

  // URL credentials (https://user:pass@host)
  text = text.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');

  // Authorization / Cookie / Set-Cookie / secret header values
  text = text.replace(
    /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*[^|;]+/gi,
    '$1: [REDACTED]'
  );
  text = text.replace(
    /\b(set-cookie|cookie)\s*:\s*[^|]+/gi,
    '$1: [REDACTED]'
  );

  // Bearer tokens
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');

  // JWTs (header.payload.signature)
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g,
    '[REDACTED_JWT]'
  );

  // Known API key prefixes
  text = text.replace(
    /\b(sk_live|sk_test|pk_live|pk_test|rk_live|rk_test|whsec|ghp|gho|ghu|ghs|ghr|github_pat|polar_oat|re)_[A-Za-z0-9_-]+/g,
    '$1_[REDACTED]'
  );
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]');
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA[REDACTED]');

  // Email addresses
  text = text.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    '[REDACTED_EMAIL]'
  );

  // Generic token=/secret=/password=/api_key= query/kv params
  text = text.replace(
    /\b(token|access_token|refresh_token|secret|password|api_key|apikey)=([^&\s|;]+)/gi,
    '$1=[REDACTED]'
  );

  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : DEFAULT_MAX_TEXT_LENGTH;
  if (text.length > limit) {
    return `${text.slice(0, Math.max(0, limit - 3))}...`;
  }
  return text;
}

/**
 * Computes a stable SHA-256 prefix across sorted failed check names & statuses.
 */
export function computeFailureSignature(failedChecks = []) {
  const normalized = failedChecks
    .map(c => {
      const name = String(c?.name ?? 'unknown').trim().toLowerCase();
      const status =
        c?.status === undefined || c?.status === null ? 'none' : String(c.status);
      return `${name}:${status}`;
    })
    .sort()
    .join('|');

  return crypto
    .createHash('sha256')
    .update(normalized)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Formats milliseconds into human-readable compact MTTR strings:
 * e.g. 45s, 2m 15s, 1h 5m
 */
export function formatDurationMs(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function parseIssueMeta(body) {
  if (typeof body !== 'string') {
    return null;
  }
  const match = body.match(META_RE);
  if (!match) {
    return null;
  }
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Sanitizes short identifier tokens placed inside Markdown inline code spans.
 * Strips backticks, pipes, angle brackets, control chars, and @mentions while
 * keeping snake_case / hyphenated identifiers readable.
 */
export function sanitizeCodeToken(value, maxLen = 80) {
  let text = redactTelemetryText(value, maxLen);
  text = text.replace(/&(?:#64|#x40|commat);/gi, '@');
  text = text.replace(/[@`|<>\r\n]/g, '_');
  return text;
}

/**
 * Sanitizes untrusted text for safe inert rendering inside Markdown tables/comments.
 * Truncates BEFORE escaping so truncation can never split an escape or activate markup.
 */
export function sanitizeMarkdownCell(value, maxLen = 220) {
  let text = redactTelemetryText(value, maxLen);

  // Neutralize HTML comments and tags (prevents marker spoofing and raw HTML injection)
  text = text.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  text = text.replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Neutralize @mentions including HTML-entity encodings decoded by GitHub
  text = text.replace(/&(?:#64|#x40|commat);/gi, '@');
  text = text.replace(/@/g, '@\u200b');

  // Escape Markdown syntax characters so links, images, emphasis, code spans, and tables stay inert
  text = text.replace(/([\\`[\]()!|*_~#])/g, '\\$1');

  return text;
}

function sanitizeFailedChecks(failedChecks = []) {
  return failedChecks.map(c => ({
    name: redactTelemetryText(c?.name ?? 'unknown', 80),
    status:
      c?.status === undefined || c?.status === null ? 'n/a' : String(c.status),
    error: redactTelemetryText(c?.error ?? '', 220),
  }));
}

/**
 * Renders the allowlisted incident issue body (no raw response bodies/headers).
 */
export function renderIncidentBody({
  marker,
  targetEnv,
  signature,
  firstSeenAt,
  lastSeenAt,
  consecutiveFailures,
  shaVerification,
  durationMs,
  runUrl,
  failedChecks,
  forceFailure = false,
}) {
  const safeChecks = sanitizeFailedChecks(failedChecks);
  const meta = {
    signature,
    firstSeenAt,
    lastSeenAt,
    consecutiveFailures,
  };

  const rows = safeChecks
    .map(
      c =>
        `| \`${sanitizeCodeToken(c.name, 80)}\` | \`${sanitizeCodeToken(c.status, 24)}\` | ${sanitizeMarkdownCell(c.error || 'failed', 220)} |`
    )
    .join('\n');

  const safeRunUrl = redactTelemetryText(runUrl || '', 240);
  const safeShaState = redactTelemetryText(shaVerification || 'unknown', 40);
  const heading = forceFailure
    ? 'Synthetic Canary Test Incident'
    : `Canary Incident (${redactTelemetryText(targetEnv || 'staging', 32)})`;

  return [
    marker,
    `<!-- aiops-meta:${JSON.stringify(meta)} -->`,
    `## ${heading}`,
    '',
    `- **Failure Signature:** \`${signature}\``,
    `- **First Seen:** \`${firstSeenAt}\``,
    `- **Last Seen:** \`${lastSeenAt}\``,
    `- **Consecutive Failures:** \`${consecutiveFailures}\``,
    `- **SHA Verification:** \`${safeShaState}\``,
    `- **Probe Duration:** \`${formatDurationMs(durationMs)}\``,
    ...(safeRunUrl ? [`- **Workflow Run:** ${safeRunUrl}`] : []),
    '',
    '| Check | Status | Redacted Summary |',
    '| --- | --- | --- |',
    rows || '| `unknown` | `n/a` | Canary reported failure |',
    '',
    '_Telemetry is strictly allowlisted and redacted (OWASP LLM02:2026). No raw HTTP bodies, headers, cookies, or stack traces are persisted._',
  ].join('\n');
}

/**
 * Renders the recovery comment emitted when an open incident resolves.
 */
export function renderRecoveryComment({
  marker,
  mttrMs,
  resolvedAt,
  runUrl,
  shaVerification,
  previousConsecutiveFailures,
}) {
  const safeRunUrl = redactTelemetryText(runUrl || '', 240);
  const safeShaState = redactTelemetryText(shaVerification || 'unknown', 40);

  return [
    marker,
    `### Canary Recovered`,
    '',
    `- **Resolved At:** \`${resolvedAt}\``,
    `- **MTTR:** \`${formatDurationMs(mttrMs)}\``,
    `- **Previous Consecutive Failures:** \`${previousConsecutiveFailures}\``,
    `- **SHA Verification:** \`${safeShaState}\``,
    ...(safeRunUrl ? [`- **Recovery Run:** ${safeRunUrl}`] : []),
  ].join('\n');
}

/**
 * Idempotently reconciles a staging smoke canary report against GitHub Issues.
 */
export async function reconcileCanaryIncident({
  octokit,
  owner,
  repo,
  report,
  runUrl = '',
  targetEnv = 'staging',
  forceFailure = false,
  resolveTestIncident = false,
  incidentLabel,
  markerKey,
  titlePrefix,
  dryRun = false,
  nowIso = new Date().toISOString(),
}) {
  const isTest =
    Boolean(forceFailure) ||
    Boolean(resolveTestIncident) ||
    String(targetEnv || '').toLowerCase() === 'test';
  const safeEnv = isTest ? 'test' : String(targetEnv || 'staging').toLowerCase();
  const resolvedMarkerKey = markerKey || safeEnv;
  const marker = `<!-- aiops-canary:${resolvedMarkerKey} -->`;
  const label =
    incidentLabel || (isTest ? INCIDENT_LABEL_TEST : INCIDENT_LABEL_STAGING);
  const labelColor = isTest
    ? 'cfd3d7'
    : label === INCIDENT_LABEL_CLIENT_CRASH
      ? 'e99695'
      : label === INCIDENT_LABEL_PROBE_HEALTH
        ? 'fbca04'
        : 'd73a4a';
  const labelDesc = isTest
    ? 'Synthetic AIOps canary test incidents'
    : label === INCIDENT_LABEL_CLIENT_CRASH
      ? 'Automated client crash & tool telemetry incidents'
      : label === INCIDENT_LABEL_PROBE_HEALTH
        ? 'Automated AIOps probe & telemetry pipeline health alerts'
        : 'Automated staging smoke canary incidents';

  const openIssues = [];
  const perPage = 100;
  for (let page = 1; page <= 20; page += 1) {
    const issuesResp = await octokit.rest.issues.listForRepo({
      owner,
      repo,
      state: 'open',
      labels: label,
      per_page: perPage,
      page,
    });
    const batch = issuesResp?.data ?? [];
    for (const issue of batch) {
      if (
        !issue.pull_request &&
        typeof issue.body === 'string' &&
        issue.body.includes(marker)
      ) {
        openIssues.push(issue);
      }
    }
    if (batch.length < perPage) {
      break;
    }
  }
  const existing = openIssues[0] ?? null;

  // Healthy report -> close open incident if present, otherwise noop
  if (report?.ok) {
    if (!existing) {
      return {
        action: 'noop',
        marker,
        label,
        commentsPosted: 0,
      };
    }

    const meta = parseIssueMeta(existing.body) ?? {};
    const firstSeenMs = Date.parse(meta.firstSeenAt || nowIso);
    const resolvedMs = Date.parse(nowIso);
    const mttrMs =
      Number.isFinite(firstSeenMs) && Number.isFinite(resolvedMs)
        ? Math.max(0, resolvedMs - firstSeenMs)
        : 0;

    if (dryRun) {
      return {
        action: 'resolved',
        dryRun: true,
        issueNumber: existing.number,
        marker,
        label,
        mttrMs,
        commentsPosted: 0,
      };
    }

    let commentsPosted = 0;
    for (const issue of openIssues) {
      const issueMeta = parseIssueMeta(issue.body) ?? {};
      const issueFirstSeenMs = Date.parse(issueMeta.firstSeenAt || nowIso);
      const issueMttrMs =
        Number.isFinite(issueFirstSeenMs) && Number.isFinite(resolvedMs)
          ? Math.max(0, resolvedMs - issueFirstSeenMs)
          : 0;

      // Close FIRST so a transient createComment failure can never leave the
      // issue open and trigger duplicate recovery comments on the next green run.
      await octokit.rest.issues.update({
        owner,
        repo,
        issue_number: issue.number,
        state: 'closed',
        state_reason: 'completed',
      });

      if (!issue.locked) {
        const recoveryBody = renderRecoveryComment({
          marker,
          mttrMs: issueMttrMs,
          resolvedAt: nowIso,
          runUrl,
          shaVerification: report.shaVerification,
          previousConsecutiveFailures: issueMeta.consecutiveFailures ?? 1,
        });

        try {
          await octokit.rest.issues.createComment({
            owner,
            repo,
            issue_number: issue.number,
            body: recoveryBody,
          });
          commentsPosted += 1;
        } catch {
          // Best-effort comment after authoritative close; prevents duplicate comment storms.
        }
      }
    }

    return {
      action: 'resolved',
      issueNumber: existing.number,
      marker,
      label,
      mttrMs,
      commentsPosted,
    };
  }

  // Failing report -> compute deterministic signature
  const failedChecks = Array.isArray(report?.failedChecks)
    ? report.failedChecks
    : [];
  const signature = computeFailureSignature(failedChecks);

  if (!existing) {
    const title = isTest
      ? '[AIOps Test] Synthetic staging canary failure probe'
      : titlePrefix
        ? `${titlePrefix} ${safeEnv} telemetry threshold exceeded (${signature})`
        : `[Canary] ${safeEnv} smoke canary failing (${signature})`;

    const body = renderIncidentBody({
      marker,
      targetEnv: safeEnv,
      signature,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      consecutiveFailures: 1,
      shaVerification: report?.shaVerification,
      durationMs: report?.durationMs ?? 0,
      runUrl,
      failedChecks,
      forceFailure: isTest,
    });

    if (dryRun) {
      return {
        action: 'opened',
        dryRun: true,
        marker,
        label,
        signature,
        commentsPosted: 0,
      };
    }

    try {
      await octokit.rest.issues.createLabel({
        owner,
        repo,
        name: label,
        color: labelColor,
        description: labelDesc,
      });
    } catch (err) {
      if (err?.status !== 422) {
        throw err;
      }
    }

    const created = await octokit.rest.issues.create({
      owner,
      repo,
      title,
      body,
      labels: [label],
    });

    return {
      action: 'opened',
      issueNumber: created?.data?.number,
      marker,
      label,
      signature,
      commentsPosted: 0,
    };
  }

  // Existing open incident -> update in place; comment only if signature changed
  const prevMeta = parseIssueMeta(existing.body) ?? {};
  const firstSeenAt = prevMeta.firstSeenAt || nowIso;
  const consecutiveFailures = (Number(prevMeta.consecutiveFailures) || 0) + 1;
  const signatureChanged = prevMeta.signature !== signature;

  const updatedBody = renderIncidentBody({
    marker,
    targetEnv: safeEnv,
    signature,
    firstSeenAt,
    lastSeenAt: nowIso,
    consecutiveFailures,
    shaVerification: report?.shaVerification,
    durationMs: report?.durationMs ?? 0,
    runUrl,
    failedChecks,
    forceFailure: isTest,
  });

  if (dryRun) {
    return {
      action: 'updated',
      dryRun: true,
      issueNumber: existing.number,
      marker,
      label,
      signature,
      signatureChanged,
      commentsPosted: 0,
    };
  }

  await octokit.rest.issues.update({
    owner,
    repo,
    issue_number: existing.number,
    body: updatedBody,
  });

  let commentsPosted = 0;
  if (signatureChanged) {
    const safeChecks = sanitizeFailedChecks(failedChecks);
    const summaryLines = safeChecks
      .map(
        c =>
          `- \`${sanitizeCodeToken(c.name, 80)}\` (\`${sanitizeCodeToken(c.status, 24)}\`): ${sanitizeMarkdownCell(c.error || 'failed', 220)}`
      )
      .join('\n');

    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: existing.number,
      body: [
        `### Failure Signature Changed`,
        '',
        `- **Previous Signature:** \`${redactTelemetryText(prevMeta.signature || 'none', 40)}\``,
        `- **New Signature:** \`${signature}\``,
        `- **Observed At:** \`${nowIso}\``,
        `- **Consecutive Failures:** \`${consecutiveFailures}\``,
        ...(summaryLines ? ['', summaryLines] : []),
      ].join('\n'),
    });
    commentsPosted = 1;
  }

  return {
    action: 'updated',
    issueNumber: existing.number,
    marker,
    label,
    signature,
    signatureChanged,
    commentsPosted,
  };
}
