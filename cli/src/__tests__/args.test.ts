import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCliArgs } from '../args.js';
import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';

describe('parseCliArgs (two-stage node:util parseArgs)', () => {
  it('routes help and version flags', () => {
    const help = parseCliArgs(['--help']);
    assert.equal(help.kind, 'help');

    const version = parseCliArgs(['--version']);
    assert.equal(version.kind, 'version');

    const empty = parseCliArgs([]);
    assert.equal(empty.kind, 'help');
  });

  it('routes auth subcommands cleanly', () => {
    const login = parseCliArgs(['auth', 'login', '--no-browser', '--json']);
    assert.equal(login.kind, 'command');
    assert.equal(login.command, 'auth login');
    assert.equal(login.global.json, true);
    assert.equal(login.options.noBrowser, true);

    const status = parseCliArgs(['--json', 'auth', 'status']);
    assert.equal(status.kind, 'command');
    assert.equal(status.command, 'auth status');
    assert.equal(status.global.json, true);

    const logout = parseCliArgs(['auth', 'logout']);
    assert.equal(logout.kind, 'command');
    assert.equal(logout.command, 'auth logout');
  });

  it('routes brand-kits, generate, projects, export, and editor-command', () => {
    const bk = parseCliArgs(['brand-kits', 'list', '--json']);
    assert.equal(bk.kind, 'command');
    assert.equal(bk.command, 'brand-kits list');

    const gen = parseCliArgs([
      'generate',
      '--prompt',
      'Epic rocket launch',
      '--variants',
      '3',
      '--tier',
      'pro',
      '--style',
      'cinematic',
      '--out',
      './out',
      '--brand-kit',
      '--idempotency-key',
      'idem-123',
      '--json',
    ]);
    assert.equal(gen.kind, 'command');
    assert.equal(gen.command, 'generate');
    if (gen.kind === 'command' && gen.command === 'generate') {
      assert.equal(gen.options.prompt, 'Epic rocket launch');
      assert.equal(gen.options.variants, 3);
      assert.equal(gen.options.tier, 'pro');
      assert.equal(gen.options.style, 'cinematic');
      assert.equal(gen.options.outDir, './out');
      assert.equal(gen.options.brandKit, true);
      assert.equal(gen.options.idempotencyKey, 'idem-123');
    }

    const pList = parseCliArgs(['projects', 'list', '--page', '2', '--limit', '10']);
    assert.equal(pList.kind, 'command');
    assert.equal(pList.command, 'projects list');

    const pGet = parseCliArgs(['projects', 'get', 'proj-1']);
    assert.equal(pGet.kind, 'command');
    assert.equal(pGet.command, 'projects get');
    if (pGet.kind === 'command' && pGet.command === 'projects get') {
      assert.equal(pGet.options.id, 'proj-1');
    }

    const pCreate = parseCliArgs(['projects', 'create', '--name', 'Season 1']);
    assert.equal(pCreate.kind, 'command');
    assert.equal(pCreate.command, 'projects create');

    const exp = parseCliArgs(['export', 'thumb-42', '--out', './thumb.png']);
    assert.equal(exp.kind, 'command');
    assert.equal(exp.command, 'export');
    if (exp.kind === 'command' && exp.command === 'export') {
      assert.equal(exp.options.id, 'thumb-42');
      assert.equal(exp.options.outPath, './thumb.png');
    }

    const ed = parseCliArgs([
      'editor-command',
      '--prompt',
      'Make title yellow',
      '--context',
      '{"width":1280,"height":720,"layers":[]}',
    ]);
    assert.equal(ed.kind, 'command');
    assert.equal(ed.command, 'editor-command');
  });

  it('rejects unknown options with USAGE exit code', () => {
    assert.throws(
      () => parseCliArgs(['generate', '--prompt', 'Hi', '--bogus']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('explicitly rejects --api-key and --token flags to prevent argv leaks', () => {
    for (const flag of ['--api-key', '--token']) {
      assert.throws(
        () => parseCliArgs(['auth', 'status', flag, 'secret']),
        (err: unknown) =>
          err instanceof CliError &&
          err.exitCode === EXIT_CODES.USAGE &&
          /THUMPIKS_API_KEY/i.test(err.message)
      );
    }
  });

  it('catches option-eating when a string flag consumes another flag', () => {
    assert.throws(
      () => parseCliArgs(['generate', '--prompt', '--json']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('validates generate variants range and tier/style values', () => {
    assert.throws(
      () => parseCliArgs(['generate', '--prompt', 'Hi', '--variants', '9']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
    assert.throws(
      () => parseCliArgs(['generate', '--prompt', 'Hi', '--tier', 'ultra']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
    assert.throws(
      () => parseCliArgs(['generate', '--prompt', 'Hi', '--style', 'nonsense']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('supports --no-brand-kit and --brand-kit <id>', () => {
    const off = parseCliArgs(['generate', '--prompt', 'Hi', '--no-brand-kit']);
    assert.equal(off.kind, 'command');
    if (off.kind === 'command' && off.command === 'generate') {
      assert.equal(off.options.brandKit, false);
    }

    const specific = parseCliArgs([
      'generate',
      '--prompt',
      'Hi',
      '--brand-kit',
      'bk-123',
    ]);
    assert.equal(specific.kind, 'command');
    if (specific.kind === 'command' && specific.command === 'generate') {
      assert.equal(specific.options.brandKit, 'bk-123');
    }
  });

  it('allows global flags with null-prototype safety', () => {
    const parsed = parseCliArgs(['projects', 'list', '--api-url', 'https://api.example.com']);
    assert.equal(parsed.kind, 'command');
    assert.equal(parsed.global.apiUrl, 'https://api.example.com');
  });

  it('accepts hyphen-leading free-text prompts while still rejecting known flags', () => {
    const draft = parseCliArgs(['generate', '--prompt', '-draft']);
    assert.equal(draft.kind, 'command');
    if (draft.kind === 'command' && draft.command === 'generate') {
      assert.equal(draft.options.prompt, '-draft');
    }

    assert.throws(
      () => parseCliArgs(['generate', '--prompt', '--out']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('enforces backend export dimension bounds 256-3840', () => {
    for (const bad of ['64', '255', '3841', '4096']) {
      assert.throws(
        () => parseCliArgs(['export', 't1', '--out', 'a.png', '--width', bad]),
        (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
      );
      assert.throws(
        () => parseCliArgs(['export', 't1', '--out', 'a.png', '--height', bad]),
        (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
      );
    }

    const minOk = parseCliArgs(['export', 't1', '--out', 'a.png', '--width', '256', '--height', '256']);
    assert.equal(minOk.kind, 'command');
    const maxOk = parseCliArgs(['export', 't1', '--out', 'a.png', '--width', '3840', '--height', '3840']);
    assert.equal(maxOk.kind, 'command');
  });

  it('parses auth login --no-wait and --resume as mutually exclusive', () => {
    const nw = parseCliArgs(['auth', 'login', '--no-wait', '--json']);
    assert.equal(nw.kind, 'command');
    if (nw.kind === 'command' && nw.command === 'auth login') {
      assert.equal(nw.options.noWait, true);
      assert.equal(nw.options.resume, false);
    }

    const rs = parseCliArgs(['auth', 'login', '--resume', '--json']);
    assert.equal(rs.kind, 'command');
    if (rs.kind === 'command' && rs.command === 'auth login') {
      assert.equal(rs.options.noWait, false);
      assert.equal(rs.options.resume, true);
    }

    assert.throws(
      () => parseCliArgs(['auth', 'login', '--no-wait', '--resume']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('parses generate typed asset flags (--face repeatable up to 3, --logo, --screenshot, --inspire, --headline, --flat)', () => {
    const parsed = parseCliArgs([
      'generate',
      '--prompt',
      'Epic AI video',
      '--variants',
      '3',
      '--face',
      'a.png',
      '--face',
      'b.jpg',
      '--logo',
      'logo.svg',
      '--screenshot',
      'shot.png',
      '--inspire',
      'https://youtu.be/dQw4w9WgXcQ',
      '--headline',
      'STOP DOING THIS',
      '--flat',
    ]);
    assert.equal(parsed.kind, 'command');
    if (parsed.kind === 'command' && parsed.command === 'generate') {
      assert.deepEqual(parsed.options.faces, ['a.png', 'b.jpg']);
      assert.equal(parsed.options.logo, 'logo.svg');
      assert.equal(parsed.options.screenshot, 'shot.png');
      assert.equal(parsed.options.inspire, 'https://youtu.be/dQw4w9WgXcQ');
      assert.equal(parsed.options.headline, 'STOP DOING THIS');
      assert.equal(parsed.options.flat, true);
    }

    assert.throws(
      () =>
        parseCliArgs([
          'generate',
          '--prompt',
          'Too many faces',
          '--face',
          '1.png',
          '--face',
          '2.png',
          '--face',
          '3.png',
          '--face',
          '4.png',
        ]),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );
  });

  it('parses edit and preview --feed-mock commands cleanly', () => {
    const ed = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'text',
      '--text',
      'STOP NOW',
      '--preset',
      'beast',
      '--lane',
      'left-third',
      '--out',
      'out.png',
    ]);
    assert.equal(ed.kind, 'command');
    if (ed.kind === 'command' && ed.command === 'edit') {
      assert.equal(ed.options.id, 'thumb-1');
      assert.equal(ed.options.scope, 'text');
      assert.equal(ed.options.text, 'STOP NOW');
      assert.equal(ed.options.preset, 'beast');
      assert.equal(ed.options.lane, 'left-third');
      assert.equal(ed.options.outPath, 'out.png');
    }

    const pv = parseCliArgs([
      'preview',
      'thumb-1',
      '--feed-mock',
      '--title',
      'Test Title',
      '--duration',
      '10:05',
      '--out',
      'mock.png',
    ]);
    assert.equal(pv.kind, 'command');
    if (pv.kind === 'command' && pv.command === 'preview') {
      assert.equal(pv.options.id, 'thumb-1');
      assert.equal(pv.options.feedMock, true);
      assert.equal(pv.options.title, 'Test Title');
      assert.equal(pv.options.duration, '10:05');
      assert.equal(pv.options.outPath, 'mock.png');
    }

    assert.throws(
      () => parseCliArgs(['preview', 'thumb-1', '--out', 'mock.png']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    const depthEd = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'text',
      '--text-depth',
      'behind-subject',
    ]);
    assert.equal(depthEd.kind, 'command');
    if (depthEd.kind === 'command' && depthEd.command === 'edit') {
      assert.equal(
        (depthEd.options as { textDepth?: string }).textDepth,
        'behind-subject'
      );
    }

    assert.throws(
      () =>
        parseCliArgs([
          'edit',
          'thumb-1',
          '--scope',
          'text',
          '--text-depth',
          'invalid',
        ]),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    const w2b = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'text',
      '--font-family',
      'Playfair Display',
      '--accent-decoration',
      'brush-underline',
      '--sub-badge-style',
      'jagged-brush',
      '--frame-style',
      'outer-border',
      '--frame-color',
      '#F97316',
    ]);
    assert.equal(w2b.kind, 'command');
    if (w2b.kind === 'command' && w2b.command === 'edit') {
      const opts = w2b.options as Record<string, unknown>;
      assert.equal(opts.fontFamily, 'Playfair Display');
      assert.equal(opts.accentDecoration, 'brush-underline');
      assert.equal(opts.subBadgeStyle, 'jagged-brush');
      assert.equal(opts.frameStyle, 'outer-border');
      assert.equal(opts.frameColor, '#F97316');
    }

    assert.throws(
      () =>
        parseCliArgs([
          'edit',
          'thumb-1',
          '--scope',
          'text',
          '--frame-style',
          'bad-frame',
        ]),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    const lightEd = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'text',
      '--theme',
      'light',
    ]);
    assert.equal(lightEd.kind, 'command');
    if (lightEd.kind === 'command' && lightEd.command === 'edit') {
      assert.equal((lightEd.options as Record<string, unknown>).theme, 'light');
    }

    assert.throws(
      () =>
        parseCliArgs(['edit', 'thumb-1', '--scope', 'text', '--theme', 'neon']),
      (err: unknown) => err instanceof CliError && err.exitCode === EXIT_CODES.USAGE
    );

    for (const font of [
      'Black Ops One',
      'Chakra Petch',
      'JetBrains Mono',
      'Permanent Marker',
    ]) {
      const fEd = parseCliArgs([
        'edit',
        'thumb-1',
        '--scope',
        'text',
        '--font-family',
        font,
      ]);
      assert.equal(fEd.kind, 'command');
      if (fEd.kind === 'command' && fEd.command === 'edit') {
        assert.equal((fEd.options as Record<string, unknown>).fontFamily, font);
      }
    }

    for (const style of ['arrow-curved', 'arrow-hand-drawn']) {
      const cEd = parseCliArgs([
        'edit',
        'thumb-1',
        '--scope',
        'callout',
        '--callout-style',
        style,
      ]);
      assert.equal(cEd.kind, 'command');
      if (cEd.kind === 'command' && cEd.command === 'edit') {
        assert.equal(
          (cEd.options as Record<string, unknown>).calloutStyle,
          style
        );
      }
    }

    const noTextGen = parseCliArgs([
      'generate',
      '--prompt',
      'Giant wagyu steak cooking challenge',
      '--no-text',
    ]);
    assert.equal(noTextGen.kind, 'command');
    if (noTextGen.kind === 'command' && noTextGen.command === 'generate') {
      assert.equal((noTextGen.options as Record<string, unknown>).noText, true);
    }

    const cardEd = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'social-card',
      '--author',
      'Alex',
      '--handle',
      '@alex',
      '--quote',
      'This changed everything.',
      '--badge-label',
      'QUOTE',
      '--verified',
    ]);
    assert.equal(cardEd.kind, 'command');
    if (cardEd.kind === 'command' && cardEd.command === 'edit') {
      const opts = cardEd.options as Record<string, unknown>;
      assert.equal(opts.author, 'Alex');
      assert.equal(opts.handle, '@alex');
      assert.equal(opts.quote, 'This changed everything.');
      assert.equal(opts.badgeLabel, 'QUOTE');
      assert.equal(opts.verified, true);
    }

    const zeroEd = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'text',
      '--text-mode',
      'none',
    ]);
    assert.equal(zeroEd.kind, 'command');
    if (zeroEd.kind === 'command' && zeroEd.command === 'edit') {
      assert.equal((zeroEd.options as Record<string, unknown>).textMode, 'none');
    }

    const noVerEd = parseCliArgs([
      'edit',
      'thumb-1',
      '--scope',
      'social-card',
      '--no-verified',
    ]);
    assert.equal(noVerEd.kind, 'command');
    if (noVerEd.kind === 'command' && noVerEd.command === 'edit') {
      assert.equal((noVerEd.options as Record<string, unknown>).verified, false);
    }

    assert.throws(
      () =>
        parseCliArgs([
          'edit',
          'thumb-1',
          '--scope',
          'social-card',
          '--verified',
          '--no-verified',
        ]),
      /Cannot pass both --verified and --no-verified/
    );
  });
});
