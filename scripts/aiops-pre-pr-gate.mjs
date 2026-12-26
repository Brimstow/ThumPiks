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
      steps.push({ name, status: evaluated.status, durationMs, detail: evaluated.detail });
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
      args: ['review', '--target', opts.target],
      stepCwd: cwd,
      optional: !opts.strictQodo,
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

function renderMarkdown(report) {
  const rows = report.steps
    .map(s => `| \`${s.name}\` | ${s.status.toUpperCase()} | ${s.durationMs}ms | ${s.detail || ''} |`)
    .join('\n');
  return [
    `## AIOps Pre-PR Gate: ${report.status.toUpperCase()}`,
    '',
    `- **Target:** \`${report.target}\``,
    '',
    '| Step | Status | Duration | Details |',
    '| --- | --- | --- | --- |',
    rows,
  ].join('\n');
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
