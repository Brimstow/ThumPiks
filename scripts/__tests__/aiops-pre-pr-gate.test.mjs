/**
 * PR #29 — AIOps Pre-PR Gate Tests (Red Phase)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateGitRef,
  parseArgs,
  parseQodoReviewOutput,
  runGate,
} from '../aiops-pre-pr-gate.mjs';

describe('validateGitRef & parseArgs', () => {
  it('rejects unsafe git ref names with invalid status / exit code 2', async () => {
    for (const badRef of ['--exec=id', 'staging; rm -rf /', '../main', '']) {
      assert.equal(validateGitRef(badRef), false, `Should reject ${badRef}`);
      const res = await runGate({
        argv: ['--target', badRef],
        runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
        cwd: 'B:\\tmp\\thumpiks-main',
      });
      assert.equal(res.exitCode, 2, `Expected exitCode 2 for ${badRef}`);
    }

    assert.equal(validateGitRef('staging'), true);
    assert.equal(validateGitRef('origin/main'), true);
    assert.equal(validateGitRef('feat/pr29-aiops-foundation'), true);

    const parsed = parseArgs(['--target', 'staging', '--strict-audit', '--strict-qodo']);
    assert.equal(parsed.target, 'staging');
    assert.equal(parsed.strictAudit, true);
    assert.equal(parsed.strictQodo, true);
  });
});

describe('runGate', () => {
  it('returns exit 0 and status pass when all steps pass and always sets shell: false', async () => {
    const invocations = [];
    const runCommand = async (cmd, args, opts) => {
      invocations.push({ cmd, args, opts });
      if (args.includes('audit')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { critical: 0, high: 0 } },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const res = await runGate({
      argv: ['--target', 'staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.report.status, 'pass');
    assert.ok(Array.isArray(res.report.steps));
    assert.ok(res.report.steps.length > 0);
    for (const inv of invocations) {
      assert.equal(inv.opts?.shell, false, `shell must be false for ${inv.cmd}`);
    }
  });

  it('returns exit 1 and status fail when a blocking step fails', async () => {
    const runCommand = async (cmd, args) => {
      if (args.includes('tsc') || args.includes('build')) {
        return { code: 1, stdout: '', stderr: 'TS error' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const res = await runGate({
      argv: ['--target', 'staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });

    assert.equal(res.exitCode, 1);
    assert.equal(res.report.status, 'fail');
  });

  it('treats npm_audit_prod critical>0 as warn (exit 0) by default and fail (exit 1) with --strict-audit', async () => {
    const auditPayload = JSON.stringify({
      metadata: { vulnerabilities: { critical: 1, high: 2 } },
    });
    const runCommand = async (_cmd, args) => {
      if (args.includes('audit')) {
        return { code: 1, stdout: auditPayload, stderr: '' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const advisory = await runGate({
      argv: ['--target', 'staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(advisory.exitCode, 0);
    const auditStep = advisory.report.steps.find(s => s.name === 'npm_audit_prod');
    assert.ok(auditStep);
    assert.equal(auditStep.status, 'warn');

    const strict = await runGate({
      argv: ['--target', 'staging', '--strict-audit'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(strict.exitCode, 1);
    assert.equal(strict.report.status, 'fail');
    const strictStep = strict.report.steps.find(s => s.name === 'npm_audit_prod');
    assert.ok(strictStep);
    assert.equal(strictStep.status, 'fail');
  });

  it('marks npm_audit_prod with critical=0 and high>0 as warn rather than pass', async () => {
    const runCommand = async (_cmd, args) => {
      if (args.includes('audit')) {
        return {
          code: 1,
          stdout: JSON.stringify({ metadata: { vulnerabilities: { critical: 0, high: 3 } } }),
          stderr: '',
        };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const res = await runGate({
      argv: ['--target', 'staging', '--skip-qodo'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(res.exitCode, 0);
    const step = res.report.steps.find(s => s.name === 'npm_audit_prod');
    assert.equal(step.status, 'warn');
    assert.equal(step.detail, 'critical=0, high=3');
  });

  it('treats empty stdout or npm audit error JSON as warn (fail under --strict-audit) rather than pass', async () => {
    for (const badStdout of ['', '{}', JSON.stringify({ error: { code: 'ENOTFOUND' } })]) {
      const runCommand = async (_cmd, args) => {
        if (args.includes('audit')) {
          return { code: 1, stdout: badStdout, stderr: 'network error' };
        }
        return { code: 0, stdout: 'ok', stderr: '' };
      };

      const adv = await runGate({
        argv: ['--target', 'staging', '--skip-qodo'],
        runCommand,
        cwd: 'B:\\tmp\\thumpiks-main',
      });
      assert.equal(adv.report.steps.find(s => s.name === 'npm_audit_prod').status, 'warn');

      const strict = await runGate({
        argv: ['--target', 'staging', '--strict-audit', '--skip-qodo'],
        runCommand,
        cwd: 'B:\\tmp\\thumpiks-main',
      });
      assert.equal(strict.exitCode, 1);
      assert.equal(strict.report.steps.find(s => s.name === 'npm_audit_prod').status, 'fail');
    }
  });

  it('passes validated --target to qodo review', async () => {
    const invocations = [];
    const runCommand = async (cmd, args) => {
      invocations.push({ cmd, args });
      if (args.includes('audit')) {
        return {
          code: 0,
          stdout: JSON.stringify({ metadata: { vulnerabilities: { critical: 0, high: 0 } } }),
          stderr: '',
        };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const res = await runGate({
      argv: ['--target', 'origin/staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(res.exitCode, 0);
    const qodoCall = invocations.find(i => String(i.cmd).toLowerCase().includes('qodo'));
    assert.ok(qodoCall);
    assert.deepEqual(qodoCall.args, ['review', '--target', 'origin/staging', '--json']);
  });

  it('fails gate on open action_required Qodo finding even when qodo exits 0', async () => {
    const qodoPayload = JSON.stringify({
      findings: [
        {
          id: 'f-block',
          title: 'Missing null guard',
          action_level: 'action_required',
          attribution_status: 'pending',
          location: { file_path: 'thumpiks/src/a.ts', start_line: 42 },
        },
        {
          id: 'f-closed',
          title: 'Already fixed',
          action_level: 'action_required',
          attribution_status: 'implemented',
        },
      ],
    });
    const runCommand = async (cmd, args) => {
      if (args.includes('audit')) {
        return {
          code: 0,
          stdout: JSON.stringify({ metadata: { vulnerabilities: { critical: 0, high: 0 } } }),
          stderr: '',
        };
      }
      if (String(cmd).toLowerCase().includes('qodo')) {
        return { code: 0, stdout: qodoPayload, stderr: '' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const res = await runGate({
      argv: ['--target', 'staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(res.exitCode, 1);
    const step = res.report.steps.find(s => s.name === 'qodo_review');
    assert.equal(step.status, 'fail');
    assert.match(step.detail, /action_required=1/);
    assert.match(step.detail, /Missing null guard/);
  });

  it('warns on remediation_recommended findings by default, fails under --strict-qodo, and handles finding_state buckets', async () => {
    const qodoPayload = JSON.stringify({
      findings: [
        {
          id: 'f-rec',
          title: 'Unchecked fallback',
          action_level: 'remediation_recommended',
          attribution_status: 'pending',
          location: { file_path: 'thumpiks/src/b.ts', start_line: 10 },
        },
        {
          id: 'f-res',
          title: 'Resolved item',
          action_level: 'action_required',
          attribution_status: 'pending',
        },
      ],
      finding_state: {
        introduced: ['f-rec'],
        still_open: [],
        resolved: ['f-res'],
        dismissed: [],
      },
    });
    const parsed = parseQodoReviewOutput(`log line\n${qodoPayload}\n`);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.blocking, 0);
    assert.equal(parsed.recommended, 1);

    const runCommand = async (cmd, args) => {
      if (args.includes('audit')) {
        return {
          code: 0,
          stdout: JSON.stringify({ metadata: { vulnerabilities: { critical: 0, high: 0 } } }),
          stderr: '',
        };
      }
      if (String(cmd).toLowerCase().includes('qodo')) {
        return { code: 0, stdout: qodoPayload, stderr: '' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const adv = await runGate({
      argv: ['--target', 'staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(adv.exitCode, 0);
    assert.equal(adv.report.steps.find(s => s.name === 'qodo_review').status, 'warn');

    const strict = await runGate({
      argv: ['--target', 'staging', '--strict-qodo'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(strict.exitCode, 1);
    assert.equal(strict.report.steps.find(s => s.name === 'qodo_review').status, 'fail');
  });

  it('passes when all Qodo findings are closed/dismissed', async () => {
    const qodoPayload = JSON.stringify({
      findings: [
        { id: 'f-1', title: 'Old', action_level: 'action_required', attribution_status: 'dismissed' },
        { id: 'f-2', title: 'Info', action_level: 'informational', attribution_status: 'pending' },
      ],
    });
    const parsed = parseQodoReviewOutput(qodoPayload);
    assert.equal(parsed.blocking, 0);
    assert.equal(parsed.recommended, 0);
    assert.equal(parsed.informational, 1);

    const bomParsed = parseQodoReviewOutput(`\uFEFF${qodoPayload}`);
    assert.equal(bomParsed.ok, true);
    assert.equal(bomParsed.informational, 1);
  });

  it('skips missing qodo binary (ENOENT) by default and fails with --strict-qodo', async () => {
    const runCommand = async cmd => {
      if (String(cmd).toLowerCase().includes('qodo')) {
        const err = new Error('spawn qodo ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const defaultRes = await runGate({
      argv: ['--target', 'staging'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(defaultRes.exitCode, 0);
    const qodoStep = defaultRes.report.steps.find(s =>
      s.name.toLowerCase().includes('qodo')
    );
    assert.ok(qodoStep);
    assert.equal(qodoStep.status, 'skip');

    const strictRes = await runGate({
      argv: ['--target', 'staging', '--strict-qodo'],
      runCommand,
      cwd: 'B:\\tmp\\thumpiks-main',
    });
    assert.equal(strictRes.exitCode, 1);
    assert.equal(strictRes.report.status, 'fail');
  });
});
