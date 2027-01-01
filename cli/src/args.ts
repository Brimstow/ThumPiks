import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import {
  CLI_VERSION,
  EXIT_CODES,
  VALID_STYLES,
  VALID_TIERS,
  type GenerationTier,
  type ThumbnailStyle,
} from './constants.js';
import { CliError } from './errors.js';
import { sanitizeTerminalText } from './sanitize.js';
import {
  VALID_ASSET_TYPES,
  type CliAssetType,
} from './commands/assets.js';
import {
  EXPRESSION_TAGS,
  type CliExpressionTag,
} from './commands/avatars.js';

export interface GlobalFlags {
  json: boolean;
  quiet: boolean;
  apiUrl?: string;
}

export type ParsedCommand =
  | { kind: 'help'; global: GlobalFlags }
  | { kind: 'version'; global: GlobalFlags }
  | {
      kind: 'command';
      command: 'auth login';
      global: GlobalFlags;
      options: { noBrowser: boolean; noWait: boolean; resume: boolean };
    }
  | {
      kind: 'command';
      command: 'auth status';
      global: GlobalFlags;
      options: Record<string, never>;
    }
  | {
      kind: 'command';
      command: 'auth logout';
      global: GlobalFlags;
      options: { force: boolean };
    }
  | {
      kind: 'command';
      command: 'brand-kits list';
      global: GlobalFlags;
      options: Record<string, never>;
    }
  | {
      kind: 'command';
      command: 'assets list';
      global: GlobalFlags;
      options: { type?: CliAssetType };
    }
  | {
      kind: 'command';
      command: 'avatars list';
      global: GlobalFlags;
      options: Record<string, never>;
    }
  | {
      kind: 'command';
      command: 'generate';
      global: GlobalFlags;
      options: {
        prompt: string;
        variants: number;
        tier: GenerationTier;
        style?: ThumbnailStyle;
        projectId?: string;
        brandKit?: boolean | string;
        outDir?: string;
        idempotencyKey?: string;
        faces?: string[];
        faceAssets?: string[];
        brandPhotos?: string[];
        avatar?: string;
        expression?: CliExpressionTag;
        logo?: string;
        logoAsset?: string;
        screenshot?: string;
        screenshotAsset?: string;
        inspire?: string;
        headline?: string;
        noText?: boolean;
        flat?: boolean;
      };
    }
  | {
      kind: 'command';
      command: 'projects list';
      global: GlobalFlags;
      options: { page?: number; limit?: number; search?: string };
    }
  | {
      kind: 'command';
      command: 'projects get';
      global: GlobalFlags;
      options: { id: string };
    }
  | {
      kind: 'command';
      command: 'projects create';
      global: GlobalFlags;
      options: { name: string; description?: string; parentProjectId?: string };
    }
  | {
      kind: 'command';
      command: 'export';
      global: GlobalFlags;
      options: {
        id: string;
        outPath: string;
        width?: number;
        height?: number;
      };
    }
  | {
      kind: 'command';
      command: 'edit';
      global: GlobalFlags;
      options: {
        id: string;
        scope:
          | 'text'
          | 'scrim'
          | 'logo'
          | 'screenshot'
          | 'callout'
          | 'expression'
          | 'bg'
          | 'relight';
        text?: string;
        preset?: string;
        lane?: string;
        scrimOpacity?: number;
        scrimDirection?: string;
        scrimColor?: string;
        asset?: string;
        remove?: boolean;
        calloutStyle?: string;
        color?: string;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        prompt?: string;
        tier?: GenerationTier;
        outPath?: string;
        idempotencyKey?: string;
      };
    }
  | {
      kind: 'command';
      command: 'preview';
      global: GlobalFlags;
      options: {
        id: string;
        outPath: string;
        feedMock: boolean;
        title?: string;
        duration?: string;
      };
    }
  | {
      kind: 'command';
      command: 'editor-command';
      global: GlobalFlags;
      options: { prompt: string; contextJson: string };
    };

export const HELP_TEXT = `thumpiks v${CLI_VERSION} — ThumPiks AI Thumbnail CLI

Usage:
  thumpiks <command> [options]

Commands:
  auth login [--no-browser] [--no-wait | --resume]
                                         Authorize this device via browser (RFC 8628)
  auth status                            Show active auth source, user, and scopes
  auth logout [--force]                  Revoke current CLI key and clear local creds
  brand-kits list                        List your brand kit settings
  assets list [--type face|background|logo|other]
                                         List saved user assets (optionally filtered by type)
  avatars list                           List saved face avatars
  generate --prompt <text> [options]     Generate 1..4 thumbnail variants (layered by default)
    --prompt <text>                      1..1000 character concept or video brief
    --variants <1-4>                     Number of variants (default: 1)
    --tier <flash|standard|pro>          Model quality tier (default: standard)
    --style <style>                      Optional preset (${VALID_STYLES.join(', ')})
    --headline <text>                    Optional headline override (max 80 chars)
    --no-text                            Zero-text full-frame mode (omits headline & scrim)
    --face <path>                        Subject face reference (repeatable, max 3 combined)
    --face-asset <id>                    Saved face asset ID (repeatable, max 3 combined)
    --brand-photo <id>                   Saved brand photo asset ID (repeatable, max 3 combined)
    --avatar <id|name>                   Saved face avatar ID or display name
    --expression <tag>                   Avatar expression (${EXPRESSION_TAGS.join('|')}; requires --avatar)
    --logo <path>                        Crisp brand logo PNG/JPG/WebP/SVG (max 5 MiB)
    --logo-asset <id>                    Saved logo asset ID (mutually exclusive with --logo)
    --screenshot <path>                  Crisp UI screenshot PNG/JPG/WebP (max 5 MiB)
    --screenshot-asset <id>              Saved screenshot asset ID (mutually exclusive with --screenshot)
    --inspire <yt-url|path>              Inspiration YouTube URL or image (planner only)
    --flat                               Opt out of layered mode (direct raw render)
    --project-id <id>                    Target project ID
    --brand-kit [id]                     Apply default brand kit or specific ID
    --no-brand-kit                       Explicitly disable brand kit enrichment
    --out <dir>                          Download generated 1280x720 PNGs to <dir>
    --idempotency-key <key>              Custom Idempotency-Key for safe retries
  projects list [--page N] [--limit N] [--search <q>]
  projects get <projectId>
  projects create --name <name> [--description <text>] [--parent-id <id>]
  export <thumbnailId> --out <file.png> [--width N] [--height N]
  edit <thumbnailId> --scope <text|scrim|logo|screenshot|callout|social-card|expression|bg|relight> [options]
    --text <text> | --preset <beast|fire|neon|clean|marker> | --lane <left-third|right-third|top-band|bottom-band>
    --accent-word <word> | --accent-color <#RRGGBB> | --pill-color <#RRGGBB> | --tilt <-15..15> | --italic | --lift-shadow
    --stroke-weight <none|hairline|thin|bold|heavy> | --fill-style <solid|gold-gradient|fire-gradient|ice-gradient> | --emphasis <accent-word-color|accent-word-pill|scale-hierarchy|line-split|weight-hierarchy|multi-line-rhythm|clean-impact> | --shadow-style <hard-sticker|soft-lift|dual|extrude-3d> | --stroke-style <dark|white-sticker> | --case-style <uppercase|mixed> | --text-depth <front|behind-subject> | --font-family <auto|Anton|Bebas Neue|Montserrat|Bangers|Playfair Display|Black Ops One|Chakra Petch|JetBrains Mono|Permanent Marker> | --accent-decoration <none|brush-underline> | --sub-badge-style <pill|jagged-brush|editorial-card> | --frame-style <none|outer-border|header-bar|editorial-card> | --frame-color <#RRGGBB> | --theme <dark|light> | --text-mode <headline|none> | --sub-badge <text>
    --quote <text> | --author <name> | --handle <@handle> | --badge-label <label> | --verified | --no-verified
    --scrim-opacity <0-1> | --scrim-direction <left|right|top|bottom> | --scrim-color <#RRGGBB>
    --asset <path> | --remove | --callout-style <arrow-bold|arrow-curved|arrow-hand-drawn|circle-highlight|strikethrough|marker-box>
    --prompt <text> | --tier <flash|standard|pro> | --out <file.png> [--idempotency-key <key>]
  preview <thumbnailId> --feed-mock --out <file.png> [--title <text>] [--duration <12:34>]
  editor-command --prompt <text> --context <json>

Global options:
  --json                                 Emit pure JSON envelope on stdout
  --quiet                                Suppress non-error stderr progress logs
  --api-url <url>                        Override API origin (env: THUMPIKS_API_URL)
  -h, --help                             Show this help message
  -v, --version                          Show CLI version

Auth:
  Use \`thumpiks auth login\` for interactive sign-in, or set THUMPIKS_API_KEY in CI.
  Never pass API keys via CLI flags.
`;

const FORBIDDEN_SECRET_FLAGS = new Set(['--api-key', '--token']);

const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  quiet: { type: 'boolean' },
  'api-url': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const satisfies ParseArgsOptionsConfig;

function assertNoForbiddenFlags(argv: string[]): void {
  for (const arg of argv) {
    if (arg === '--') break;
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (FORBIDDEN_SECRET_FLAGS.has(flag)) {
      throw new CliError(
        `Refusing "${flag}" to prevent leaking secrets in shell history or process lists. Use \`thumpiks auth login\` or set the THUMPIKS_API_KEY environment variable.`,
        {
          code: 'SECRET_FLAG_FORBIDDEN',
          exitCode: EXIT_CODES.USAGE,
        }
      );
    }
  }
}

function getStringFlag(
  values: Record<string, unknown>,
  key: string
): string | undefined {
  if (!Object.hasOwn(values, key)) return undefined;
  const val = values[key];
  return typeof val === 'string' ? val : undefined;
}

function getStringArrayFlag(
  values: Record<string, unknown>,
  key: string
): string[] | undefined {
  if (!Object.hasOwn(values, key)) return undefined;
  const val = values[key];
  if (!Array.isArray(val)) return undefined;
  return val.filter((item): item is string => typeof item === 'string');
}

const MAX_ASSET_ID_LENGTH = 128;
const MAX_RAW_ASSET_ID_ARRAY_LEN = 20;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

function normalizeAssetId(raw: string, flagName: string): string {
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new CliError(
      `\`${flagName}\` asset ID must not contain control characters.`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError(`\`${flagName}\` requires a non-empty asset ID.`, {
      code: 'INVALID_ASSETS',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (trimmed.length > MAX_ASSET_ID_LENGTH) {
    throw new CliError(
      `\`${flagName}\` asset ID must be at most ${MAX_ASSET_ID_LENGTH} characters.`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  if (trimmed.startsWith('-')) {
    throw new CliError(
      `\`${flagName}\` asset ID cannot start with "-" (got "${trimmed}").`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  if (/\s/.test(trimmed)) {
    throw new CliError(
      `\`${flagName}\` asset ID must not contain whitespace.`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  return trimmed;
}

function normalizeAvatarRef(raw: string): string {
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new CliError(
      '`--avatar` value must not contain control characters.',
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError('`--avatar` requires a non-empty avatar ID or name.', {
      code: 'INVALID_ASSETS',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (trimmed.length > MAX_ASSET_ID_LENGTH) {
    throw new CliError(
      `\`--avatar\` value must be at most ${MAX_ASSET_ID_LENGTH} characters.`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  if (trimmed.startsWith('-')) {
    throw new CliError(
      `\`--avatar\` value cannot start with "-" (got "${trimmed}").`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  return trimmed;
}

function normalizeAssetIdList(
  rawValues: string[] | undefined,
  flagName: string
): string[] {
  if (!rawValues || rawValues.length === 0) return [];
  if (rawValues.length > MAX_RAW_ASSET_ID_ARRAY_LEN) {
    throw new CliError(
      `Too many \`${flagName}\` flags provided (max ${MAX_RAW_ASSET_ID_ARRAY_LEN} raw entries).`,
      {
        code: 'INVALID_ASSETS',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const raw of rawValues) {
    const id = normalizeAssetId(raw, flagName);
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }
  return deduped;
}

function getBoolFlag(
  values: Record<string, unknown>,
  key: string
): boolean {
  return Object.hasOwn(values, key) && values[key] === true;
}

function buildKnownFlagSets(
  options: ParseArgsOptionsConfig,
  includeGlobal: boolean
): { longFlags: Set<string>; shortChars: Set<string> } {
  const longFlags = new Set<string>();
  const shortChars = new Set<string>();

  const register = (cfg: ParseArgsOptionsConfig) => {
    for (const [name, desc] of Object.entries(cfg)) {
      longFlags.add(`--${name}`);
      if (desc.type === 'boolean') {
        longFlags.add(`--no-${name}`);
      }
      if (desc.short) {
        shortChars.add(desc.short);
      }
    }
  };

  register(options);
  if (includeGlobal) {
    register(GLOBAL_OPTIONS);
  }
  return { longFlags, shortChars };
}

function isKnownFlagToken(
  value: string,
  known: { longFlags: Set<string>; shortChars: Set<string> }
): boolean {
  if (value === '--') return true;
  if (value.startsWith('--')) {
    const eqIdx = value.indexOf('=');
    const flag = eqIdx >= 0 ? value.slice(0, eqIdx) : value;
    return known.longFlags.has(flag);
  }
  if (/^-[a-zA-Z]$/.test(value)) {
    return known.shortChars.has(value[1]!);
  }
  if (/^-[a-zA-Z]{2,}$/.test(value)) {
    return [...value.slice(1)].every(ch => known.shortChars.has(ch));
  }
  return false;
}

function inlineHyphenValuesForStringOptions(
  args: string[],
  options: ParseArgsOptionsConfig,
  known: { longFlags: Set<string>; shortChars: Set<string> }
): string[] {
  const stringLongFlags = new Set<string>();
  const stringShortFlags = new Set<string>();
  for (const [name, desc] of Object.entries(options)) {
    if (desc.type === 'string') {
      stringLongFlags.add(`--${name}`);
      if (desc.short) {
        stringShortFlags.add(`-${desc.short}`);
      }
    }
  }

  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const cur = args[i]!;
    if (cur === '--') {
      out.push(...args.slice(i));
      break;
    }
    const next = args[i + 1];
    if (
      (stringLongFlags.has(cur) || stringShortFlags.has(cur)) &&
      next !== undefined &&
      next.startsWith('-') &&
      !isKnownFlagToken(next, known)
    ) {
      out.push(`${cur}=${next}`);
      i += 1;
      continue;
    }
    out.push(cur);
  }
  return out;
}

function parseStrict<T extends ParseArgsOptionsConfig>(
  args: string[],
  options: T
): { values: Record<string, unknown>; positionals: string[] } {
  const known = buildKnownFlagSets(options, true);
  // Node's util.parseArgs({ strict: true }) rejects un-inlined `-...` values via
  // checkOptionLikeValue; rewrite non-flag values (e.g. `--prompt -draft`) to `--prompt=-draft`.
  const normalizedArgs = inlineHyphenValuesForStringOptions(args, options, known);

  let result;
  try {
    result = parseArgs({
      args: normalizedArgs,
      options,
      strict: true,
      allowPositionals: true,
      tokens: true,
    });
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
      cause: err,
    });
  }

  for (const token of result.tokens) {
    if (
      token.kind === 'option' &&
      typeof token.value === 'string' &&
      !token.inlineValue &&
      isKnownFlagToken(token.value, known)
    ) {
      throw new CliError(
        `Option "--${token.name}" is missing a value (got flag "${token.value}"). Use "--${token.name}=${token.value}" for literal flag text.`,
        {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        }
      );
    }
  }

  return {
    values: result.values as Record<string, unknown>,
    positionals: result.positionals,
  };
}

function extractGlobalAndRest(argv: string[]): {
  global: GlobalFlags;
  help: boolean;
  version: boolean;
  positionals: string[];
  restAfterGlobal: string[];
} {
  let stage1;
  try {
    stage1 = parseArgs({
      args: argv,
      options: GLOBAL_OPTIONS,
      strict: false,
      allowPositionals: true,
      tokens: true,
    });
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
      cause: err,
    });
  }

  const values = stage1.values as Record<string, unknown>;
  const global: GlobalFlags = {
    json: getBoolFlag(values, 'json'),
    quiet: getBoolFlag(values, 'quiet'),
    ...(getStringFlag(values, 'api-url') !== undefined
      ? { apiUrl: getStringFlag(values, 'api-url') }
      : {}),
  };

  // Strip recognized global flags so subcommand strict parsers only see subcommand flags
  const globalKnown = buildKnownFlagSets(GLOBAL_OPTIONS, false);
  const skipIndexes = new Set<number>();
  for (const token of stage1.tokens) {
    if (token.kind !== 'option') continue;
    if (Object.hasOwn(GLOBAL_OPTIONS, token.name)) {
      if (
        typeof token.value === 'string' &&
        !token.inlineValue &&
        isKnownFlagToken(token.value, globalKnown)
      ) {
        throw new CliError(
          `Option "--${token.name}" is missing a value (got flag "${token.value}").`,
          {
            code: 'INVALID_ARGUMENTS',
            exitCode: EXIT_CODES.USAGE,
          }
        );
      }
      skipIndexes.add(token.index);
      if (typeof token.value === 'string' && !token.inlineValue) {
        skipIndexes.add(token.index + 1);
      }
    }
  }

  const restAfterGlobal = argv.filter((_, idx) => !skipIndexes.has(idx));
  const positionals = stage1.tokens
    .filter(
      (t): t is Extract<typeof t, { kind: 'positional' }> =>
        t.kind === 'positional'
    )
    .map(t => t.value);

  return {
    global,
    help: getBoolFlag(values, 'help'),
    version: getBoolFlag(values, 'version'),
    positionals,
    restAfterGlobal,
  };
}

function parsePositiveInt(
  raw: string,
  name: string,
  min: number,
  max: number
): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliError(`${name} must be an integer between ${min} and ${max}.`, {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError(`${name} must be an integer between ${min} and ${max}.`, {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return n;
}

function extractFaceFlags(args: string[]): {
  faces: string[];
  remaining: string[];
} {
  const faces: string[] = [];
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      remaining.push(...args.slice(i));
      break;
    }
    if (arg.startsWith('--face=')) {
      const val = arg.slice('--face='.length).trim();
      if (!val) {
        throw new CliError('`--face` requires a non-empty file path.', {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        });
      }
      faces.push(val);
      continue;
    }
    if (arg === '--face') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new CliError('`--face` requires a file path value.', {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        });
      }
      faces.push(next.trim());
      i += 1;
      continue;
    }
    remaining.push(arg);
  }

  if (faces.length > 3) {
    throw new CliError('At most 3 `--face` reference images are allowed.', {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  return { faces, remaining };
}

function extractBrandKitFlag(args: string[]): {
  brandKit?: boolean | string;
  remaining: string[];
} {
  let brandKit: boolean | string | undefined;
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      remaining.push(...args.slice(i));
      break;
    }
    if (arg === '--no-brand-kit') {
      brandKit = false;
      continue;
    }
    if (arg.startsWith('--brand-kit=')) {
      const val = arg.slice('--brand-kit='.length).trim();
      brandKit = val ? val : true;
      continue;
    }
    if (arg === '--brand-kit') {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        brandKit = next;
        i += 1;
      } else {
        brandKit = true;
      }
      continue;
    }
    remaining.push(arg);
  }

  return { brandKit, remaining };
}

function dropLeadingPositionals(args: string[], count: number): string[] {
  const result: string[] = [];
  let dropped = 0;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (dropped < count && !token.startsWith('-')) {
      dropped += 1;
      continue;
    }
    result.push(token);
  }
  return result;
}

export function parseCliArgs(argv: string[]): ParsedCommand {
  assertNoForbiddenFlags(argv);

  const { global, help, version, positionals, restAfterGlobal } =
    extractGlobalAndRest(argv);

  if (version) {
    return { kind: 'version', global };
  }
  if (help || positionals.length === 0) {
    return { kind: 'help', global };
  }

  const primary = positionals[0]!;
  const secondary = positionals[1];

  if (primary === 'auth') {
    if (secondary === 'login') {
      const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {
        'no-browser': { type: 'boolean' },
        'no-wait': { type: 'boolean' },
        resume: { type: 'boolean' },
      } as const);
      if (sub.positionals.length > 0) {
        throw new CliError(
          `Unexpected argument for \`auth login\`: "${sub.positionals[0]}"`,
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      const noWait = getBoolFlag(sub.values, 'no-wait');
      const resume = getBoolFlag(sub.values, 'resume');
      if (noWait && resume) {
        throw new CliError(
          'Cannot combine `--no-wait` and `--resume`. Start login with `--no-wait`, then finish with `--resume`.',
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      return {
        kind: 'command',
        command: 'auth login',
        global,
        options: {
          noBrowser: getBoolFlag(sub.values, 'no-browser'),
          noWait,
          resume,
        },
      };
    }

    if (secondary === 'status') {
      const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {});
      if (sub.positionals.length > 0) {
        throw new CliError(
          `Unexpected argument for \`auth status\`: "${sub.positionals[0]}"`,
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      return {
        kind: 'command',
        command: 'auth status',
        global,
        options: {},
      };
    }

    if (secondary === 'logout') {
      const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {
        force: { type: 'boolean' },
      } as const);
      if (sub.positionals.length > 0) {
        throw new CliError(
          `Unexpected argument for \`auth logout\`: "${sub.positionals[0]}"`,
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      return {
        kind: 'command',
        command: 'auth logout',
        global,
        options: { force: getBoolFlag(sub.values, 'force') },
      };
    }

    throw new CliError(
      `Unknown auth subcommand: "${secondary ?? ''}". Expected login, status, or logout.`,
      { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
    );
  }

  if (primary === 'brand-kits') {
    if (secondary !== 'list') {
      throw new CliError(
        `Unknown brand-kits subcommand: "${secondary ?? ''}". Expected list.`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {});
    if (sub.positionals.length > 0) {
      throw new CliError(
        `Unexpected argument for \`brand-kits list\`: "${sub.positionals[0]}"`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    return {
      kind: 'command',
      command: 'brand-kits list',
      global,
      options: {},
    };
  }

  if (primary === 'assets') {
    if (secondary !== 'list') {
      throw new CliError(
        `Unknown assets subcommand: "${secondary ?? ''}". Expected list.`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {
      type: { type: 'string' },
    } as const);
    if (sub.positionals.length > 0) {
      throw new CliError(
        `Unexpected argument for \`assets list\`: "${sub.positionals[0]}"`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    const rawType = getStringFlag(sub.values, 'type');
    let assetType: CliAssetType | undefined;
    if (rawType !== undefined) {
      const normalized = rawType.trim().toLowerCase();
      if (!(VALID_ASSET_TYPES as readonly string[]).includes(normalized)) {
        throw new CliError(
          `Invalid --type "${rawType}". Expected one of: ${VALID_ASSET_TYPES.join(', ')}.`,
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      assetType = normalized as CliAssetType;
    }
    return {
      kind: 'command',
      command: 'assets list',
      global,
      options: {
        ...(assetType ? { type: assetType } : {}),
      },
    };
  }

  if (primary === 'avatars') {
    if (secondary !== 'list') {
      throw new CliError(
        `Unknown avatars subcommand: "${secondary ?? ''}". Expected list.`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {});
    if (sub.positionals.length > 0) {
      throw new CliError(
        `Unexpected argument for \`avatars list\`: "${sub.positionals[0]}"`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    return {
      kind: 'command',
      command: 'avatars list',
      global,
      options: {},
    };
  }

  if (primary === 'generate') {
    const rawSubArgs = dropLeadingPositionals(restAfterGlobal, 1);
    const { brandKit, remaining: afterBrand } = extractBrandKitFlag(rawSubArgs);
    const { faces, remaining } = extractFaceFlags(afterBrand);
    const sub = parseStrict(remaining, {
      prompt: { type: 'string' },
      variants: { type: 'string' },
      tier: { type: 'string' },
      style: { type: 'string' },
      'project-id': { type: 'string' },
      out: { type: 'string' },
      'idempotency-key': { type: 'string' },
      'face-asset': { type: 'string', multiple: true },
      'brand-photo': { type: 'string', multiple: true },
      avatar: { type: 'string' },
      expression: { type: 'string' },
      logo: { type: 'string' },
      'logo-asset': { type: 'string' },
      screenshot: { type: 'string' },
      'screenshot-asset': { type: 'string' },
      inspire: { type: 'string' },
      headline: { type: 'string' },
      'no-text': { type: 'boolean' },
      flat: { type: 'boolean' },
    } as const);

    if (sub.positionals.length > 0) {
      throw new CliError(
        `Unexpected positional argument for \`generate\`: "${sub.positionals[0]}"`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const prompt = getStringFlag(sub.values, 'prompt')?.trim();
    if (!prompt) {
      throw new CliError('`generate` requires --prompt <text>.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const rawVariants = getStringFlag(sub.values, 'variants');
    const variants = rawVariants
      ? parsePositiveInt(rawVariants, '--variants', 1, 4)
      : 1;

    const rawTier = getStringFlag(sub.values, 'tier') ?? 'standard';
    if (!(VALID_TIERS as readonly string[]).includes(rawTier)) {
      throw new CliError(
        `Invalid --tier "${rawTier}". Expected one of: ${VALID_TIERS.join(', ')}.`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawStyle = getStringFlag(sub.values, 'style');
    if (rawStyle && !(VALID_STYLES as readonly string[]).includes(rawStyle)) {
      throw new CliError(
        `Invalid --style "${rawStyle}". Expected one of: ${VALID_STYLES.join(', ')}.`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const headline = getStringFlag(sub.values, 'headline')?.trim();
    if (headline && headline.length > 80) {
      throw new CliError('`--headline` must be at most 80 characters.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const faceAssets = normalizeAssetIdList(
      getStringArrayFlag(sub.values, 'face-asset'),
      '--face-asset'
    );
    const brandPhotos = normalizeAssetIdList(
      getStringArrayFlag(sub.values, 'brand-photo'),
      '--brand-photo'
    );
    const rawAvatar = getStringFlag(sub.values, 'avatar');
    const avatar =
      rawAvatar !== undefined ? normalizeAvatarRef(rawAvatar) : undefined;

    const rawExpression = getStringFlag(sub.values, 'expression');
    let expression: CliExpressionTag | undefined;
    if (rawExpression !== undefined) {
      const normalizedExpr = rawExpression.trim().toLowerCase();
      if (!(EXPRESSION_TAGS as readonly string[]).includes(normalizedExpr)) {
        throw new CliError(
          `Invalid --expression "${sanitizeTerminalText(rawExpression)}". Expected one of: ${EXPRESSION_TAGS.join(', ')}.`,
          {
            code: 'INVALID_ASSETS',
            exitCode: EXIT_CODES.USAGE,
          }
        );
      }
      if (!avatar) {
        throw new CliError(
          '`--expression` requires `--avatar <id|name>`.',
          {
            code: 'INVALID_ASSETS',
            exitCode: EXIT_CODES.USAGE,
          }
        );
      }
      expression = normalizedExpr as CliExpressionTag;
    }

    const totalFaceRefs = faces.length + faceAssets.length + brandPhotos.length;
    if (totalFaceRefs > 3) {
      throw new CliError(
        `At most 3 total face references are allowed across --face, --face-asset, and --brand-photo (got ${totalFaceRefs}).`,
        {
          code: 'INVALID_ASSETS',
          exitCode: EXIT_CODES.USAGE,
        }
      );
    }
    if (avatar && totalFaceRefs >= 3) {
      throw new CliError(
        `Cannot combine \`--avatar\` with ${totalFaceRefs} explicit face references (--face / --face-asset / --brand-photo). At most 2 explicit face references are allowed alongside \`--avatar\`.`,
        {
          code: 'INVALID_ASSETS',
          exitCode: EXIT_CODES.USAGE,
        }
      );
    }

    const rawLogo = getStringFlag(sub.values, 'logo');
    const logo = rawLogo?.trim();
    const rawLogoAsset = getStringFlag(sub.values, 'logo-asset');
    const logoAsset =
      rawLogoAsset !== undefined
        ? normalizeAssetId(rawLogoAsset, '--logo-asset')
        : undefined;

    const rawScreenshot = getStringFlag(sub.values, 'screenshot');
    const screenshot = rawScreenshot?.trim();
    const rawScreenshotAsset = getStringFlag(sub.values, 'screenshot-asset');
    const screenshotAsset =
      rawScreenshotAsset !== undefined
        ? normalizeAssetId(rawScreenshotAsset, '--screenshot-asset')
        : undefined;

    const inspire = getStringFlag(sub.values, 'inspire')?.trim();
    const flat = getBoolFlag(sub.values, 'flat');
    const noText = getBoolFlag(sub.values, 'no-text');

    if (rawLogo !== undefined && logoAsset) {
      throw new CliError(
        'Cannot combine `--logo` and `--logo-asset`. Choose either a local file path or a saved asset ID.',
        { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
      );
    }
    if (rawScreenshot !== undefined && screenshotAsset) {
      throw new CliError(
        'Cannot combine `--screenshot` and `--screenshot-asset`. Choose either a local file path or a saved asset ID.',
        { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
      );
    }
    if (flat && (logoAsset || screenshotAsset)) {
      throw new CliError(
        'Cannot combine `--flat` with `--logo-asset` or `--screenshot-asset`. Saved overlay assets require layered mode.',
        { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
      );
    }

    return {
      kind: 'command',
      command: 'generate',
      global,
      options: {
        prompt,
        variants,
        tier: rawTier as GenerationTier,
        ...(rawStyle ? { style: rawStyle as ThumbnailStyle } : {}),
        ...(getStringFlag(sub.values, 'project-id')
          ? { projectId: getStringFlag(sub.values, 'project-id') }
          : {}),
        ...(brandKit !== undefined ? { brandKit } : {}),
        ...(getStringFlag(sub.values, 'out')
          ? { outDir: getStringFlag(sub.values, 'out') }
          : {}),
        ...(getStringFlag(sub.values, 'idempotency-key')
          ? { idempotencyKey: getStringFlag(sub.values, 'idempotency-key') }
          : {}),
        ...(faces.length > 0 ? { faces } : {}),
        ...(faceAssets.length > 0 ? { faceAssets } : {}),
        ...(brandPhotos.length > 0 ? { brandPhotos } : {}),
        ...(avatar ? { avatar } : {}),
        ...(expression ? { expression } : {}),
        ...(logo ? { logo } : {}),
        ...(logoAsset ? { logoAsset } : {}),
        ...(screenshot ? { screenshot } : {}),
        ...(screenshotAsset ? { screenshotAsset } : {}),
        ...(inspire ? { inspire } : {}),
        ...(headline ? { headline } : {}),
        ...(noText ? { noText: true } : {}),
        ...(flat ? { flat: true } : {}),
      },
    };
  }

  if (primary === 'projects') {
    if (secondary === 'list') {
      const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {
        page: { type: 'string' },
        limit: { type: 'string' },
        search: { type: 'string' },
      } as const);
      if (sub.positionals.length > 0) {
        throw new CliError(
          `Unexpected argument for \`projects list\`: "${sub.positionals[0]}"`,
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      const rawPage = getStringFlag(sub.values, 'page');
      const rawLimit = getStringFlag(sub.values, 'limit');
      return {
        kind: 'command',
        command: 'projects list',
        global,
        options: {
          ...(rawPage ? { page: parsePositiveInt(rawPage, '--page', 1, 10000) } : {}),
          ...(rawLimit ? { limit: parsePositiveInt(rawLimit, '--limit', 1, 100) } : {}),
          ...(getStringFlag(sub.values, 'search')
            ? { search: getStringFlag(sub.values, 'search') }
            : {}),
        },
      };
    }

    if (secondary === 'get') {
      const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {});
      const id = sub.positionals[0]?.trim();
      if (!id || sub.positionals.length > 1) {
        throw new CliError('`projects get` requires exactly one <projectId>.', {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        });
      }
      return {
        kind: 'command',
        command: 'projects get',
        global,
        options: { id },
      };
    }

    if (secondary === 'create') {
      const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 2), {
        name: { type: 'string' },
        description: { type: 'string' },
        'parent-id': { type: 'string' },
      } as const);
      if (sub.positionals.length > 0) {
        throw new CliError(
          `Unexpected argument for \`projects create\`: "${sub.positionals[0]}"`,
          { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
        );
      }
      const name = getStringFlag(sub.values, 'name')?.trim();
      if (!name) {
        throw new CliError('`projects create` requires --name <name>.', {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        });
      }
      return {
        kind: 'command',
        command: 'projects create',
        global,
        options: {
          name,
          ...(getStringFlag(sub.values, 'description')
            ? { description: getStringFlag(sub.values, 'description') }
            : {}),
          ...(getStringFlag(sub.values, 'parent-id')
            ? { parentProjectId: getStringFlag(sub.values, 'parent-id') }
            : {}),
        },
      };
    }

    throw new CliError(
      `Unknown projects subcommand: "${secondary ?? ''}". Expected list, get, or create.`,
      { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
    );
  }

  if (primary === 'export') {
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 1), {
      out: { type: 'string' },
      width: { type: 'string' },
      height: { type: 'string' },
    } as const);
    const id = sub.positionals[0]?.trim();
    if (!id || sub.positionals.length > 1) {
      throw new CliError('`export` requires exactly one <thumbnailId>.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const outPath = getStringFlag(sub.values, 'out')?.trim();
    if (!outPath) {
      throw new CliError('`export` requires --out <file.png>.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const rawW = getStringFlag(sub.values, 'width');
    const rawH = getStringFlag(sub.values, 'height');
    return {
      kind: 'command',
      command: 'export',
      global,
      options: {
        id,
        outPath,
        ...(rawW ? { width: parsePositiveInt(rawW, '--width', 256, 3840) } : {}),
        ...(rawH ? { height: parsePositiveInt(rawH, '--height', 256, 3840) } : {}),
      },
    };
  }

  if (primary === 'edit') {
    const VALID_SCOPES = new Set([
      'text',
      'scrim',
      'logo',
      'screenshot',
      'callout',
      'social-card',
      'expression',
      'bg',
      'relight',
    ]);
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 1), {
      scope: { type: 'string' },
      text: { type: 'string' },
      preset: { type: 'string' },
      lane: { type: 'string' },
      'accent-word': { type: 'string' },
      'accent-color': { type: 'string' },
      'pill-color': { type: 'string' },
      tilt: { type: 'string' },
      italic: { type: 'boolean' },
      'lift-shadow': { type: 'boolean' },
      'stroke-weight': { type: 'string' },
      'fill-style': { type: 'string' },
      emphasis: { type: 'string' },
      'shadow-style': { type: 'string' },
      'stroke-style': { type: 'string' },
      'case-style': { type: 'string' },
      'text-depth': { type: 'string' },
      'font-family': { type: 'string' },
      'accent-decoration': { type: 'string' },
      'sub-badge-style': { type: 'string' },
      'frame-style': { type: 'string' },
      'frame-color': { type: 'string' },
      theme: { type: 'string' },
      'text-mode': { type: 'string' },
      'sub-badge': { type: 'string' },
      quote: { type: 'string' },
      author: { type: 'string' },
      handle: { type: 'string' },
      'badge-label': { type: 'string' },
      verified: { type: 'boolean' },
      'no-verified': { type: 'boolean' },
      'scrim-opacity': { type: 'string' },
      'scrim-direction': { type: 'string' },
      'scrim-color': { type: 'string' },
      asset: { type: 'string' },
      remove: { type: 'boolean' },
      'callout-style': { type: 'string' },
      color: { type: 'string' },
      x: { type: 'string' },
      y: { type: 'string' },
      width: { type: 'string' },
      height: { type: 'string' },
      prompt: { type: 'string' },
      tier: { type: 'string' },
      out: { type: 'string' },
      'idempotency-key': { type: 'string' },
    } as const);

    const id = sub.positionals[0]?.trim();
    if (!id || sub.positionals.length > 1) {
      throw new CliError('`edit` requires exactly one <thumbnailId>.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const scope = getStringFlag(sub.values, 'scope')?.trim().toLowerCase();
    if (!scope || !VALID_SCOPES.has(scope)) {
      throw new CliError(
        '`edit` requires --scope <text|scrim|logo|screenshot|callout|social-card|expression|bg|relight>.',
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const parseUnit = (flag: string): number | undefined => {
      const raw = getStringFlag(sub.values, flag);
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        throw new CliError(`--${flag} must be a number between 0 and 1.`, {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        });
      }
      return n;
    };

    const rawTier = getStringFlag(sub.values, 'tier');
    if (rawTier && !(VALID_TIERS as readonly string[]).includes(rawTier)) {
      throw new CliError(
        `Invalid --tier "${rawTier}". Expected one of: ${VALID_TIERS.join(', ')}.`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawTilt = getStringFlag(sub.values, 'tilt');
    let tilt: number | undefined;
    if (rawTilt !== undefined) {
      const n = Number(rawTilt);
      if (!Number.isFinite(n) || n < -15 || n > 15) {
        throw new CliError('--tilt must be a number between -15 and 15.', {
          code: 'INVALID_ARGUMENTS',
          exitCode: EXIT_CODES.USAGE,
        });
      }
      tilt = n;
    }

    const rawTextDepth = getStringFlag(sub.values, 'text-depth')?.trim().toLowerCase();
    if (
      rawTextDepth !== undefined &&
      rawTextDepth !== 'front' &&
      rawTextDepth !== 'behind-subject'
    ) {
      throw new CliError(
        `Invalid --text-depth "${rawTextDepth}". Expected "front" or "behind-subject".`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawAccentDec = getStringFlag(sub.values, 'accent-decoration')?.trim().toLowerCase();
    if (
      rawAccentDec !== undefined &&
      rawAccentDec !== 'none' &&
      rawAccentDec !== 'brush-underline'
    ) {
      throw new CliError(
        `Invalid --accent-decoration "${rawAccentDec}". Expected "none" or "brush-underline".`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawBadgeStyle = getStringFlag(sub.values, 'sub-badge-style')?.trim().toLowerCase();
    if (
      rawBadgeStyle !== undefined &&
      rawBadgeStyle !== 'pill' &&
      rawBadgeStyle !== 'jagged-brush' &&
      rawBadgeStyle !== 'editorial-card'
    ) {
      throw new CliError(
        `Invalid --sub-badge-style "${rawBadgeStyle}". Expected "pill", "jagged-brush", or "editorial-card".`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawFrameStyle = getStringFlag(sub.values, 'frame-style')?.trim().toLowerCase();
    if (
      rawFrameStyle !== undefined &&
      rawFrameStyle !== 'none' &&
      rawFrameStyle !== 'outer-border' &&
      rawFrameStyle !== 'header-bar' &&
      rawFrameStyle !== 'editorial-card'
    ) {
      throw new CliError(
        `Invalid --frame-style "${rawFrameStyle}". Expected "none", "outer-border", "header-bar", or "editorial-card".`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawTheme = getStringFlag(sub.values, 'theme')?.trim().toLowerCase();
    if (rawTheme !== undefined && rawTheme !== 'dark' && rawTheme !== 'light') {
      throw new CliError(
        `Invalid --theme "${rawTheme}". Expected "dark" or "light".`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const rawTextMode = getStringFlag(sub.values, 'text-mode')?.trim().toLowerCase();
    if (
      rawTextMode !== undefined &&
      rawTextMode !== 'headline' &&
      rawTextMode !== 'none'
    ) {
      throw new CliError(
        `Invalid --text-mode "${rawTextMode}". Expected "headline" or "none".`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const wantsVerified = getBoolFlag(sub.values, 'verified');
    const wantsNoVerified = getBoolFlag(sub.values, 'no-verified');
    if (wantsVerified && wantsNoVerified) {
      throw new CliError(
        'Cannot pass both --verified and --no-verified on the same edit.',
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }

    const scrimOpacity = parseUnit('scrim-opacity');
    const x = parseUnit('x');
    const y = parseUnit('y');
    const width = parseUnit('width');
    const height = parseUnit('height');

    return {
      kind: 'command',
      command: 'edit',
      global,
      options: {
        id,
        scope: scope as
          | 'text'
          | 'scrim'
          | 'logo'
          | 'screenshot'
          | 'callout'
          | 'expression'
          | 'bg'
          | 'relight',
        ...(getStringFlag(sub.values, 'text') ? { text: getStringFlag(sub.values, 'text') } : {}),
        ...(getStringFlag(sub.values, 'preset') ? { preset: getStringFlag(sub.values, 'preset') } : {}),
        ...(getStringFlag(sub.values, 'lane') ? { lane: getStringFlag(sub.values, 'lane') } : {}),
        ...(getStringFlag(sub.values, 'accent-word')
          ? { accentWord: getStringFlag(sub.values, 'accent-word') }
          : {}),
        ...(getStringFlag(sub.values, 'accent-color')
          ? { accentColor: getStringFlag(sub.values, 'accent-color') }
          : {}),
        ...(getStringFlag(sub.values, 'pill-color')
          ? { pillColor: getStringFlag(sub.values, 'pill-color') }
          : {}),
        ...(tilt !== undefined ? { tilt } : {}),
        ...(getBoolFlag(sub.values, 'italic') ? { italic: true } : {}),
        ...(getBoolFlag(sub.values, 'lift-shadow') ? { liftShadow: true } : {}),
        ...(getStringFlag(sub.values, 'stroke-weight')
          ? { strokeWeight: getStringFlag(sub.values, 'stroke-weight') }
          : {}),
        ...(getStringFlag(sub.values, 'fill-style')
          ? { fillStyle: getStringFlag(sub.values, 'fill-style') }
          : {}),
        ...(getStringFlag(sub.values, 'emphasis')
          ? { emphasisStrategy: getStringFlag(sub.values, 'emphasis') }
          : {}),
        ...(getStringFlag(sub.values, 'shadow-style')
          ? { shadowStyle: getStringFlag(sub.values, 'shadow-style') }
          : {}),
        ...(getStringFlag(sub.values, 'stroke-style')
          ? { strokeStyle: getStringFlag(sub.values, 'stroke-style') }
          : {}),
        ...(getStringFlag(sub.values, 'case-style')
          ? { caseStyle: getStringFlag(sub.values, 'case-style') }
          : {}),
        ...(rawTextDepth !== undefined ? { textDepth: rawTextDepth } : {}),
        ...(getStringFlag(sub.values, 'font-family')
          ? { fontFamily: getStringFlag(sub.values, 'font-family') }
          : {}),
        ...(rawAccentDec !== undefined ? { accentDecoration: rawAccentDec } : {}),
        ...(rawBadgeStyle !== undefined ? { subBadgeStyle: rawBadgeStyle } : {}),
        ...(rawFrameStyle !== undefined ? { frameStyle: rawFrameStyle } : {}),
        ...(getStringFlag(sub.values, 'frame-color')
          ? { frameColor: getStringFlag(sub.values, 'frame-color') }
          : {}),
        ...(rawTheme !== undefined ? { theme: rawTheme } : {}),
        ...(rawTextMode !== undefined ? { textMode: rawTextMode } : {}),
        ...(getStringFlag(sub.values, 'sub-badge') !== undefined
          ? { subBadge: getStringFlag(sub.values, 'sub-badge') }
          : {}),
        ...(getStringFlag(sub.values, 'quote') !== undefined
          ? { quote: getStringFlag(sub.values, 'quote') }
          : {}),
        ...(getStringFlag(sub.values, 'author') !== undefined
          ? { author: getStringFlag(sub.values, 'author') }
          : {}),
        ...(getStringFlag(sub.values, 'handle') !== undefined
          ? { handle: getStringFlag(sub.values, 'handle') }
          : {}),
        ...(getStringFlag(sub.values, 'badge-label') !== undefined
          ? { badgeLabel: getStringFlag(sub.values, 'badge-label') }
          : {}),
        ...(wantsVerified
          ? { verified: true }
          : wantsNoVerified
            ? { verified: false }
            : {}),
        ...(scrimOpacity !== undefined ? { scrimOpacity } : {}),
        ...(getStringFlag(sub.values, 'scrim-direction')
          ? { scrimDirection: getStringFlag(sub.values, 'scrim-direction') }
          : {}),
        ...(getStringFlag(sub.values, 'scrim-color')
          ? { scrimColor: getStringFlag(sub.values, 'scrim-color') }
          : {}),
        ...(getStringFlag(sub.values, 'asset') ? { asset: getStringFlag(sub.values, 'asset') } : {}),
        ...(getBoolFlag(sub.values, 'remove') ? { remove: true } : {}),
        ...(getStringFlag(sub.values, 'callout-style')
          ? { calloutStyle: getStringFlag(sub.values, 'callout-style') }
          : {}),
        ...(getStringFlag(sub.values, 'color') ? { color: getStringFlag(sub.values, 'color') } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(getStringFlag(sub.values, 'prompt') ? { prompt: getStringFlag(sub.values, 'prompt') } : {}),
        ...(rawTier ? { tier: rawTier as GenerationTier } : {}),
        ...(getStringFlag(sub.values, 'out') ? { outPath: getStringFlag(sub.values, 'out') } : {}),
        ...(getStringFlag(sub.values, 'idempotency-key')
          ? { idempotencyKey: getStringFlag(sub.values, 'idempotency-key') }
          : {}),
      },
    };
  }

  if (primary === 'preview') {
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 1), {
      'feed-mock': { type: 'boolean' },
      out: { type: 'string' },
      title: { type: 'string' },
      duration: { type: 'string' },
    } as const);
    const id = sub.positionals[0]?.trim();
    if (!id || sub.positionals.length > 1) {
      throw new CliError('`preview` requires exactly one <thumbnailId>.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }
    if (!getBoolFlag(sub.values, 'feed-mock')) {
      throw new CliError('`preview` currently requires --feed-mock.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const outPath = getStringFlag(sub.values, 'out')?.trim();
    if (!outPath) {
      throw new CliError('`preview` requires --out <file.png>.', {
        code: 'INVALID_ARGUMENTS',
        exitCode: EXIT_CODES.USAGE,
      });
    }
    return {
      kind: 'command',
      command: 'preview',
      global,
      options: {
        id,
        outPath,
        feedMock: true,
        ...(getStringFlag(sub.values, 'title') ? { title: getStringFlag(sub.values, 'title') } : {}),
        ...(getStringFlag(sub.values, 'duration')
          ? { duration: getStringFlag(sub.values, 'duration') }
          : {}),
      },
    };
  }

  if (primary === 'editor-command') {
    const sub = parseStrict(dropLeadingPositionals(restAfterGlobal, 1), {
      prompt: { type: 'string' },
      context: { type: 'string' },
    } as const);
    if (sub.positionals.length > 0) {
      throw new CliError(
        `Unexpected positional argument for \`editor-command\`: "${sub.positionals[0]}"`,
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    const prompt = getStringFlag(sub.values, 'prompt')?.trim();
    const contextJson = getStringFlag(sub.values, 'context')?.trim();
    if (!prompt || !contextJson) {
      throw new CliError(
        '`editor-command` requires --prompt <text> and --context <json>.',
        { code: 'INVALID_ARGUMENTS', exitCode: EXIT_CODES.USAGE }
      );
    }
    return {
      kind: 'command',
      command: 'editor-command',
      global,
      options: { prompt, contextJson },
    };
  }

  throw new CliError(
    `Unknown command: "${primary}". Run \`thumpiks --help\` for usage.`,
    { code: 'UNKNOWN_COMMAND', exitCode: EXIT_CODES.USAGE }
  );
}
