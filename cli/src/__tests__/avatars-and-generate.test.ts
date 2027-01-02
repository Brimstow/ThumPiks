import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HELP_TEXT, parseCliArgs } from '../args.js';
import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';
import { runCli, type CliDeps } from '../index.js';
import {
  EXPRESSION_TAGS,
  fetchAvatarsList,
  resolveAvatarReference,
  runAvatarsList,
  type CliExpressionTag,
  type FaceAvatarSummaryRow,
} from '../commands/avatars.js';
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

describe('parseCliArgs: avatars list', () => {
  it('parses `avatars list` cleanly with optional global flags', () => {
    const plain = parseCliArgs(['avatars', 'list']);
    assert.equal(plain.kind, 'command');
    assert.equal(plain.command, 'avatars list');
    if (plain.kind === 'command' && plain.command === 'avatars list') {
      assert.deepEqual(plain.options, {});
    }

    const withJson = parseCliArgs(['avatars', 'list', '--json']);
    assert.equal(withJson.kind, 'command');
    assert.equal(withJson.command, 'avatars list');
    assert.equal(withJson.global.json, true);
  });

  it('rejects unknown avatars subcommands, stray positionals, and unknown flags with USAGE', () => {
    for (const argv of [
      ['avatars'],
      ['avatars', 'create'],
      ['avatars', 'delete'],
      ['avatars', 'list', 'extra-arg'],
      ['avatars', 'list', '--unknown'],
    ]) {
      assert.throws(
        () => parseCliArgs(argv),
        (err: unknown) =>
          err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
      );
    }
  });

  it('documents avatars list, --avatar, and --expression in HELP_TEXT', () => {
    assert.match(HELP_TEXT, /avatars list/);
    assert.match(HELP_TEXT, /--avatar\s+<id\|name>/);
    assert.match(HELP_TEXT, /--expression\s+<tag>/);
  });
});

describe('parseCliArgs: generate --avatar and --expression', () => {
  it('parses --avatar with UUID and spaced display name, trimming outer whitespace', () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    const byId = parseCliArgs([
      'generate',
      '--prompt',
      'Avatar by UUID',
      '--avatar',
      uuid,
    ]);
    assert.equal(byId.kind, 'command');
    assert.equal(byId.command, 'generate');
    if (byId.kind === 'command' && byId.command === 'generate') {
      assert.equal(byId.options.avatar, uuid);
      assert.equal(byId.options.expression, undefined);
    }

    const byName = parseCliArgs([
      'generate',
      '--prompt',
      'Avatar by display name',
      '--avatar',
      '  Main Studio  ',
      '--expression',
      'shocked',
    ]);
    assert.equal(byName.kind, 'command');
    assert.equal(byName.command, 'generate');
    if (byName.kind === 'command' && byName.command === 'generate') {
      assert.equal(byName.options.avatar, 'Main Studio');
      assert.equal(byName.options.expression, 'shocked');
    }
  });

  it('accepts all valid EXPRESSION_TAGS', () => {
    for (const tag of EXPRESSION_TAGS) {
      const parsed = parseCliArgs([
        'generate',
        '--prompt',
        `Expr ${tag}`,
        '--avatar',
        'Main Studio',
        '--expression',
        tag,
      ]);
      assert.equal(parsed.kind, 'command');
      if (parsed.kind === 'command' && parsed.command === 'generate') {
        const expr: CliExpressionTag | undefined = parsed.options.expression;
        assert.equal(expr, tag);
      }
    }
  });

  it('rejects --expression without --avatar with INVALID_ASSETS', () => {
    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Missing avatar',
          '--expression',
          'shocked',
        ]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ASSETS' &&
        err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('rejects invalid --expression tags with INVALID_ASSETS', () => {
    for (const badExpr of ['happy', 'angry', '', '   ']) {
      assert.throws(
        () =>
          parseCliArgs([
            'generate',
            '--prompt',
            'Bad expr',
            '--avatar',
            'Main Studio',
            '--expression',
            badExpr,
          ]),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'INVALID_ASSETS' &&
          err.exitCode === EXIT_CODES.USAGE
      );
    }
  });

  it('rejects empty, flag-like, control-char, and >128-char --avatar values while accepting 128 chars', () => {
    const exact128 = 'A'.repeat(128);
    const ok = parseCliArgs([
      'generate',
      '--prompt',
      'Exact 128',
      '--avatar',
      exact128,
    ]);
    assert.equal(ok.kind, 'command');
    if (ok.kind === 'command' && ok.command === 'generate') {
      assert.equal(ok.options.avatar, exact128);
    }

    for (const badAvatar of [
      '',
      '   ',
      '-x',
      '--foo',
      'Main\u001b[31mStudio',
      'Main\nStudio',
      'Main\tStudio',
      'Main\u0000Studio',
      'Main\u007fStudio',
      'Main\u009bStudio',
      'A'.repeat(129),
    ]) {
      assert.throws(
        () =>
          parseCliArgs([
            'generate',
            '--prompt',
            'Invalid avatar',
            '--avatar',
            badAvatar,
          ]),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'INVALID_ASSETS' &&
          err.exitCode === EXIT_CODES.USAGE
      );
    }
  });

  it('allows --avatar with up to 2 explicit face refs and rejects >= 3 explicit face refs with INVALID_ASSETS', () => {
    const okTwo = parseCliArgs([
      'generate',
      '--prompt',
      'Avatar plus two',
      '--avatar',
      'Main Studio',
      '--face',
      'local.png',
      '--face-asset',
      'fa-1',
    ]);
    assert.equal(okTwo.kind, 'command');

    const overflowing: string[][] = [
      [
        'generate',
        '--prompt',
        'Avatar plus 3 mixed',
        '--avatar',
        'Main Studio',
        '--face',
        'a.png',
        '--face-asset',
        'fa-1',
        '--brand-photo',
        'bp-1',
      ],
      [
        'generate',
        '--prompt',
        'Avatar plus 3 faces',
        '--avatar',
        'Main Studio',
        '--face',
        'a.png',
        '--face',
        'b.png',
        '--face',
        'c.png',
      ],
      [
        'generate',
        '--prompt',
        'Avatar plus 3 face-assets',
        '--avatar',
        'Main Studio',
        '--face-asset',
        'fa-1',
        '--face-asset',
        'fa-2',
        '--face-asset',
        'fa-3',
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

  it('rejects --expression with empty/blank --avatar and sanitizes ANSI/control chars in invalid --expression errors', () => {
    for (const emptyAvatar of ['', '   ']) {
      assert.throws(
        () =>
          parseCliArgs([
            'generate',
            '--prompt',
            'Empty avatar with expr',
            '--expression',
            'shocked',
            '--avatar',
            emptyAvatar,
          ]),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'INVALID_ASSETS' &&
          err.exitCode === EXIT_CODES.USAGE
      );
    }

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Dirty expr',
          '--avatar',
          'Main Studio',
          '--expression',
          '\u001b[31m\u001b]0;pwn\u0007angry\u009b2J\nforged',
        ]),
      (err: unknown) => {
        if (!(err instanceof CliError)) return false;
        assert.equal(err.code, 'INVALID_ASSETS');
        assert.equal(err.exitCode, EXIT_CODES.USAGE);
        assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(err.message), false);
        assert.match(err.message, /angry forged/);
        return true;
      }
    );
  });

  it('rejects option-eating `--avatar --tier` with INVALID_ARGUMENTS and literal `--avatar=--tier` with INVALID_ASSETS', () => {
    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Option eating avatar',
          '--avatar',
          '--tier',
          'pro',
        ]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ARGUMENTS' &&
        err.exitCode === EXIT_CODES.USAGE
    );

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Inline flag avatar',
          '--avatar=--tier',
        ]),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_ASSETS' &&
        err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('allows --avatar and --expression with --flat', () => {
    const parsed = parseCliArgs([
      'generate',
      '--prompt',
      'Flat with avatar',
      '--flat',
      '--avatar',
      'Main Studio',
      '--expression',
      'confident',
    ]);
    assert.equal(parsed.kind, 'command');
    assert.equal(parsed.command, 'generate');
    if (parsed.kind === 'command' && parsed.command === 'generate') {
      assert.equal(parsed.options.flat, true);
      assert.equal(parsed.options.avatar, 'Main Studio');
      assert.equal(parsed.options.expression, 'confident');
    }
  });
});

describe('runAvatarsList command', () => {
  it('emits JSON envelope with avatars and count, escaping C1 control chars losslessly', async () => {
    const c1Name = 'Studio\u009b2J\u009d0;title\u009cMain';
    const sampleAvatars: FaceAvatarSummaryRow[] = [
      {
        id: '11111111-2222-3333-4444-555555555555',
        name: c1Name,
        isDefault: true,
        framingPreset: 'bust',
        photos: [{ id: 'p1' }, { id: 'p2' }],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: '22222222-2222-3333-4444-555555555555',
        name: 'Casual Vlog',
        isDefault: false,
        photos: [{ id: 'p3' }],
      },
    ];

    const seenUrls: string[] = [];
    const res = await execCli(['avatars', 'list', '--json'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'a'),
      },
      fetchImpl: async input => {
        seenUrls.push(String(input));
        return makeJsonResponse({ avatars: sampleAvatars });
      },
    });

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.deepEqual(seenUrls, ['https://api.example.com/api/face-avatars']);
    assert.equal(/[\u0080-\u009f]/.test(res.stdout), false);
    assert.ok(res.stdout.includes('\\u009b'));
    assert.ok(res.stdout.includes('\\u009d'));
    assert.ok(res.stdout.includes('\\u009c'));

    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, 'avatars list');
    assert.equal(envelope.data.count, 2);
    assert.deepEqual(envelope.data.avatars, sampleAvatars);
  });

  it('prints human rows with sanitized ANSI/OSC/C0/C1, photo count, [default], and handles empty list', async () => {
    let currentAvatars: FaceAvatarSummaryRow[] = [
      {
        id: 'av-\u001b[31mred\u001b[0m\n1',
        name: '\u001b[2JMain\u001b]0;pwn\u0007\r\nStudio\t\u009b31mPro',
        isDefault: true,
        framingPreset: 'bust\u001b[31m\u0007',
        photos: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
      },
      {
        id: 'av-2',
        name: 'Single Photo',
        isDefault: false,
        photos: [{ id: 'p4' }],
      },
      {
        id: 'av-3',
        name: 'No Photos Field',
      },
    ];

    const fetchImpl: typeof fetch = async () =>
      makeJsonResponse({ avatars: currentAvatars });

    const populated = await execCli(['avatars', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'b'),
      },
      isStdoutTTY: true,
      fetchImpl,
    });

    assert.equal(populated.exitCode, EXIT_CODES.OK);
    const lines = populated.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 3);
    for (const line of lines) {
      assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(line), false);
    }
    assert.match(
      lines[0]!,
      /av-red 1\s+Main Studio Pro\s+\(3 photos\).*\[default\]/
    );
    assert.match(lines[1]!, /av-2\s+Single Photo\s+\(1 photo\)/);
    assert.equal(lines[1]!.includes('[default]'), false);
    assert.match(lines[2]!, /av-3\s+No Photos Field\s+\(0 photos\)/);
    assert.equal(lines[2]!.includes('[default]'), false);

    currentAvatars = [];
    const empty = await execCli(['avatars', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'b'),
      },
      isStdoutTTY: true,
      fetchImpl,
    });
    assert.equal(empty.exitCode, EXIT_CODES.OK);
    assert.equal(empty.stdout, 'No face avatars found.\n');
  });

  it('preserves pool, expression, customLabel, isPrimary, and isActiveReference in --json and summarizes safely in human output', async () => {
    const richAvatar: FaceAvatarSummaryRow = {
      id: 'av-rich',
      name: 'kells',
      isDefault: true,
      framingPreset: '85mm_portrait',
      photos: [
        {
          id: 'p-ref-1',
          pool: 'reference',
          expression: 'neutral',
          customLabel: null,
          isPrimary: true,
          isActiveReference: true,
        },
        {
          id: 'p-gal-1',
          pool: 'gallery',
          expression: 'skeptical',
          customLabel: null,
          isPrimary: false,
          isActiveReference: false,
        },
        {
          id: 'p-gal-2',
          pool: 'gallery',
          expression: 'custom',
          customLabel: '\u001b[31mSide-Eye\u0007',
          isPrimary: false,
          isActiveReference: false,
        },
      ],
    };

    const jsonRes = await execCli(['avatars', 'list', '--json'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'z'),
      },
      fetchImpl: async () => makeJsonResponse({ avatars: [richAvatar] }),
    });
    assert.equal(jsonRes.exitCode, EXIT_CODES.OK);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.deepEqual(parsed.data.avatars[0].photos, richAvatar.photos);

    const humanRes = await execCli(['avatars', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'z'),
      },
      isStdoutTTY: true,
      fetchImpl: async () => makeJsonResponse({ avatars: [richAvatar] }),
    });
    assert.equal(humanRes.exitCode, EXIT_CODES.OK);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(humanRes.stdout.trimEnd()), false);
    assert.match(
      humanRes.stdout.trimEnd(),
      /av-rich\s+kells\s+\(3 photos\)\s+\[1 ref, 2 gallery: Side-Eye, skeptical\]\s+\[85mm_portrait\]\s+\[default\]/
    );

    const withMutedRes = await execCli(['avatars', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'z'),
      },
      isStdoutTTY: true,
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            {
              id: 'av-muted',
              name: 'kells',
              photos: [
                {
                  id: 'p-active',
                  pool: 'reference',
                  expression: 'neutral',
                  isActiveReference: true,
                },
                {
                  id: 'p-muted',
                  pool: 'reference',
                  expression: 'shocked',
                  isActiveReference: false,
                },
                {
                  id: 'p-gal',
                  pool: 'gallery',
                  expression: 'skeptical',
                  isActiveReference: false,
                },
              ],
            },
          ],
        }),
    });
    assert.equal(withMutedRes.exitCode, EXIT_CODES.OK);
    assert.match(
      withMutedRes.stdout.trimEnd(),
      /av-muted\s+kells\s+\(3 photos\)\s+\[1 ref, 1 muted, 1 gallery: skeptical\]/
    );

    const separateTagsRes = await execCli(['avatars', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'z'),
      },
      isStdoutTTY: true,
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            {
              id: 'av-sep',
              name: 'kells',
              photos: [
                {
                  id: 'p-ref-shocked',
                  pool: 'reference',
                  expression: 'shocked',
                  isActiveReference: true,
                },
                {
                  id: 'p-gal-skep',
                  pool: 'gallery',
                  expression: 'skeptical',
                  isActiveReference: false,
                },
              ],
            },
          ],
        }),
    });
    assert.equal(separateTagsRes.exitCode, EXIT_CODES.OK);
    assert.match(
      separateTagsRes.stdout.trimEnd(),
      /av-sep\s+kells\s+\(2 photos\)\s+\[1 ref \(shocked\), 1 gallery: skeptical\]/
    );
  });

  it('rejects malformed GET /api/face-avatars payloads with INVALID_RESPONSE', async () => {
    const malformedPayloads: unknown[] = [
      null,
      'not-an-object',
      ['array-root'],
      {},
      { avatars: 'not-an-array' },
      { avatars: [null] },
      { avatars: [{ id: '', name: 'Valid' }] },
      { avatars: [{ id: 'a1', name: '' }] },
      { avatars: [{ id: 'a1' }] },
      { avatars: [{ name: 'No ID' }] },
      { avatars: [{ id: 123, name: 'Numeric ID' }] },
      { avatars: [{ id: 'a1', name: 'Bad photos', photos: 'nope' }] },
      { avatars: [{ id: 'a1', name: 'Null photos', photos: null }] },
      { avatars: [{ id: 'a1', name: 'Null photo item', photos: [null] }] },
      { avatars: [{ id: 'a1', name: 'Empty photo item', photos: [{}] }] },
      { avatars: [{ id: 'a1', name: 'Blank photo id', photos: [{ id: '' }] }] },
      { avatars: [{ id: 'a1', name: 'Numeric photo id', photos: [{ id: 123 }] }] },
      { avatars: [{ id: 'a1', name: 'Numeric photo pool', photos: [{ id: 'p1', pool: 123 }] }] },
      { avatars: [{ id: 'a1', name: 'Numeric photo expr', photos: [{ id: 'p1', expression: 123 }] }] },
      { avatars: [{ id: 'a1', name: 'Object photo label', photos: [{ id: 'p1', customLabel: {} }] }] },
      { avatars: [{ id: 'a1', name: 'String photo isPrimary', photos: [{ id: 'p1', isPrimary: 'true' }] }] },
      { avatars: [{ id: 'a1', name: 'String photo isActiveReference', photos: [{ id: 'p1', isActiveReference: 'false' }] }] },
      { avatars: [{ id: 'a1', name: 'String isDefault', isDefault: 'true' }] },
      { avatars: [{ id: 'a1', name: 'Numeric isDefault', isDefault: 1 }] },
      { avatars: [{ id: 'a1', name: 'Numeric framingPreset', framingPreset: 123 }] },
      { avatars: [{ id: 'a1', name: 'Object framingPreset', framingPreset: {} }] },
      { avatars: [{ id: 'a1', name: 'Numeric createdAt', createdAt: 123 }] },
    ];

    for (const payload of malformedPayloads) {
      const res = await execCli(['avatars', 'list', '--json'], {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'c'),
        },
        fetchImpl: async () => makeJsonResponse(payload),
      });
      assert.equal(res.exitCode, EXIT_CODES.ERROR);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, 'INVALID_RESPONSE');
      assert.equal(
        parsed.error.message,
        'Unexpected response from /api/face-avatars'
      );
    }
  });

  it('maps HTTP 403 INSUFFICIENT_SCOPE from GET /api/face-avatars to EXIT_CODES.AUTH', async () => {
    const res = await execCli(['avatars', 'list', '--json'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'd'),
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

  it('works directly via fetchAvatarsList, runAvatarsList, and resolveAvatarReference', async () => {
    let stdout = '';
    const client = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', 'e'),
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            {
              id: 'non-uuid-id-42',
              name: 'Podcast Host',
              isDefault: true,
              photos: [{ id: 'p1' }],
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

    const list = await fetchAvatarsList(client);
    assert.equal(list.length, 1);
    const resolvedByNonUuidId = await resolveAvatarReference(
      client,
      'non-uuid-id-42'
    );
    assert.equal(resolvedByNonUuidId, 'non-uuid-id-42');

    const exitCode = await runAvatarsList(client, output);
    assert.equal(exitCode, EXIT_CODES.OK);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.data.count, 1);
  });

  it('falls back to (invalid-id) in human output if id sanitizes to empty and accepts framingPreset: null', async () => {
    const res = await execCli(['avatars', 'list'], {
      env: {
        THUMPIKS_API_URL: 'https://api.example.com',
        THUMPIKS_API_KEY: syntheticToken('test', 'z'),
      },
      isStdoutTTY: true,
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            {
              id: '\u001b[31m\u0007',
              name: 'Clean Name',
              framingPreset: null,
              photos: [],
            },
          ],
        }),
    });

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(res.stdout.trimEnd()), false);
    assert.equal(res.stdout, '(invalid-id)  Clean Name  (0 photos)\n');
  });

  it('resolveAvatarReference handles empty ref (0 network calls), ID/name collision (ID wins), duplicate server IDs, and sanitizes errors', async () => {
    // 1. Empty / whitespace ref -> AVATAR_NOT_FOUND with 0 network calls
    let fetchCount = 0;
    const emptyClient = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', '1'),
      fetchImpl: async () => {
        fetchCount += 1;
        return makeJsonResponse({ avatars: [] });
      },
    });
    for (const blank of ['', '   ']) {
      await assert.rejects(
        () => resolveAvatarReference(emptyClient, blank),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'AVATAR_NOT_FOUND' &&
          err.exitCode === EXIT_CODES.USAGE
      );
    }
    assert.equal(fetchCount, 0);

    // 2. Non-UUID exact ID colliding with another avatar's display name -> exact ID wins deterministically
    const collisionClient = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', '2'),
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            { id: 'other-id', name: 'shared-token' },
            { id: 'shared-token', name: 'Actual Owner' },
          ],
        }),
    });
    const winner = await resolveAvatarReference(collisionClient, 'shared-token');
    assert.equal(winner, 'shared-token');

    // 3. Duplicate server IDs -> INVALID_RESPONSE
    const dupIdClient = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', '3'),
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            { id: 'dup-id', name: 'First' },
            { id: 'dup-id', name: 'Second' },
          ],
        }),
    });
    await assert.rejects(
      () => resolveAvatarReference(dupIdClient, 'dup-id'),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'INVALID_RESPONSE' &&
        err.exitCode === EXIT_CODES.ERROR
    );

    // 4. ANSI/OSC/C0/C1 sanitization in AVATAR_NOT_FOUND and AMBIGUOUS_AVATAR error messages
    const dirtyRef = '\u001b[31m\u001b]0;pwn\u0007Studio\u009b2J\nInject';
    const notFoundClient = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', '4'),
      fetchImpl: async () => makeJsonResponse({ avatars: [] }),
    });
    await assert.rejects(
      () => resolveAvatarReference(notFoundClient, dirtyRef),
      (err: unknown) => {
        if (!(err instanceof CliError)) return false;
        assert.equal(err.code, 'AVATAR_NOT_FOUND');
        assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(err.message), false);
        assert.match(err.message, /Studio Inject/);
        return true;
      }
    );

    const ambiguousClient = new ThumPiksHttpClient({
      apiOrigin: 'https://api.example.com',
      token: syntheticToken('test', '5'),
      fetchImpl: async () =>
        makeJsonResponse({
          avatars: [
            { id: 'id-1', name: dirtyRef },
            { id: 'id-2', name: dirtyRef },
          ],
        }),
    });
    await assert.rejects(
      () => resolveAvatarReference(ambiguousClient, dirtyRef),
      (err: unknown) => {
        if (!(err instanceof CliError)) return false;
        assert.equal(err.code, 'AMBIGUOUS_AVATAR');
        assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(err.message), false);
        assert.match(err.message, /Studio Inject/);
        return true;
      }
    );
  });
});

describe('runGenerate with --avatar and --expression', () => {
  it('sends UUID --avatar directly as assets.avatarId (+ expression) with 0 GET /api/face-avatars calls and 0 disk reads', async () => {
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const seenRequests: Array<{ url: string; method: string }> = [];
    let capturedBody: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      seenRequests.push({ url, method });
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
        'UUID avatar test',
        '--avatar',
        uuid,
        '--expression',
        'shocked',
        '--json',
      ],
      {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'f'),
        },
        fetchImpl,
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.deepEqual(seenRequests, [
      {
        url: 'https://api.example.com/api/thumbnails/generate-variants',
        method: 'POST',
      },
    ]);
    const body = ((): Record<string, unknown> | null => capturedBody)();
    assert.ok(body);
    assert.deepEqual(body.assets, {
      avatarId: uuid,
      expression: 'shocked',
    });
  });

  it('resolves display name --avatar case-insensitively via GET /api/face-avatars and sends resolved UUID', async () => {
    const resolvedUuid = '12345678-1234-1234-1234-123456789abc';
    const seenRequests: Array<{ url: string; method: string }> = [];
    let capturedBody: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      seenRequests.push({ url, method });
      if (url.endsWith('/api/face-avatars')) {
        return makeJsonResponse({
          avatars: [
            {
              id: resolvedUuid,
              name: 'Main Studio',
              isDefault: true,
              photos: [{ id: 'p1' }],
            },
            {
              id: '99999999-1234-1234-1234-123456789abc',
              name: 'Outdoor Vlog',
              photos: [{ id: 'p2' }],
            },
          ],
        });
      }
      if (typeof init?.body === 'string') {
        capturedBody = JSON.parse(init.body) as Record<string, unknown>;
      }
      return makeJsonResponse({
        status: 'completed',
        projectId: 'proj-1',
        creditsCharged: 1,
        variants: [{ id: 'var-2', title: 'Bet 1', projectId: 'proj-1' }],
      });
    };

    const res = await execCli(
      [
        'generate',
        '--prompt',
        'Named avatar test',
        '--avatar',
        'main studio',
        '--json',
      ],
      {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'g'),
        },
        fetchImpl,
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.deepEqual(seenRequests, [
      { url: 'https://api.example.com/api/face-avatars', method: 'GET' },
      {
        url: 'https://api.example.com/api/thumbnails/generate-variants',
        method: 'POST',
      },
    ]);
    const body = ((): Record<string, unknown> | null => capturedBody)();
    assert.ok(body);
    assert.deepEqual(body.assets, {
      avatarId: resolvedUuid,
    });
  });

  it('fails with AVATAR_NOT_FOUND (EXIT_CODES.USAGE) when name is missing without calling generate-variants', async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async input => {
      const url = String(input);
      seenUrls.push(url);
      return makeJsonResponse({
        avatars: [
          {
            id: '12345678-1234-1234-1234-123456789abc',
            name: 'Main Studio',
          },
        ],
      });
    };

    const res = await execCli(
      [
        'generate',
        '--prompt',
        'Missing avatar name',
        '--avatar',
        'Unknown Persona',
        '--json',
      ],
      {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'h'),
        },
        fetchImpl,
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.USAGE);
    assert.deepEqual(seenUrls, ['https://api.example.com/api/face-avatars']);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, 'AVATAR_NOT_FOUND');
    assert.match(parsed.error.message, /Unknown Persona/);
    assert.match(parsed.error.message, /thumpiks avatars list/);
  });

  it('fails with AMBIGUOUS_AVATAR (EXIT_CODES.USAGE) when duplicate names match without calling generate-variants', async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async input => {
      const url = String(input);
      seenUrls.push(url);
      return makeJsonResponse({
        avatars: [
          {
            id: '11111111-1111-1111-1111-111111111111',
            name: 'Main Studio',
          },
          {
            id: '22222222-2222-2222-2222-222222222222',
            name: 'main studio',
          },
        ],
      });
    };

    const res = await execCli(
      [
        'generate',
        '--prompt',
        'Duplicate avatar name',
        '--avatar',
        'Main Studio',
        '--json',
      ],
      {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'i'),
        },
        fetchImpl,
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.USAGE);
    assert.deepEqual(seenUrls, ['https://api.example.com/api/face-avatars']);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, 'AMBIGUOUS_AVATAR');
    assert.match(parsed.error.message, /Main Studio/);
    assert.match(parsed.error.message, /thumpiks avatars list/);
  });

  it('rejects hostile/malformed resolved avatar IDs (>128 chars, control chars, whitespace) with INVALID_RESPONSE and 0 generate POST calls', async () => {
    const hostileIds = [
      'a'.repeat(129),
      'bad\u001b[31mid',
      'bad\nid',
      'bad\u009bid',
      'bad id with spaces',
      'bad\tid',
    ];

    for (const hostileId of hostileIds) {
      const seenUrls: string[] = [];
      const res = await execCli(
        [
          'generate',
          '--prompt',
          'Hostile server id',
          '--avatar',
          'Main Studio',
          '--json',
        ],
        {
          env: {
            THUMPIKS_API_URL: 'https://api.example.com',
            THUMPIKS_API_KEY: syntheticToken('test', 'j'),
          },
          fetchImpl: async input => {
            seenUrls.push(String(input));
            return makeJsonResponse({
              avatars: [{ id: hostileId, name: 'Main Studio' }],
            });
          },
        }
      );

      assert.equal(res.exitCode, EXIT_CODES.ERROR);
      assert.deepEqual(seenUrls, ['https://api.example.com/api/face-avatars']);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, 'INVALID_RESPONSE');
    }
  });

  it('preflights local --logo/--screenshot/--inspire files BEFORE network resolveAvatarReference (0 HTTP calls on missing file)', async () => {
    const seenUrls: string[] = [];
    const res = await execCli(
      [
        'generate',
        '--prompt',
        'Missing local logo',
        '--avatar',
        'Main Studio',
        '--logo',
        'nonexistent-local-logo-file-xyz.png',
        '--json',
      ],
      {
        env: {
          THUMPIKS_API_URL: 'https://api.example.com',
          THUMPIKS_API_KEY: syntheticToken('test', 'k'),
        },
        fetchImpl: async input => {
          seenUrls.push(String(input));
          return makeJsonResponse({ avatars: [] });
        },
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.USAGE);
    assert.deepEqual(seenUrls, []);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, 'ASSET_NOT_FOUND');
  });
});
