import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeApiOrigin,
  parseRetryAfterMs,
  validateVerificationUrl,
} from '../url.js';
import { preflightOutputPath, withFileLock, writeFileAtomic } from '../fs-atomic.js';
import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';

describe('url helpers', () => {
  it('normalizes HTTPS origins and strips trailing paths/default ports', () => {
    assert.equal(
      normalizeApiOrigin('https://API.Example.com:443/api/v1/'),
      'https://api.example.com'
    );
  });

  it('allows HTTP only for loopback hosts (localhost, 127.0.0.1, [::1])', () => {
    assert.equal(normalizeApiOrigin('http://localhost:8550/'), 'http://localhost:8550');
    assert.equal(normalizeApiOrigin('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
    assert.equal(normalizeApiOrigin('http://[::1]:8550'), 'http://[::1]:8550');

    assert.throws(
      () => normalizeApiOrigin('http://api.example.com'),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('rejects URLs with embedded credentials', () => {
    assert.throws(
      () => normalizeApiOrigin('https://user:pass@api.example.com'),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('validates verification URLs safely', () => {
    const ok = validateVerificationUrl(
      'https://thumpiks.com/cli/authorize?user_code=BCDF-GHJK'
    );
    assert.equal(ok, 'https://thumpiks.com/cli/authorize?user_code=BCDF-GHJK');

    assert.throws(
      () => validateVerificationUrl('http://evil.example.com/cli/authorize'),
      (err: unknown) => err instanceof CliError
    );
    assert.throws(
      () => validateVerificationUrl('https://thumpiks.com/cli\r\n&whoami'),
      (err: unknown) => err instanceof CliError
    );
    assert.throws(
      () => validateVerificationUrl('https://thumpiks.com/cli?x="' + 'a'.repeat(10)),
      (err: unknown) => err instanceof CliError
    );
    assert.throws(
      () =>
        validateVerificationUrl(
          'https://thumpiks.com/cli/authorize?user_code=BCDF-GHJK',
          'https://other.example.com'
        ),
      (err: unknown) => err instanceof CliError
    );
    assert.throws(
      () => validateVerificationUrl('https://thumpiks.com/' + 'a'.repeat(2100)),
      (err: unknown) => err instanceof CliError
    );
  });

  it('parses Retry-After integer seconds, HTTP-date, invalid, and clamps ceiling', () => {
    const now = Date.parse('2026-12-27T00:00:00Z');
    assert.equal(parseRetryAfterMs('12', now), 12_000);
    assert.equal(parseRetryAfterMs('999', now), 60_000);
    assert.equal(parseRetryAfterMs('0', now), 0);
    assert.equal(parseRetryAfterMs('Sun, 27 Dec 2026 00:00:15 GMT', now), 15_000);
    assert.equal(parseRetryAfterMs('-5', now), undefined);
    assert.equal(parseRetryAfterMs('not-a-date', now), undefined);
    assert.equal(parseRetryAfterMs(null, now), undefined);
  });
});

describe('fs-atomic helpers', () => {
  it('writes and replaces files atomically without leaving temp files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-atomic-'));
    try {
      const target = path.join(dir, 'out.json');
      await writeFileAtomic(target, '{"v":1}', { mode: 0o600 });
      assert.equal(await fs.readFile(target, 'utf8'), '{"v":1}');

      await writeFileAtomic(target, '{"v":2}', { mode: 0o600 });
      assert.equal(await fs.readFile(target, 'utf8'), '{"v":2}');

      const entries = await fs.readdir(dir);
      assert.deepEqual(entries, ['out.json']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preflights file and directory outputs and rejects invalid Win32 reserved names', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-preflight-'));
    try {
      const filePath = path.join(dir, 'existing.png');
      await fs.writeFile(filePath, 'png');

      await assert.rejects(
        () => preflightOutputPath(filePath, 'dir'),
        (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
      );

      await assert.rejects(
        () => preflightOutputPath(dir, 'file'),
        (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
      );

      for (const reserved of ['CON', 'NUL.png', 'COM1.txt', 'LPT9']) {
        await assert.rejects(
          () => preflightOutputPath(path.join(dir, reserved), 'file'),
          (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
        );
      }

      const validFile = await preflightOutputPath(path.join(dir, 'nested', 'thumb.png'), 'file');
      assert.equal(path.basename(validFile), 'thumb.png');

      const validDir = await preflightOutputPath(path.join(dir, 'out-dir'), 'dir');
      const stat = await fs.stat(validDir);
      assert.equal(stat.isDirectory(), true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reclaims dead-PID locks, preserves live-PID locks >30s old, and verifies token before unlock', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-lock-'));
    try {
      const lockPath = path.join(dir, 'creds.json.lock');
      // Dead PID lock should be reclaimed cleanly
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          pid: 99_999_999,
          token: 'dead-token',
          host: os.hostname(),
          createdAt: Date.now() - 120_000,
        })
      );
      let ran = false;
      await withFileLock(lockPath, async () => {
        ran = true;
      });
      assert.equal(ran, true);

      // Token mismatch on release must NOT unlink a newer owner's lockfile
      await withFileLock(lockPath, async () => {
        await fs.writeFile(
          lockPath,
          JSON.stringify({
            pid: process.pid,
            token: 'other-owner-token',
            host: os.hostname(),
            createdAt: Date.now(),
          })
        );
      });
      const preserved = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      assert.equal(preserved.token, 'other-owner-token');

      // Backdate mtime > 30s on an ALIVE PID lock; withFileLock must NOT steal it
      const oldTime = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, oldTime, oldTime);
      await assert.rejects(
        () => withFileLock(lockPath, async () => {}),
        (err: unknown) => err instanceof CliError && err.code === 'CREDENTIALS_LOCK_TIMEOUT'
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
