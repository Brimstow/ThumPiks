import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EXIT_CODES } from '../constants.js';
import { redactSecrets } from '../errors.js';
import { runCli, type CliDeps } from '../index.js';
import { saveOriginCredential } from '../credentials.js';

function syntheticToken(tag: string, ch: string): string {
  return `tpk_${tag}_${ch.repeat(40)}`;
}

interface CaptureResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function execCli(
  argv: string[],
  overrides: Partial<CliDeps> = {}
): Promise<CaptureResult> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    env: {},
    platform: 'win32',
    isStdinTTY: false,
    isStderrTTY: false,
    isStdoutTTY: false,
    stdout: chunk => {
      stdout += chunk;
    },
    stderr: chunk => {
      stderr += chunk;
    },
    sleep: async () => {},
    openBrowser: () => false,
    ...overrides,
  });
  return { exitCode, stdout, stderr };
}

describe('HTTP guards, redaction, and CLI commands (local server)', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';
  let capturedAuthHeaders: Array<string | undefined> = [];
  let capturedBody: Record<string, unknown> | null = null;
  let capturedPostBody: Record<string, unknown> | null = null;
  const captured: { idemKey: string | undefined } = { idemKey: undefined };
  let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (
    _req,
    res
  ) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  };

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-cli-int-'));
    server = http.createServer((req, res) => {
      capturedAuthHeaders.push(req.headers.authorization);
      if (typeof req.headers['idempotency-key'] === 'string') {
        captured.idemKey = req.headers['idempotency-key'];
      }
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        if (chunks.length > 0 && req.headers['content-type']?.includes('json')) {
          try {
            capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            capturedPostBody = capturedBody;
          } catch {
            capturedBody = null;
          }
        } else {
          capturedBody = null;
        }
        handler(req, res);
      });
    });
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('redacts full tpk_ tokens and Bearer values while preserving 16-char keyPrefix', () => {
    const tok = syntheticToken('live', 'z');
    const prefix = tok.slice(0, 16);
    const out = redactSecrets(
      `prefix=${prefix} failed with Authorization: Bearer ${tok} and ${tok}`
    );
    assert.equal(out.includes(tok), false);
    assert.equal(out.includes(prefix), true);
    assert.match(out, /\[REDACTED\]/);
  });

  it('refuses 3xx redirects without leaking Authorization header', async () => {
    capturedAuthHeaders = [];
    const tok = syntheticToken('test', 'r');
    capturedPostBody = null;
    handler = (req, res) => {
      if (req.url === '/api/brand-kit') {
        res.writeHead(302, { Location: `${baseUrl}/evil` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ leaked: true }));
    };

    const res = await execCli(['brand-kits', 'list', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(res.exitCode, EXIT_CODES.ERROR);
    assert.equal(capturedAuthHeaders.length, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error.message, /redirect/i);
  });

  it('rejects non-JSON HTML responses (e.g. Netlify SPA or 504) clearly', async () => {
    const tok = syntheticToken('test', 'h');
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>SPA</body></html>');
    };

    const res = await execCli(['brand-kits', 'list', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(res.exitCode, EXIT_CODES.ERROR);
    const parsed = JSON.parse(res.stdout);
    assert.match(parsed.error.message, /THUMPIKS_API_URL|non-JSON/i);
  });

  it('completes auth login RFC 8628 flow with slow_down backoff and never prints raw token', async () => {
    const cfgDir = await fs.mkdtemp(path.join(tmpDir, 'login-ok-'));
    const minted = syntheticToken('test', 'm');
    let pollCount = 0;
    const sleeps: number[] = [];

    capturedPostBody = null;
    handler = (req, res) => {
      if (req.url === '/api/auth/device/authorize' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            device_code: 'd'.repeat(40),
            user_code: 'BCDF-GHJK',
            verification_uri: `${baseUrl}/cli/authorize`,
            verification_uri_complete: `${baseUrl}/cli/authorize?user_code=BCDF-GHJK`,
            expires_in: 600,
            interval: 5,
          })
        );
        return;
      }
      if (req.url === '/api/auth/device/token' && req.method === 'POST') {
        pollCount += 1;
        if (pollCount === 1) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'authorization_pending' }));
          return;
        }
        if (pollCount === 2) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'slow_down', interval: 10 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: minted,
            token_type: 'Bearer',
            apiKey: {
              id: 'k1',
              name: 'ThumPiks CLI',
              keyPrefix: minted.slice(0, 14),
              scopes: ['thumbnails:read'],
              expiresAt: null,
              createdAt: '2026-12-27T00:00:00Z',
            },
            user: { id: 'u1', email: 'dev@example.com' },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const res = await execCli(['auth', 'login', '--no-browser', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
      sleep: async ms => {
        sleeps.push(ms);
      },
    });
    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.stdout.includes(minted), false);
    assert.equal(res.stderr.includes(minted), false);
    assert.match(res.stderr, /BCDF-GHJK/);
    assert.deepEqual(sleeps, [5_000, 5_000, 10_000]);

    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.user.email, 'dev@example.com');
  });

  it('stops auth login cleanly on access_denied, expired_token, and key_limit_exceeded', async () => {
    for (const [errCode, expectedExit] of [
      ['access_denied', EXIT_CODES.AUTH],
      ['expired_token', EXIT_CODES.AUTH],
      ['key_limit_exceeded', EXIT_CODES.QUOTA],
    ] as const) {
      capturedPostBody = null;
    handler = (req, res) => {
        if (req.url === '/api/auth/device/authorize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              device_code: 'd'.repeat(40),
              user_code: 'BCDF-GHJK',
              verification_uri: `${baseUrl}/cli/authorize`,
              verification_uri_complete: `${baseUrl}/cli/authorize?user_code=BCDF-GHJK`,
              expires_in: 600,
              interval: 5,
            })
          );
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: errCode, error_description: errCode }));
      };

      const res = await execCli(['auth', 'login', '--no-browser', '--json'], {
        env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: tmpDir },
      });
      assert.equal(res.exitCode, expectedExit);
    }
  });

  it('returns RATE_LIMIT(5) with retryAfterSeconds when polling gets HTTP 429', async () => {
    handler = (req, res) => {
      if (req.url === '/api/auth/device/authorize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            device_code: 'd'.repeat(40),
            user_code: 'BCDF-GHJK',
            verification_uri: `${baseUrl}/cli/authorize`,
            verification_uri_complete: `${baseUrl}/cli/authorize?user_code=BCDF-GHJK`,
            expires_in: 600,
            interval: 5,
          })
        );
        return;
      }
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '22' });
      res.end(JSON.stringify({ error_description: 'Rate limited' }));
    };

    const res = await execCli(['auth', 'login', '--no-browser', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: tmpDir },
    });
    assert.equal(res.exitCode, EXIT_CODES.RATE_LIMIT);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, 'RATE_LIMITED');
    assert.equal(parsed.error.retryAfterSeconds, 22);
  });

  it('supports auth status (env/file/401, visible keyPrefix) and hardened auth logout', async () => {
    const cfgDir = await fs.mkdtemp(path.join(tmpDir, 'status-'));
    const tok = syntheticToken('test', 'k');
    const envTok = syntheticToken('test', 'e');
    const keyPrefix = tok.slice(0, 16);
    await saveOriginCredential(
      baseUrl,
      { token: tok, keyPrefix, createdAt: '2026-12-27T00:00:00Z' },
      { env: { THUMPIKS_CONFIG_DIR: cfgDir } }
    );

    let revokeStatus = 500;
    const revokeAuthHeaders: Array<string | undefined> = [];
    capturedPostBody = null;
    handler = (req, res) => {
      if (req.url === '/api/account/api-keys/whoami') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            authKind: 'api_key',
            user: { id: 'u1', email: 'me@example.com' },
            apiKey: { id: 'k1', name: 'CLI', keyPrefix, scopes: ['thumbnails:read'] },
          })
        );
        return;
      }
      if (req.url === '/api/account/api-keys/revoke-current' && req.method === 'POST') {
        revokeAuthHeaders.push(req.headers.authorization);
        res.writeHead(revokeStatus, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(revokeStatus === 200 ? { success: true, id: 'k1' } : { error: 'boom' })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const st = await execCli(['auth', 'status', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(st.exitCode, EXIT_CODES.OK);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.data.source, 'file');
    assert.equal(stJson.data.keyPrefix, keyPrefix);
    assert.equal(st.stdout.includes(tok), false);

    // Remote 500 keeps local credential so logout can be retried
    const failedLo = await execCli(['auth', 'logout', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(failedLo.exitCode, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(failedLo.stdout).error.code, 'LOGOUT_REVOKE_FAILED');
    const stillAuthed = await execCli(['auth', 'status', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(stillAuthed.exitCode, EXIT_CODES.OK);

    // --force removes local credential even when remote returns 500
    const forceLo = await execCli(['auth', 'logout', '--force', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(forceLo.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(forceLo.stdout).data.localRemoved, true);
    assert.equal(JSON.parse(forceLo.stdout).warnings.length, 1);

    // Even when THUMPIKS_API_KEY env var is set, logout revokes the STORED file token
    await saveOriginCredential(
      baseUrl,
      { token: tok, keyPrefix, createdAt: '2026-12-27T00:00:00Z' },
      { env: { THUMPIKS_CONFIG_DIR: cfgDir } }
    );
    revokeStatus = 200;
    revokeAuthHeaders.length = 0;
    const envLo = await execCli(['auth', 'logout', '--json'], {
      env: {
        THUMPIKS_API_URL: baseUrl,
        THUMPIKS_CONFIG_DIR: cfgDir,
        THUMPIKS_API_KEY: envTok,
      },
    });
    assert.equal(envLo.exitCode, EXIT_CODES.OK);
    assert.deepEqual(revokeAuthHeaders, [`Bearer ${tok}`]);
    assert.equal(JSON.parse(envLo.stdout).data.remoteRevoked, true);
    assert.match(JSON.parse(envLo.stdout).warnings[0], /THUMPIKS_API_KEY/);

    handler = (_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid API key' }));
    };
    const envSt = await execCli(['auth', 'status', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(envSt.exitCode, EXIT_CODES.AUTH);
  });

  it('generates variants with Idempotency-Key, downloads PNGs with --out, and warns on unknown idempotency', async () => {
    const outDir = path.join(tmpDir, 'gen-out');
    const tok = syntheticToken('test', 'g');
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    captured.idemKey = undefined;

    capturedPostBody = null;
    handler = (req, res) => {
      if (req.url === '/api/thumbnails/generate-variants' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'completed',
            projectId: 'p1',
            projectUrl: `${baseUrl}/projects/p1`,
            brandKitApplied: false,
            requested: 1,
            succeeded: 1,
            failed: 0,
            creditsCharged: 1,
            creditsRefunded: 0,
            idempotencyStatus: 'unknown',
            variants: [
              {
                id: 'v1',
                title: 'Variant 1',
                projectId: 'p1',
                imageUrl: 'https://cdn.example.com/v1.png',
                exportUrl: '/api/thumbnails/v1/export',
                studioPath: '/studio/v1',
                studioUrl: `${baseUrl}/studio/v1`,
              },
            ],
          })
        );
        return;
      }
      if (req.url === '/api/thumbnails/v1/export' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(pngBytes.length),
        });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const res = await execCli(
      ['generate', '--prompt', 'Test prompt', '--variants', '1', '--out', outDir, '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.ok(typeof captured.idemKey === 'string' || captured.idemKey !== undefined);
    const seenKey = String(captured.idemKey ?? '');
    assert.ok(seenKey.length >= 8);
    const getPostBody = (): Record<string, unknown> | null => capturedPostBody;
    assert.equal(getPostBody()?.prompt, 'Test prompt');

    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.warnings?.length, 1);
    assert.match(parsed.warnings[0], /idempotency/i);
    assert.ok(parsed.data.variants[0].localPath);
    const saved = await fs.readFile(parsed.data.variants[0].localPath);
    assert.deepEqual(saved, pngBytes);
  });

  it('maps 402 -> QUOTA(4), 429 -> RATE_LIMIT(5), and mid-POST failure -> INDETERMINATE(6)', async () => {
    const tok = syntheticToken('test', 'q');
    handler = (_req, res) => {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Insufficient credits', code: 'INSUFFICIENT_CREDITS' }));
    };
    const q = await execCli(['generate', '--prompt', 'Hi', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(q.exitCode, EXIT_CODES.QUOTA);

    handler = (_req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '15' });
      res.end(JSON.stringify({ error: 'Too many requests' }));
    };
    const rl = await execCli(['generate', '--prompt', 'Hi', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(rl.exitCode, EXIT_CODES.RATE_LIMIT);
    assert.equal(JSON.parse(rl.stdout).error.retryAfterSeconds, 15);

    const ind = await execCli(
      ['generate', '--prompt', 'Hi', '--idempotency-key', 'fixed-key-1', '--json'],
      {
        env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
        fetchImpl: async () => {
          throw new TypeError('socket hang up');
        },
      }
    );
    assert.equal(ind.exitCode, EXIT_CODES.INDETERMINATE);
    assert.equal(JSON.parse(ind.stdout).error.details.idempotencyKey, 'fixed-key-1');

    // HTTP 500 on idempotent POST returns INDETERMINATE(6), retryable: false, and prints key in human stderr
    handler = (_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal error' }));
    };
    const s500 = await execCli(
      ['generate', '--prompt', 'Hi', '--idempotency-key', 'fixed-key-500'],
      {
        env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
        isStdoutTTY: true,
      }
    );
    assert.equal(s500.exitCode, EXIT_CODES.INDETERMINATE);
    assert.match(s500.stderr, /fixed-key-500/);

    // PNG download failure after paid generation preserves variants + idempotencyKey + recovery warning
    const outDir = path.join(tmpDir, 'gen-partial-dl');
    handler = (req, res) => {
      if (req.url === '/api/thumbnails/generate-variants' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'completed',
            creditsCharged: 1,
            variants: [
              {
                id: 'v-dl-fail',
                exportUrl: '/api/thumbnails/v-dl-fail/export',
                studioUrl: `${baseUrl}/studio/v-dl-fail`,
              },
            ],
          })
        );
        return;
      }
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Storage hiccup' }));
    };
    const dlFail = await execCli(
      [
        'generate',
        '--prompt',
        'Paid batch',
        '--out',
        outDir,
        '--idempotency-key',
        'paid-key-99',
        '--json',
      ],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(dlFail.exitCode, EXIT_CODES.OK);
    const dlJson = JSON.parse(dlFail.stdout);
    assert.equal(dlJson.data.idempotencyKey, 'paid-key-99');
    assert.equal(dlJson.data.variants[0].studioUrl, `${baseUrl}/studio/v-dl-fail`);
    assert.ok(dlJson.data.variants[0].downloadError);
    assert.match(dlJson.warnings[0], /thumpiks export v-dl-fail/);
  });

  it('rejects non-PNG, oversized, and 0-byte export streams without overwriting existing file', async () => {
    const tok = syntheticToken('test', 'x');
    const outFile = path.join(tmpDir, 'export.png');
    const existingBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    await fs.writeFile(outFile, existingBytes);

    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>nope</html>');
    };
    const badType = await execCli(['export', 'v1', '--out', outFile, '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(badType.exitCode, EXIT_CODES.ERROR);

    handler = (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(30 * 1024 * 1024),
      });
      res.end();
    };
    const tooLarge = await execCli(['export', 'v1', '--out', outFile, '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(tooLarge.exitCode, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(tooLarge.stdout).error.code, 'IMAGE_TOO_LARGE');

    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '0' });
      res.end();
    };
    const emptyRes = await execCli(['export', 'v1', '--out', outFile, '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(emptyRes.exitCode, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(emptyRes.stdout).error.code, 'EMPTY_IMAGE_RESPONSE');
    assert.deepEqual(await fs.readFile(outFile), existingBytes);
  });

  it('calls projects list/get/create and editor-command with expected routes', async () => {
    const tok = syntheticToken('test', 'p');
    const seen: string[] = [];
    capturedPostBody = null;
    handler = (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    };

    assert.equal(
      (
        await execCli(['projects', 'list', '--page', '1', '--limit', '5', '--json'], {
          env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
        })
      ).exitCode,
      EXIT_CODES.OK
    );
    assert.equal(
      (
        await execCli(['projects', 'get', 'p-1', '--json'], {
          env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
        })
      ).exitCode,
      EXIT_CODES.OK
    );
    assert.equal(
      (
        await execCli(['projects', 'create', '--name', 'My Project', '--json'], {
          env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
        })
      ).exitCode,
      EXIT_CODES.OK
    );
    assert.equal(
      (
        await execCli(
          [
            'editor-command',
            '--prompt',
            'Center headline',
            '--context',
            '{"width":1280,"height":720,"layers":[]}',
            '--json',
          ],
          { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
        )
      ).exitCode,
      EXIT_CODES.OK
    );

    assert.deepEqual(seen, [
      'GET /api/projects?page=1&limit=5',
      'GET /api/projects/p-1',
      'POST /api/projects',
      'POST /api/editor-command',
    ]);
  });

  it('supports two-phase auth login --no-wait and --resume without leaking device_code', async () => {
    const cfgDir = await fs.mkdtemp(path.join(tmpDir, 'two-phase-'));
    const minted = syntheticToken('test', 't');
    const secretDeviceCode = 'secret-device-code-value-1234567890';
    let tokenStep: 'pending' | 'slow_down' | 'ok' = 'pending';

    handler = (req, res) => {
      if (req.url === '/api/auth/device/authorize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            device_code: secretDeviceCode,
            user_code: 'WXYZ-2345',
            verification_uri: `${baseUrl}/cli/authorize`,
            verification_uri_complete: `${baseUrl}/cli/authorize?user_code=WXYZ-2345`,
            expires_in: 600,
            interval: 5,
          })
        );
        return;
      }
      if (req.url === '/api/auth/device/token') {
        if (tokenStep === 'pending') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'authorization_pending' }));
          return;
        }
        if (tokenStep === 'slow_down') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'slow_down', interval: 10 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: minted,
            token_type: 'Bearer',
            apiKey: {
              id: 'k2',
              name: 'CLI',
              keyPrefix: minted.slice(0, 16),
              scopes: ['thumbnails:read'],
              expiresAt: null,
              createdAt: '2026-12-27T00:00:00Z',
            },
            user: { id: 'u2', email: 'agent@example.com' },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const startRes = await execCli(['auth', 'login', '--no-wait', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
      now: () => 1_000_000,
    });
    assert.equal(startRes.exitCode, EXIT_CODES.OK);
    assert.equal(startRes.stdout.includes(secretDeviceCode), false);
    assert.equal(startRes.stderr.includes(secretDeviceCode), false);
    const startJson = JSON.parse(startRes.stdout);
    assert.equal(startJson.data.status, 'action_required');
    assert.equal(startJson.data.userCode, 'WXYZ-2345');

    const pendingRes = await execCli(['auth', 'login', '--resume', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
      now: () => 1_006_000,
    });
    assert.equal(pendingRes.exitCode, EXIT_CODES.AUTH);
    assert.equal(JSON.parse(pendingRes.stdout).error.code, 'AUTHORIZATION_PENDING');

    tokenStep = 'slow_down';
    const slowRes = await execCli(['auth', 'login', '--resume', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
      now: () => 1_012_000,
    });
    assert.equal(slowRes.exitCode, EXIT_CODES.RATE_LIMIT);
    assert.equal(JSON.parse(slowRes.stdout).error.retryAfterSeconds, 10);

    tokenStep = 'ok';
    const okRes = await execCli(['auth', 'login', '--resume', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
      now: () => 1_025_000,
    });
    assert.equal(okRes.exitCode, EXIT_CODES.OK);
    assert.equal(okRes.stdout.includes(minted), false);
    assert.equal(JSON.parse(okRes.stdout).data.user.email, 'agent@example.com');
  });

  it('compensating-revokes minted token when local credential save fails', async () => {
    const fileAsDir = path.join(tmpDir, 'not-a-dir');
    await fs.writeFile(fileAsDir, 'block mkdir');
    const minted = syntheticToken('test', 'f');
    const revokeAuthHeaders: Array<string | undefined> = [];

    handler = (req, res) => {
      if (req.url === '/api/auth/device/authorize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            device_code: 'd'.repeat(40),
            user_code: 'BCDF-GHJK',
            verification_uri: `${baseUrl}/cli/authorize`,
            verification_uri_complete: `${baseUrl}/cli/authorize?user_code=BCDF-GHJK`,
            expires_in: 600,
            interval: 5,
          })
        );
        return;
      }
      if (req.url === '/api/auth/device/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: minted,
            token_type: 'Bearer',
            apiKey: {
              id: 'k3',
              name: 'CLI',
              keyPrefix: minted.slice(0, 16),
              scopes: ['thumbnails:read'],
              expiresAt: null,
              createdAt: '2026-12-27T00:00:00Z',
            },
            user: { id: 'u3', email: 'fail@example.com' },
          })
        );
        return;
      }
      if (req.url === '/api/account/api-keys/revoke-current') {
        revokeAuthHeaders.push(req.headers.authorization);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id: 'k3' }));
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const res = await execCli(['auth', 'login', '--no-browser', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: fileAsDir },
    });
    assert.equal(res.exitCode, EXIT_CODES.ERROR);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, 'CREDENTIALS_SAVE_FAILED');
    assert.equal(parsed.error.details.orphanKeyRevoked, true);
    assert.deepEqual(revokeAuthHeaders, [`Bearer ${minted}`]);
    assert.equal(res.stdout.includes(minted), false);
  });

  it('preserves a concurrent new login when auth logout runs', async () => {
    const cfgDir = await fs.mkdtemp(path.join(tmpDir, 'logout-race-'));
    const oldTok = syntheticToken('test', 'o');
    const newTok = syntheticToken('test', 'n');
    await saveOriginCredential(
      baseUrl,
      { token: oldTok, keyPrefix: oldTok.slice(0, 16), createdAt: '2026-12-27T00:00:00Z' },
      { env: { THUMPIKS_CONFIG_DIR: cfgDir } }
    );

    handler = (req, res) => {
      if (req.url === '/api/account/api-keys/revoke-current') {
        void saveOriginCredential(
          baseUrl,
          { token: newTok, keyPrefix: newTok.slice(0, 16), createdAt: '2026-12-27T00:01:00Z' },
          { env: { THUMPIKS_CONFIG_DIR: cfgDir } }
        ).then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        });
        return;
      }
      if (req.url === '/api/account/api-keys/whoami') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            authKind: 'api_key',
            user: { id: 'u1', email: 'new@example.com' },
            apiKey: { id: 'k-new', name: 'CLI', keyPrefix: newTok.slice(0, 16), scopes: [] },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const lo = await execCli(['auth', 'logout', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(lo.exitCode, EXIT_CODES.OK);
    const parsed = JSON.parse(lo.stdout);
    assert.equal(parsed.data.localRemoved, false);
    assert.match(parsed.warnings[0], /preserved the newer login/i);

    const st = await execCli(['auth', 'status', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(st.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(st.stdout).data.keyPrefix, newTok.slice(0, 16));
  });

  it('returns INDETERMINATE(6) with idempotencyKey on 302 redirect, 504 HTML, and truncated JSON for generate', async () => {
    const tok = syntheticToken('test', 'i');
    for (const [label, fn] of [
      [
        'redirect',
        (res: http.ServerResponse) => {
          res.writeHead(302, { Location: `${baseUrl}/other` });
          res.end();
        },
      ],
      [
        'html504',
        (res: http.ServerResponse) => {
          res.writeHead(504, { 'Content-Type': 'text/html' });
          res.end('<html>Gateway Timeout</html>');
        },
      ],
      [
        'badjson',
        (res: http.ServerResponse) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"truncated":');
        },
      ],
    ] as const) {
      handler = (_req, res) => fn(res);
      const r = await execCli(
        ['generate', '--prompt', 'Hi', '--idempotency-key', `idem-${label}`, '--json'],
        { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
      );
      assert.equal(r.exitCode, EXIT_CODES.INDETERMINATE);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.error.retryable, false);
      assert.equal(parsed.error.details.idempotencyKey, `idem-${label}`);
    }
  });

  it('sends layered=true by default, layered=false with --flat, encodes local --logo, and passes YouTube --inspire URL', async () => {
    const tok = syntheticToken('test', 'p');
    const logoPath = path.join(tmpDir, 'logo-test.png');
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    await fs.writeFile(logoPath, pngBytes);

    const seenPayloads: Array<Record<string, unknown>> = [];
    handler = (_req, res) => {
      if (capturedPostBody) {
        seenPayloads.push(capturedPostBody);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'completed',
          projectId: 'p1',
          variants: [{ id: 'v1', title: 'Bet 1', projectId: 'p1', studioPath: '/dashboard/editor/v1' }],
        })
      );
    };

    const layeredRes = await execCli(
      [
        'generate',
        '--prompt',
        'Layered test',
        '--logo',
        logoPath,
        '--inspire',
        'https://youtu.be/dQw4w9WgXcQ',
        '--json',
      ],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(layeredRes.exitCode, EXIT_CODES.OK);
    assert.equal(seenPayloads[0]?.layered, true);
    const assets = seenPayloads[0]?.assets as { logo?: string; inspire?: string };
    assert.equal(
      assets?.logo,
      `data:image/png;base64,${pngBytes.toString('base64')}`
    );
    assert.equal(assets?.inspire, 'https://youtu.be/dQw4w9WgXcQ');

    const flatRes = await execCli(
      ['generate', '--prompt', 'Flat test', '--flat', '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(flatRes.exitCode, EXIT_CODES.OK);
    assert.equal(seenPayloads[1]?.layered, false);
  });

  it('rejects combined CLI asset payload exceeding 8 MiB before sending POST', async () => {
    const tok = syntheticToken('test', 's');
    const face1 = path.join(tmpDir, 'face1.png');
    const face2 = path.join(tmpDir, 'face2.png');
    // Two 4 MiB files base64-encode to ~10.7 MiB > 8 MiB budget
    const bigBuf = Buffer.alloc(4 * 1024 * 1024, 0x42);
    await fs.writeFile(face1, bigBuf);
    await fs.writeFile(face2, bigBuf);

    let called = false;
    handler = (_req, res) => {
      called = true;
      res.writeHead(200);
      res.end('{}');
    };

    const res = await execCli(
      ['generate', '--prompt', 'Big assets', '--face', face1, '--face', face2, '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(res.exitCode, EXIT_CODES.USAGE);
    assert.equal(JSON.parse(res.stdout).error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(called, false);
  });

  it('hints configured origins on cross-origin auth status miss, silences generate stderr in --json mode, and runs edit + preview', async () => {
    const cfgDir = await fs.mkdtemp(path.join(tmpDir, 'xref-'));
    const otherOrigin = 'https://thumbnail-maker-studio-staging.up.railway.app';
    await saveOriginCredential(
      otherOrigin,
      {
        token: syntheticToken('stg', 'x'),
        keyPrefix: 'tpk_stg_xxxxxxxx',
        createdAt: '2026-12-27T00:00:00Z',
      },
      { env: { THUMPIKS_CONFIG_DIR: cfgDir } }
    );

    const st = await execCli(['auth', 'status', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_CONFIG_DIR: cfgDir },
    });
    assert.equal(st.exitCode, EXIT_CODES.AUTH);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.error.code, 'AUTH_REQUIRED');
    assert.deepEqual(stJson.error.details.configuredOrigins, [otherOrigin]);
    assert.match(stJson.error.message, /staging\.up\.railway\.app/);

    const tok = syntheticToken('test', 'z');
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    const editOut = path.join(tmpDir, 'edited.png');
    const mockOut = path.join(tmpDir, 'mock.png');

    handler = (req, res) => {
      if (req.url === '/api/thumbnails/generate-variants') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'completed',
            projectId: 'p1',
            variants: [{ id: 'v1', title: 'Bet', projectId: 'p1', studioPath: '/dashboard/editor/v1' }],
          })
        );
        return;
      }
      if (req.url === '/api/thumbnails/v1/surgical-edit') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'v1',
            scope: 'text',
            creditsCharged: 0,
            exportUrl: '/api/thumbnails/v1/export',
          })
        );
        return;
      }
      if (
        req.url?.startsWith('/api/thumbnails/v1/export') ||
        req.url?.startsWith('/api/thumbnails/v1/feed-mock')
      ) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const gen = await execCli(['generate', '--prompt', 'Quiet json', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(gen.exitCode, EXIT_CODES.OK);
    assert.equal(gen.stderr, '');

    captured.idemKey = undefined;
    const ed = await execCli(
      [
        'edit',
        'v1',
        '--scope',
        'text',
        '--text',
        'NEW HEAD',
        '--idempotency-key',
        'edit-key-cli-1',
        '--out',
        editOut,
        '--json',
      ],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(ed.exitCode, EXIT_CODES.OK);
    assert.equal(captured.idemKey, 'edit-key-cli-1');
    assert.equal(JSON.parse(ed.stdout).data.creditsCharged, 0);
    assert.equal(JSON.parse(ed.stdout).data.idempotencyKey, 'edit-key-cli-1');
    assert.equal(ed.stderr, '');

    // HTTP 504 HTML on edit returns INDETERMINATE(6) with the idempotencyKey
    handler = (_req, res) => {
      res.writeHead(504, { 'Content-Type': 'text/html' });
      res.end('<html>Gateway Timeout</html>');
    };
    const ed504 = await execCli(
      ['edit', 'v1', '--scope', 'bg', '--prompt', 'wall', '--idempotency-key', 'edit-504', '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(ed504.exitCode, EXIT_CODES.INDETERMINATE);
    assert.equal(JSON.parse(ed504.stdout).error.details.idempotencyKey, 'edit-504');

    // Restore mock handler for preview check
    handler = (req, res) => {
      if (req.url?.startsWith('/api/thumbnails/v1/feed-mock')) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const pv = await execCli(
      ['preview', 'v1', '--feed-mock', '--title', 'Demo', '--duration', '12:34', '--out', mockOut, '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(pv.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(pv.stdout).data.feedMock, true);
    assert.equal(pv.stderr, '');
  });

  it('surfaces plannerFallbackReason and server warnings on generate and edit', async () => {
    const tok = syntheticToken('test', 'wrn');
    handler = (req, res) => {
      if (req.url === '/api/thumbnails/generate-variants' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'completed',
            plannerFallback: true,
            plannerModel: 'openai/gpt-4.1-mini',
            plannerFallbackReason: 'http_400',
            warnings: ['Screenshot aspect ratio (3.00:1) exceeds 2.5:1'],
            creditsCharged: 1,
            variants: [],
          })
        );
        return;
      }
      if (req.url === '/api/thumbnails/v1/surgical-edit' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'v1',
            scope: 'screenshot',
            creditsCharged: 0,
            warnings: ['Screenshot aspect ratio (3.20:1) exceeds 2.5:1'],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const gen = await execCli(['generate', '--prompt', 'Warn test', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(gen.exitCode, EXIT_CODES.OK);
    const genJson = JSON.parse(gen.stdout);
    assert.match(genJson.warnings[0], /openai\/gpt-4\.1-mini/);
    assert.match(genJson.warnings[0], /http_400/);
    assert.match(genJson.warnings[1], /3\.00:1/);

    const ed = await execCli(
      ['edit', 'v1', '--scope', 'screenshot', '--remove', '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(ed.exitCode, EXIT_CODES.OK);
    const edJson = JSON.parse(ed.stdout);
    assert.match(edJson.warnings[0], /3\.20:1/);
    assert.match(edJson.data.warnings[0], /3\.20:1/);

    // Verify blank/non-string server warnings are filtered out and secrets redacted on generate too
    const fakeGh = ['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_');
    handler = (req, res) => {
      if (req.url === '/api/thumbnails/generate-variants' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'completed',
            creditsCharged: 1,
            warnings: ['', null, `Leaked ${fakeGh}`],
            variants: [],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };
    const genRed = await execCli(['generate', '--prompt', 'Redact test', '--json'], {
      env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok },
    });
    assert.equal(genRed.exitCode, EXIT_CODES.OK);
    const genRedJson = JSON.parse(genRed.stdout);
    assert.equal(genRedJson.warnings.length, 1);
    assert.equal(genRedJson.data.warnings.length, 1);
    assert.doesNotMatch(genRed.stdout, new RegExp(fakeGh));

    // Verify blank/non-string server warnings are filtered out and secrets redacted in both warnings & data.warnings
    const fakeSk = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234'].join('-');
    handler = (req, res) => {
      if (req.url === '/api/thumbnails/v1/surgical-edit' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'v1',
            scope: 'screenshot',
            creditsCharged: 0,
            warnings: ['   ', 42, `Upstream leaked ${fakeSk}`],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    };
    const edRed = await execCli(
      ['edit', 'v1', '--scope', 'screenshot', '--remove', '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(edRed.exitCode, EXIT_CODES.OK);
    const redJson = JSON.parse(edRed.stdout);
    assert.equal(redJson.warnings.length, 1);
    assert.equal(redJson.data.warnings.length, 1);
    assert.doesNotMatch(edRed.stdout, new RegExp(fakeSk));
    assert.match(redJson.warnings[0], /\[REDACTED\]/);

    // Verify edit PNG download failure appends to top-level warnings without mutating data.warnings
    handler = (req, res) => {
      if (req.url === '/api/thumbnails/v1/surgical-edit' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'v1',
            scope: 'screenshot',
            creditsCharged: 0,
            warnings: ['Server warning'],
          })
        );
        return;
      }
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'export failed' }));
    };
    const edDlFail = await execCli(
      ['edit', 'v1', '--scope', 'screenshot', '--remove', '--out', path.join(tmpDir, 'dl-fail.png'), '--json'],
      { env: { THUMPIKS_API_URL: baseUrl, THUMPIKS_API_KEY: tok } }
    );
    assert.equal(edDlFail.exitCode, EXIT_CODES.OK);
    const dlFailJson = JSON.parse(edDlFail.stdout);
    assert.equal(dlFailJson.warnings.length, 2);
    assert.equal(dlFailJson.data.warnings.length, 1);
  });
});
