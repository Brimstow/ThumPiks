import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HELP_TEXT, parseCliArgs } from '../args.js';
import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';
import { runCli, type CliDeps } from '../index.js';
import {
  VALID_ASSET_TYPES,
  runAssetsList,
  type CliAssetType,
} from '../commands/assets.js';
import { ThumPiksHttpClient } from '../http.js';
import { createOutputWriter } from '../output.js';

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

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('parseCliArgs: assets list', () => {
  it('parses `assets list` with and without --type', () => {
    const plain = parseCliArgs(['assets', 'list']);
    assert.equal(plain.kind, 'command');
    assert.equal(plain.command, 'assets list');
    if (plain.kind === 'command' && plain.command === 'assets list') {
      assert.equal(plain.options.type, undefined);
    }

    for (const t of VALID_ASSET_TYPES) {
      const typed = parseCliArgs(['assets', 'list', '--type', t, '--json']);
      assert.equal(typed.kind, 'command');
      assert.equal(typed.command, 'assets list');
      assert.equal(typed.global.json, true);
      if (typed.kind === 'command' && typed.command === 'assets list') {
        assert.equal(typed.options.type, t);
      }
    }
  });

  it('rejects invalid --type, unknown assets subcommand, and stray positionals', () => {
    for (const argv of [
      ['assets', 'list', '--type', 'video'],
      ['assets', 'list', '--type', ''],
      ['assets'],
      ['assets', 'delete'],
      ['assets', 'list', 'extra-arg'],
    ]) {
      assert.throws(
        () => parseCliArgs(argv),
        (err: unknown) =>
          err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
      );
    }
  });

  it('documents assets list and saved-asset generate flags in HELP_TEXT', () => {
    assert.match(HELP_TEXT, /assets list/);
    assert.match(HELP_TEXT, /--face-asset/);
    assert.match(HELP_TEXT, /--brand-photo/);
    assert.match(HELP_TEXT, /--logo-asset/);
    assert.match(HELP_TEXT, /--screenshot-asset/);
  });
});

describe('parseCliArgs: generate saved-asset ID flags', () => {
  it('parses and deduplicates repeatable --face-asset and --brand-photo preserving order, plus --logo-asset and --screenshot-asset', () => {
    const parsed = parseCliArgs([
      'generate',
      '--prompt',
      'Saved asset test',
      '--face-asset',
      '  face-1  ',
      '--face-asset',
      'face-2',
      '--face-asset',
      'face-1',
      '--brand-photo',
      'bp-1',
      '--brand-photo',
      'bp-1',
      '--logo-asset',
      '  logo-9  ',
      '--screenshot-asset',
      'shot-4',
    ]);
    assert.equal(parsed.kind, 'command');
    assert.equal(parsed.command, 'generate');
    if (parsed.kind === 'command' && parsed.command === 'generate') {
      assert.deepEqual(parsed.options.faceAssets, ['face-1', 'face-2']);
      assert.deepEqual(parsed.options.brandPhotos, ['bp-1']);
      assert.equal(parsed.options.logoAsset, 'logo-9');
      assert.equal(parsed.options.screenshotAsset, 'shot-4');
    }
  });

  it('allows combined total of 3 face references across --face, --face-asset, and --brand-photo', () => {
    const parsed = parseCliArgs([
      'generate',
      '--prompt',
      'Three refs',
      '--face',
      'local.png',
      '--face-asset',
      'fa-1',
      '--brand-photo',
      'bp-1',
    ]);
    assert.equal(parsed.kind, 'command');
    if (parsed.kind === 'command' && parsed.command === 'generate') {
      assert.deepEqual(parsed.options.faces, ['local.png']);
      assert.deepEqual(parsed.options.faceAssets, ['fa-1']);
      assert.deepEqual(parsed.options.brandPhotos, ['bp-1']);
    }
  });

  it('rejects combined face references > 3 across --face, --face-asset, and --brand-photo with INVALID_ASSETS', () => {
    const overflowing: string[][] = [
      [
        'generate',
        '--prompt',
        'Over cap 1',
        '--face',
        'a.png',
        '--face',
        'b.png',
        '--face-asset',
        'fa-1',
        '--face-asset',
        'fa-2',
      ],
      [
        'generate',
        '--prompt',
        'Over cap 2',
        '--face',
        'a.png',
        '--face-asset',
        'fa-1',
        '--brand-photo',
        'bp-1',
        '--brand-photo',
        'bp-2',
      ],
      [
        'generate',
        '--prompt',
        'Over cap 3',
        '--face-asset',
        'fa-1',
        '--face-asset',
        'fa-2',
        '--face-asset',
        'fa-3',
        '--face-asset',
        'fa-4',
      ],
      [
        'generate',
        '--prompt',
        'Over cap 4',
        '--brand-photo',
        'bp-1',
        '--brand-photo',
        'bp-2',
        '--brand-photo',
        'bp-3',
        '--brand-photo',
        'bp-4',
      ],
    ];

    for (const argv of overflowing) {
      assert.throws(
        () => parseCliArgs(argv),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'INVALID_ASSETS' &&
          err.exitCode === EXIT_CODES.USAGE
      );
    }
  });

  it('rejects conflicting --logo + --logo-asset and --screenshot + --screenshot-asset', () => {
    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Conflict logo',
          '--logo',
          'logo.png',
          '--logo-asset',
          'logo-id-1',
        ]),
      (err: unknown) =>
        err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Conflict shot',
          '--screenshot',
          'shot.png',
          '--screenshot-asset',
          'shot-id-1',
        ]),
      (err: unknown) =>
        err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Empty logo conflict',
          '--logo',
          '',
          '--logo-asset',
          'logo-id-1',
        ]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ASSETS' &&
        err.exitCode === EXIT_CODES.USAGE
    );

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Empty screenshot conflict',
          '--screenshot',
          '',
          '--screenshot-asset',
          'shot-id-1',
        ]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ASSETS' &&
        err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('rejects flag-like IDs, control characters, embedded whitespace, and >20 raw repeated flags', () => {
    for (const argv of [
      ['generate', '--prompt', 'Flag-like 1', '--face-asset', '--foo'],
      ['generate', '--prompt', 'Flag-like 2', '--logo-asset', '-x'],
      ['generate', '--prompt', 'Flag-like 3', '--brand-photo', '-bad'],
      ['generate', '--prompt', 'Flag-like 4', '--screenshot-asset', '--bar'],
      ['generate', '--prompt', 'Ctrl 1', '--face-asset', 'id\u001b[31m1'],
      ['generate', '--prompt', 'Ctrl 2', '--logo-asset', 'id\nforged'],
      ['generate', '--prompt', 'Ctrl 3', '--brand-photo', 'id\u0000null'],
      ['generate', '--prompt', 'Ctrl 4', '--screenshot-asset', 'id\u007fdel'],
      ['generate', '--prompt', 'Space 1', '--face-asset', 'id with spaces'],
      ['generate', '--prompt', 'Space 2', '--logo-asset', 'id\twith\ttab'],
    ]) {
      assert.throws(
        () => parseCliArgs(argv),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'INVALID_ASSETS' &&
          err.exitCode === EXIT_CODES.USAGE
      );
    }

    // 21 repeated identical --face-asset flags should fail BEFORE deduplication
    const manyFaceAssets = ['generate', '--prompt', 'Many repeated'];
    for (let i = 0; i < 21; i += 1) {
      manyFaceAssets.push('--face-asset', 'same-id');
    }
    assert.throws(
      () => parseCliArgs(manyFaceAssets),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ASSETS' &&
        err.exitCode === EXIT_CODES.USAGE
    );

    const manyBrandPhotos = ['generate', '--prompt', 'Many brand photos'];
    for (let i = 0; i < 21; i += 1) {
      manyBrandPhotos.push('--brand-photo', 'same-bp');
    }
    assert.throws(
      () => parseCliArgs(manyBrandPhotos),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ASSETS' &&
        err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('rejects --logo-asset and --screenshot-asset when --flat is passed', () => {
    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Flat logo asset',
          '--flat',
          '--logo-asset',
          'logo-1',
        ]),
      (err: unknown) =>
        err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Flat screenshot asset',
          '--flat',
          '--screenshot-asset',
          'shot-1',
        ]),
      (err: unknown) =>
        err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('rejects blank and >128-char asset IDs while accepting 128-char IDs', () => {
    const exact128 = 'a'.repeat(128);
    const over128 = 'a'.repeat(129);

    const ok = parseCliArgs([
      'generate',
      '--prompt',
      'Max len',
      '--face-asset',
      exact128,
      '--logo-asset',
      exact128,
    ]);
    assert.equal(ok.kind, 'command');

    for (const flag of [
      '--face-asset',
      '--brand-photo',
      '--logo-asset',
      '--screenshot-asset',
    ]) {
      for (const badVal of ['', '   ', over128]) {
        assert.throws(
          () => parseCliArgs(['generate', '--prompt', 'Bad id', flag, badVal]),
          (err: unknown) =>
            err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
        );
      }
    }
  });
});

describe('runAssetsList command', () => {
  it('emits JSON envelope with assets and count, forwarding optional --type query', async () => {
    const seenUrls: string[] = [];
    const sampleAssets = [
      {
        id: 'asset-face-1',
        type: 'face',
        name: 'Studio Portrait',
        width: 1024,
        height: 1024,
      },
      {
        id: 'asset-face-2',
        type: 'face',
        name: null,
      },
    ];

    const fetchImpl: typeof fetch = async input => {
      seenUrls.push(String(input));
      return makeJsonResponse({ assets: sampleAssets });
    };

    const res = await execCli(['assets', 'list', '--type', 'face', '--json'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'a'),
      },
      fetchImpl,
    });

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.deepEqual(seenUrls, ['https://api.example.com/api/user-assets?type=face']);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, 'assets list');
    assert.equal(envelope.data.count, 2);
    assert.deepEqual(envelope.data.assets, sampleAssets);
  });

  it('prints human-readable rows with (untitled) fallback and optional dimensions, and handles empty list', async () => {
    const seenUrls: string[] = [];
    let currentAssets: Array<Record<string, unknown>> = [
      {
        id: 'asset-1',
        type: 'face',
        name: 'Alex Headshot',
        width: 800,
        height: 600,
      },
      {
        id: 'asset-2',
        type: 'logo',
        name: '',
      },
    ];

    const fetchImpl: typeof fetch = async input => {
      seenUrls.push(String(input));
      return makeJsonResponse({ assets: currentAssets });
    };

    const populated = await execCli(['assets', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'b'),
      },
      isStdoutTTY: true,
      fetchImpl,
    });

    assert.equal(populated.exitCode, EXIT_CODES.OK);
    assert.deepEqual(seenUrls, ['https://api.example.com/api/user-assets']);
    assert.match(populated.stdout, /asset-1.*\[face\].*Alex Headshot.*\(800x600\)/);
    assert.match(populated.stdout, /asset-2.*\[logo\].*\(untitled\)/);

    currentAssets = [];
    const empty = await execCli(['assets', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'b'),
      },
      isStdoutTTY: true,
      fetchImpl,
    });
    assert.equal(empty.exitCode, EXIT_CODES.OK);
    assert.equal(empty.stdout, 'No saved assets found.\n');
  });

  it('works directly via runAssetsList with ThumPiksHttpClient and OutputWriter', async () => {
    let stdout = '';
    const client = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', 'c'),
      fetchImpl: async input => {
        assert.equal(
          String(input),
          'https://api.example.com/api/user-assets?type=logo'
        );
        return makeJsonResponse({ assets: [] });
      },
    });
    const output = createOutputWriter({
      jsonMode: true,
      quiet: false,
      stdout: chunk => {
        stdout += chunk;
      },
      stderr: () => {},
    });

    const type: CliAssetType = 'logo';
    const code = await runAssetsList(client, output, { type });
    assert.equal(code, EXIT_CODES.OK);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.data.count, 0);
    assert.deepEqual(parsed.data.assets, []);
  });

  it('strips ANSI CSI/OSC escape sequences and C0/C1 control characters from human output', async () => {
    const dirtyAssets = [
      {
        id: 'asset-\u001b[31mred\u001b[0m\nforged',
        type: 'face\u001b]0;pwned\u0007',
        name: '\u001b[2J\u001b[HHeadline\r\nFakeRow\t\u009b31mClean',
        width: 640,
        height: 480,
      },
      {
        id: 'asset-only-esc',
        type: 'logo',
        name: '\u001b[31m\n\t\u0000',
      },
    ];

    const res = await execCli(['assets', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'e'),
      },
      isStdoutTTY: true,
      fetchImpl: async () => makeJsonResponse({ assets: dirtyAssets }),
    });

    assert.equal(res.exitCode, EXIT_CODES.OK);
    // Zero escape or C0/C1 control chars other than the final/row linebreaks
    const lines = res.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(line), false);
    }
    assert.match(lines[0]!, /asset-red forged\s+\[face\]\s+Headline FakeRow Clean \(640x480\)/);
    assert.match(lines[1]!, /asset-only-esc\s+\[logo\]\s+\(untitled\)/);
  });

  it('rejects malformed GET /api/user-assets payloads with INVALID_RESPONSE and ignores non-finite dimensions', async () => {
    const malformedPayloads: unknown[] = [
      null,
      'not-an-object',
      ['array-root'],
      {},
      { assets: 'not-an-array' },
      { assets: [null] },
      { assets: [{ id: '', type: 'face' }] },
      { assets: [{ id: 'a1' }] },
      { assets: [{ type: 'face' }] },
      { assets: [{ id: 123, type: 'face' }] },
    ];

    for (const payload of malformedPayloads) {
      const res = await execCli(['assets', 'list', '--json'], {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'f'),
        },
        fetchImpl: async () => makeJsonResponse(payload),
      });
      assert.equal(res.exitCode, EXIT_CODES.ERROR);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, 'INVALID_RESPONSE');
    }

    // Non-finite width/height (e.g. direct call with NaN/Infinity) must not print (NaNxInfinity)
    let humanStdout = '';
    const client = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', 'g'),
      fetchImpl: async () => makeJsonResponse({ assets: [] }),
    });
    // Override requestJson cleanly via a stub client wrapper for Infinity/NaN runtime safety
    const stubClient = Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
      requestJson: async () => ({
        status: 200,
        headers: new Headers(),
        data: {
          assets: [
            {
              id: 'asset-nan',
              type: 'face',
              name: 'Bad Dims',
              width: Number.POSITIVE_INFINITY,
              height: Number.NaN,
            },
          ],
        },
      }),
    }) as ThumPiksHttpClient;
    const output = createOutputWriter({
      jsonMode: false,
      quiet: false,
      stdout: chunk => {
        humanStdout += chunk;
      },
      stderr: () => {},
    });
    const code = await runAssetsList(stubClient, output, {});
    assert.equal(code, EXIT_CODES.OK);
    assert.equal(humanStdout, 'asset-nan  [face]  Bad Dims\n');
  });

  it('maps HTTP 403 INSUFFICIENT_SCOPE from GET /api/user-assets to EXIT_CODES.AUTH', async () => {
    const res = await execCli(['assets', 'list', '--json'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'h'),
      },
      fetchImpl: async () =>
        makeJsonResponse(
          {
            error: 'API key does not have required scope',
            code: 'INSUFFICIENT_SCOPE',
            requiredScope: 'thumbnails:read',
          },
          403
        ),
    });

    assert.equal(res.exitCode, EXIT_CODES.AUTH);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, 'INSUFFICIENT_SCOPE');
    assert.equal(parsed.error.statusCode, 403);
  });

  it('escapes 8-bit C1 control characters (U+0080..U+009F) in --json stdout while preserving lossless JSON', async () => {
    const c1Name = 'evil\u009b2J\u009d0;title\u009cname';
    let stdout = '';
    const client = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', 'i'),
      fetchImpl: async () =>
        makeJsonResponse({
          assets: [
            {
              id: 'asset-c1',
              type: 'face',
              name: c1Name,
            },
          ],
        }),
    });
    const output = createOutputWriter({
      jsonMode: true,
      quiet: false,
      stdout: chunk => {
        stdout += chunk;
      },
      stderr: () => {},
    });

    const code = await runAssetsList(client, output, {});
    assert.equal(code, EXIT_CODES.OK);
    assert.equal(/[\u0080-\u009f]/.test(stdout), false);
    assert.ok(stdout.includes('\\u009b'));
    assert.ok(stdout.includes('\\u009d'));
    assert.ok(stdout.includes('\\u009c'));

    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      data: { assets: Array<{ name: string }> };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.assets[0]?.name, c1Name);
  });

  it('escapes C1 control characters across OutputWriter emitSuccess fallback and emitError JSON mode', () => {
    let fallbackStdout = '';
    const fallbackWriter = createOutputWriter({
      jsonMode: false,
      quiet: false,
      stdout: chunk => {
        fallbackStdout += chunk;
      },
      stderr: () => {},
    });
    const fallbackPayload = { label: '\u0080start\u009b31m\u009fend' };
    fallbackWriter.emitSuccess('assets list', fallbackPayload);
    assert.equal(/[\u0080-\u009f]/.test(fallbackStdout), false);
    assert.ok(fallbackStdout.includes('\\u0080'));
    assert.ok(fallbackStdout.includes('\\u009b'));
    assert.ok(fallbackStdout.includes('\\u009f'));
    assert.deepEqual(JSON.parse(fallbackStdout), fallbackPayload);

    let errorStdout = '';
    const errorWriter = createOutputWriter({
      jsonMode: true,
      quiet: false,
      stdout: chunk => {
        errorStdout += chunk;
      },
      stderr: () => {},
    });
    const c1ErrMsg = 'bad\u009b2Jmsg';
    const c1Detail = 'det\u009d0;x\u009cail';
    errorWriter.emitError(
      'assets list',
      new CliError(c1ErrMsg, {
        code: 'INVALID_RESPONSE',
        exitCode: EXIT_CODES.ERROR,
        details: { raw: c1Detail },
      })
    );
    assert.equal(/[\u0080-\u009f]/.test(errorStdout), false);
    assert.ok(errorStdout.includes('\\u009b'));
    assert.ok(errorStdout.includes('\\u009d'));
    assert.ok(errorStdout.includes('\\u009c'));
    const parsedErr = JSON.parse(errorStdout) as {
      ok: boolean;
      error: { message: string; details: { raw: string } };
    };
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.error.message, c1ErrMsg);
    assert.equal(parsedErr.error.details.raw, c1Detail);
  });
});

describe('runGenerate with saved-asset ID flags', () => {
  it('sends faceAssetIds, brandPhotoIds, logoAssetId, and screenshotAssetId in POST payload without reading local disk', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      if (typeof init?.body === 'string') {
        capturedBody = JSON.parse(init.body) as Record<string, unknown>;
      }
      return makeJsonResponse({
        status: 'completed',
        projectId: 'proj-1',
        creditsCharged: 1,
        variants: [{ id: 'var-1', title: 'Bet 1', projectId: 'proj-1' }],
      });
    };

    const res = await execCli(
      [
        'generate',
        '--prompt',
        'Creator reaction thumbnail',
        '--face-asset',
        'nonexistent-on-disk-face-1',
        '--face-asset',
        'nonexistent-on-disk-face-2',
        '--brand-photo',
        'nonexistent-on-disk-brand-1',
        '--logo-asset',
        'nonexistent-on-disk-logo-1',
        '--screenshot-asset',
        'nonexistent-on-disk-shot-1',
        '--json',
      ],
      {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'd'),
        },
        fetchImpl,
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(
      capturedUrl,
      'https://api.example.com/api/thumbnails/generate-variants'
    );
    const body = ((): Record<string, unknown> | null => capturedBody)();
    assert.ok(body);
    assert.deepEqual(body.assets, {
      faceAssetIds: [
        'nonexistent-on-disk-face-1',
        'nonexistent-on-disk-face-2',
      ],
      brandPhotoIds: ['nonexistent-on-disk-brand-1'],
      logoAssetId: 'nonexistent-on-disk-logo-1',
      screenshotAssetId: 'nonexistent-on-disk-shot-1',
    });
  });
});
