#!/usr/bin/env node
/**
 * AIOps Pre-PR Gate (Zero-dep Node 22 ESM)
 *
 * Cross-platform Windows & Linux local verification gate before opening a PR.
 * Always executes subprocesses with shell: false and windowsHide: true.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GIT_REF_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * Validates a git ref/branch name strictly to block argument injection and traversal.
 */
export function validateGitRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 200) {
    return false;
  }
  if (!GIT_REF_RE.test(ref)) {
    return false;
  }
  if (ref.startsWith('-') || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
    return false;
  }
  if (ref.includes('//') || ref.endsWith('.lock')) {
    return false;
  }
  return true;
}

export function parseArgs(argv = []) {
  const opts = {
    target: 'staging',
    fast: false,
    json: false,
    markdown: false,
    skipQodo: false,
    strictQodo: false,
    strictAudit: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--target':
        opts.target = argv[++i] ?? '';
        break;
      case '--fast':
        opts.fast = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--markdown':
        opts.markdown = true;
        break;
      case '--skip-qodo':
        opts.skipQodo = true;
        break;
      case '--strict-qodo':
        opts.strictQodo = true;
        break;
      case '--strict-audit':
        opts.strictAudit = true;
        break;
      default:
        break;
    }
  }

  return opts;
}

function resolveNpmInvocation(npmArgs) {
  const envExec = process.env.npm_execpath;
  if (envExec && envExec.endsWith('.js') && fs.existsSync(envExec)) {
    return { cmd: process.execPath, args: [envExec, ...npmArgs] };
  }
  const siblingCli = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js'
  );
  if (fs.existsSync(siblingCli)) {
    return { cmd: process.execPath, args: [siblingCli, ...npmArgs] };
  }
  return { cmd: 'npm', args: npmArgs };
}

function defaultRunCommand(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: opts.env ?? process.env,
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr += String(chunk);
    });

    child.once('error', reject);
    child.once('close', code => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function resolveQodoInvocation() {
  const candidates = [];
  if (process.env.QODO_HOME) {
    candidates.push(path.join(process.env.QODO_HOME, 'bin', 'qodo.exe'));
  }
  if (process.env.USERPROFILE) {
    candidates.push(path.join(process.env.USERPROFILE, '.qodo', 'bin', 'qodo.exe'));
  }
  if (process.env.HOME) {
    candidates.push(path.join(process.env.HOME, '.qodo', 'bin', 'qodo'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'qodo';
}

const CLOSED_QODO_STATUSES = new Set([
  'implemented',
  'full_implementation',
  'dismissed',
  'detected_after_merge',
  'outdated',
]);

function extractJsonObject(stdout) {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // Fall through to line-by-line scan for mixed log + JSON stdout
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(/^\uFEFF/, '').trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if ('findings' in parsed || 'finding_state' in parsed) {
          return parsed;
        }
      }
    } catch {
      // continue scanning
    }
  }
  return null;
}

/**
 * Parses `qodo review --json` stdout and tallies open findings by action_level.
 * Supports both flat `findings[]` and `finding_state.{introduced,still_open}` shapes.
 */
export function parseQodoReviewOutput(stdout) {
  const payload = extractJsonObject(stdout);
  if (!payload) {
    return {
      ok: false,
      blocking: 0,
      recommended: 0,
      informational: 0,
      previews: [],
      findings: [],
    };
  }
  if (!Array.isArray(payload.findings) && !payload.finding_state) {
    return {
      ok: false,
      blocking: 0,
      recommended: 0,
      informational: 0,
      previews: [],
      findings: [],
    };
  }

  const state =
    payload.finding_state && typeof payload.finding_state === 'object'
      ? payload.finding_state
      : null;

  const closedIds = new Set();
  for (const bucketName of ['resolved', 'dismissed']) {
    const bucket = state?.[bucketName];
    if (!Array.isArray(bucket)) continue;
    for (const item of bucket) {
      if (typeof item === 'string') closedIds.add(item);
      else if (item && typeof item === 'object' && typeof item.id === 'string') {
        closedIds.add(item.id);
      }
    }
  }

  const byId = new Map();
  const candidates = [];
  if (Array.isArray(payload.findings)) {
    for (const f of payload.findings) {
      if (!f || typeof f !== 'object') continue;
      if (typeof f.id === 'string') byId.set(f.id, f);
      candidates.push(f);
    }
  }

  let openList = candidates;
  if (state && (Array.isArray(state.introduced) || Array.isArray(state.still_open))) {
    const seen = new Set();
    openList = [];
    for (const bucketName of ['introduced', 'still_open']) {
      const bucket = state[bucketName];
      if (!Array.isArray(bucket)) continue;
      for (const item of bucket) {
        const obj =
          typeof item === 'string'
            ? byId.get(item)
            : item && typeof item === 'object'
              ? item
              : null;
        if (!obj) continue;
        const key = typeof obj.id === 'string' ? obj.id : JSON.stringify(obj);
        if (seen.has(key)) continue;
        seen.add(key);
        openList.push(obj);
      }
    }
  }

  let blocking = 0;
  let recommended = 0;
  let informational = 0;
  const previews = [];
  const findings = [];

  for (const f of openList) {
    if (typeof f.id === 'string' && closedIds.has(f.id)) continue;
    const attr =
      typeof f.attribution_status === 'string'
        ? f.attribution_status.trim().toLowerCase()
        : '';
    if (attr && CLOSED_QODO_STATUSES.has(attr)) continue;

    const level =
      typeof f.action_level === 'string'
        ? f.action_level.trim().toLowerCase()
        : 'informational';

    if (level === 'action_required') blocking += 1;
    else if (level === 'remediation_recommended') recommended += 1;
    else informational += 1;

    const title =
      typeof f.title === 'string' && f.title.trim()
        ? f.title.trim()
        : 'Untitled finding';
    const location =
      f.location && typeof f.location === 'object'
        ? {
            file_path:
              typeof f.location.file_path === 'string'
                ? f.location.file_path
                : null,
            start_line:
              typeof f.location.start_line === 'number'
                ? f.location.start_line
                : null,
            end_line:
              typeof f.location.end_line === 'number'
                ? f.location.end_line
                : null,
          }
        : null;
    const citations = Array.isArray(f.evidence?.citations)
      ? f.evidence.citations
          .map(c => (c && typeof c.source === 'string' ? c.source : null))
          .filter(Boolean)
      : [];

    findings.push({
      id: typeof f.id === 'string' ? f.id : null,
      action_level: level,
      category: typeof f.category === 'string' ? f.category : null,
      title,
      description:
        typeof f.description === 'string' ? f.description.trim() : '',
      location,
      citations,
    });

    if (
      previews.length < 10 &&
      (level === 'action_required' || level === 'remediation_recommended')
    ) {
      const loc = location?.file_path
        ? ` (${location.file_path}${location.start_line ? `:${location.start_line}` : ''})`
        : '';
      previews.push(`[${level}] ${title}${loc}`);
    }
  }

  return { ok: true, blocking, recommended, informational, previews, findings };
}

function parseAuditCriticalCount(stdout) {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    return { ok: false, critical: 0, high: 0 };
  }
  try {
    const parsed = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || parsed.error) {
      return { ok: false, critical: 0, high: 0 };
    }
    const vulns = parsed?.metadata?.vulnerabilities;
    if (!vulns || typeof vulns !== 'object' || Array.isArray(vulns)) {
      return { ok: false, critical: 0, high: 0 };
    }
    return {
      ok: true,
      critical: Number(vulns.critical) || 0,
      high: Number(vulns.high) || 0,
    };
  } catch {
    return { ok: false, critical: 0, high: 0 };
  }
}

/**
 * Executes the pre-PR gate pipeline using an injectable runCommand adapter.
 */
export async function runGate({
  argv = [],
  runCommand = defaultRunCommand,
  cwd = process.cwd(),
} = {}) {
  const opts = parseArgs(argv);
  if (!validateGitRef(opts.target)) {
    return {
      exitCode: 2,
      report: {
        status: 'invalid',
        target: opts.target,
        error: `Invalid git ref: ${String(opts.target).slice(0, 80)}`,
        steps: [],
      },
    };
  }

  const backendDir = path.join(cwd, 'thumpiks');
  const steps = [];

  async function execStep({ name, cmd, args, stepCwd, optional = false, onResult }) {
    const start = Date.now();
    try {
      const result = await runCommand(cmd, args, {
        cwd: stepCwd,
        shell: false,
        windowsHide: true,
      });
      const durationMs = Date.now() - start;
      const evaluated = onResult
        ? onResult(result)
        : {
            status: result.code === 0 ? 'pass' : 'fail',
            detail: result.code === 0 ? 'ok' : (result.stderr || result.stdout || '').trim().slice(0, 240),
          };
      steps.push({
        name,
        status: evaluated.status,
        durationMs,
        detail: evaluated.detail,
        ...(Array.isArray(evaluated.findings) && evaluated.findings.length > 0
          ? { findings: evaluated.findings }
          : {}),
      });
    } catch (err) {
      const durationMs = Date.now() - start;
      if (optional && err?.code === 'ENOENT') {
        steps.push({ name, status: 'skip', durationMs, detail: `${cmd} not installed (ENOENT)` });
      } else {
        steps.push({
          name,
          status: 'fail',
          durationMs,
          detail: String(err?.message || err).slice(0, 240),
        });
      }
    }
  }

  const tscInv = resolveNpmInvocation(['exec', '--', 'tsc', '--noEmit']);
  await execStep({
    name: 'backend_tsc',
    cmd: tscInv.cmd,
    args: tscInv.args,
    stepCwd: backendDir,
  });

  if (!opts.fast) {
    const eslintInv = resolveNpmInvocation(['exec', '--', 'eslint', 'src/**/*.ts', '--quiet']);
    await execStep({
      name: 'backend_eslint',
      cmd: eslintInv.cmd,
      args: eslintInv.args,
      stepCwd: backendDir,
    });
  }

  const buildInv = resolveNpmInvocation(['run', 'build']);
  await execStep({
    name: 'backend_build',
    cmd: buildInv.cmd,
    args: buildInv.args,
    stepCwd: backendDir,
  });

  if (!opts.fast) {
    const testInv = resolveNpmInvocation(['run', 'test:ci']);
    await execStep({
      name: 'backend_tests',
      cmd: testInv.cmd,
      args: testInv.args,
      stepCwd: backendDir,
    });
  }

  const aiopsInv = resolveNpmInvocation(['run', 'test:aiops']);
  await execStep({
    name: 'aiops_tests',
    cmd: aiopsInv.cmd,
    args: aiopsInv.args,
    stepCwd: cwd,
  });

  const auditInv = resolveNpmInvocation(['audit', '--omit=dev', '--json']);
  await execStep({
    name: 'npm_audit_prod',
    cmd: auditInv.cmd,
    args: auditInv.args,
    stepCwd: backendDir,
    onResult: result => {
      const parsed = parseAuditCriticalCount(result.stdout);
      if (!parsed.ok) {
        return {
          status: opts.strictAudit ? 'fail' : 'warn',
          detail: 'Unable to parse npm audit JSON output',
        };
      }
      if (parsed.critical > 0) {
        return {
          status: opts.strictAudit ? 'fail' : 'warn',
          detail: `critical=${parsed.critical}, high=${parsed.high}`,
        };
      }
      if (parsed.high > 0) {
        return {
          status: 'warn',
          detail: `critical=0, high=${parsed.high}`,
        };
      }
      return {
        status: 'pass',
        detail: 'critical=0, high=0',
      };
    },
  });

  if (opts.skipQodo) {
    steps.push({ name: 'qodo_review', status: 'skip', durationMs: 0, detail: 'skipped via --skip-qodo' });
  } else {
    await execStep({
      name: 'qodo_review',
      cmd: resolveQodoInvocation(),
      args: ['review', '--target', opts.target, '--json'],
      stepCwd: cwd,
      optional: !opts.strictQodo,
      onResult: result => {
        if (result.code !== 0) {
          return {
            status: 'fail',
            detail: (result.stderr || result.stdout || '').trim().slice(0, 240),
          };
        }
        const parsed = parseQodoReviewOutput(result.stdout);
        if (!parsed.ok) {
          return { status: 'pass', detail: 'ok' };
        }
        const summary =
          parsed.previews.length > 0
            ? ` | ${parsed.previews.slice(0, 10).join('; ')}`
            : '';
        if (parsed.blocking > 0) {
          return {
            status: 'fail',
            detail: `action_required=${parsed.blocking}, remediation_recommended=${parsed.recommended}, informational=${parsed.informational}${summary}`,
            findings: parsed.findings,
          };
        }
        if (parsed.recommended > 0) {
          return {
            status: opts.strictQodo ? 'fail' : 'warn',
            detail: `action_required=0, remediation_recommended=${parsed.recommended}, informational=${parsed.informational}${summary}`,
            findings: parsed.findings,
          };
        }
        if (parsed.informational > 0) {
          return {
            status: 'pass',
            detail: `clean blocking (informational=${parsed.informational})`,
            findings: parsed.findings,
          };
        }
        return { status: 'pass', detail: 'clean (0 open findings)' };
      },
    });
  }

  const hasFailure = steps.some(s => s.status === 'fail');
  return {
    exitCode: hasFailure ? 1 : 0,
    report: {
      status: hasFailure ? 'fail' : 'pass',
      target: opts.target,
      steps,
    },
  };
}

function escapeMarkdownText(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\`*_[\]<>|#])/g, '\\$1')
    .trim();
}

export function renderMarkdown(report) {
  const rows = report.steps
    .map(
      s =>
        `| \`${s.name}\` | ${s.status.toUpperCase()} | ${s.durationMs}ms | ${escapeMarkdownText(s.detail || '')} |`
    )
    .join('\n');
  const lines = [
    `## AIOps Pre-PR Gate: ${report.status.toUpperCase()}`,
    '',
    `- **Target:** \`${escapeMarkdownText(report.target)}\``,
    '',
    '| Step | Status | Duration | Details |',
    '| --- | --- | --- | --- |',
    rows,
  ];
  const qodoStep = report.steps.find(s => s.name === 'qodo_review');
  if (Array.isArray(qodoStep?.findings) && qodoStep.findings.length > 0) {
    lines.push('', '### Qodo Findings', '');
    for (const f of qodoStep.findings) {
      const range =
        f.location?.start_line != null
          ? f.location.end_line != null &&
            f.location.end_line !== f.location.start_line
            ? `:${f.location.start_line}-${f.location.end_line}`
            : `:${f.location.start_line}`
          : '';
      const loc = f.location?.file_path
        ? ` (\`${escapeMarkdownText(f.location.file_path)}${range}\`)`
        : '';
      lines.push(
        `- **[${escapeMarkdownText(f.action_level)}]** ${escapeMarkdownText(f.title)}${loc}`
      );
      if (f.description) lines.push(`  - ${escapeMarkdownText(f.description)}`);
      if (Array.isArray(f.citations) && f.citations.length > 0) {
        lines.push(
          `  - Citations: ${f.citations.map(c => `\`${escapeMarkdownText(c)}\``).join(', ')}`
        );
      }
    }
  }
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  const { exitCode, report } = await runGate({ argv });

  if (opts.markdown) {
    process.stdout.write(`${renderMarkdown(report)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }

  process.exitCode = exitCode;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main().catch(err => {
    process.stderr.write(`${String(err?.message || err)}\n`);
    process.exitCode = 1;
  });
}
