import { CLI_VERSION, DEFAULT_API_URL, EXIT_CODES } from './constants.js';
import { HELP_TEXT, parseCliArgs } from './args.js';
import { openBrowser as defaultOpenBrowser } from './browser.js';
import {
  listStoredCredentialOrigins,
  resolveActiveCredential,
} from './credentials.js';
import { CliError, isCliError } from './errors.js';
import { ThumPiksHttpClient } from './http.js';
import { createOutputWriter } from './output.js';
import { normalizeApiOrigin } from './url.js';
import {
  runAuthLogin,
  runAuthLogout,
  runAuthStatus,
} from './commands/auth.js';
import { runBrandKitsList } from './commands/brand-kits.js';
import { runAssetsList } from './commands/assets.js';
import { runAvatarsList } from './commands/avatars.js';
import { runGenerate } from './commands/generate.js';
import {
  runProjectsCreate,
  runProjectsGet,
  runProjectsList,
} from './commands/projects.js';
import { runExport } from './commands/export.js';
import { runEdit } from './commands/edit.js';
import { runPreview } from './commands/preview.js';
import { runEditorCommand } from './commands/editor-command.js';

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  isStdinTTY: boolean;
  isStderrTTY: boolean;
  isStdoutTTY: boolean;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  fetchImpl?: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  openBrowser: (url: string) => boolean;
}

function defaultDeps(overrides: Partial<CliDeps>): CliDeps {
  return {
    env: overrides.env ?? process.env,
    platform: overrides.platform ?? process.platform,
    isStdinTTY: overrides.isStdinTTY ?? Boolean(process.stdin.isTTY),
    isStderrTTY: overrides.isStderrTTY ?? Boolean(process.stderr.isTTY),
    isStdoutTTY: overrides.isStdoutTTY ?? Boolean(process.stdout.isTTY),
    stdout: overrides.stdout ?? (chunk => process.stdout.write(chunk)),
    stderr: overrides.stderr ?? (chunk => process.stderr.write(chunk)),
    fetchImpl: overrides.fetchImpl,
    sleep: overrides.sleep ?? (ms => new Promise(r => setTimeout(r, ms))),
    now: overrides.now ?? (() => Date.now()),
    openBrowser: overrides.openBrowser ?? (url => defaultOpenBrowser(url)),
  };
}

export async function runCli(
  argv: string[],
  overrides: Partial<CliDeps> = {}
): Promise<number> {
  const deps = defaultDeps(overrides);
  const rawJsonHint = argv.includes('--json') || !deps.isStdoutTTY;
  const rawQuietHint = argv.includes('--quiet');
  let commandLabel = 'thumpiks';
  let output = createOutputWriter({
    jsonMode: rawJsonHint,
    quiet: rawQuietHint,
    stdout: deps.stdout,
    stderr: deps.stderr,
  });

  try {
    const parsed = parseCliArgs(argv);
    output = createOutputWriter({
      jsonMode: parsed.global.json || !deps.isStdoutTTY,
      quiet: parsed.global.quiet,
      stdout: deps.stdout,
      stderr: deps.stderr,
    });

    if (parsed.kind === 'help') {
      deps.stdout(HELP_TEXT);
      return EXIT_CODES.OK;
    }

    if (parsed.kind === 'version') {
      if (parsed.global.json) {
        output.emitSuccess('version', { version: CLI_VERSION });
      } else {
        deps.stdout(`${CLI_VERSION}\n`);
      }
      return EXIT_CODES.OK;
    }

    commandLabel = parsed.command;
    const rawApiUrl =
      parsed.global.apiUrl ?? deps.env.THUMPIKS_API_URL ?? DEFAULT_API_URL;
    const apiOrigin = normalizeApiOrigin(rawApiUrl);

    if (
      parsed.command === 'auth login' ||
      parsed.command === 'auth status' ||
      parsed.command === 'auth logout'
    ) {
      const authCtx = {
        apiOrigin,
        env: deps.env,
        platform: deps.platform,
        isStdinTTY: deps.isStdinTTY,
        isStderrTTY: deps.isStderrTTY,
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
        now: deps.now,
        openBrowser: deps.openBrowser,
        output,
      };
      if (parsed.command === 'auth login') {
        return await runAuthLogin(authCtx, parsed.options);
      }
      if (parsed.command === 'auth status') {
        return await runAuthStatus(authCtx);
      }
      return await runAuthLogout(authCtx, parsed.options);
    }

    const active = await resolveActiveCredential(apiOrigin, {
      env: deps.env,
      platform: deps.platform,
      onWarn: msg => output.warn(msg),
    });

    if (!active) {
      const otherOrigins = (
        await listStoredCredentialOrigins({
          env: deps.env,
          platform: deps.platform,
        })
      ).filter(o => o !== apiOrigin);
      const hint =
        otherOrigins.length > 0
          ? ` Saved credentials exist for: ${otherOrigins.join(', ')}. Pass --api-url <origin> or set THUMPIKS_API_URL.`
          : '';
      throw new CliError(
        `Not authenticated for ${apiOrigin}. Run \`thumpiks auth login\` or set THUMPIKS_API_KEY.${hint}`,
        {
          code: 'AUTH_REQUIRED',
          exitCode: EXIT_CODES.AUTH,
          ...(otherOrigins.length > 0
            ? { details: { configuredOrigins: otherOrigins } }
            : {}),
        }
      );
    }

    const client = new ThumPiksHttpClient({
      apiOrigin,
      token: active.token,
      fetchImpl: deps.fetchImpl,
    });

    switch (parsed.command) {
      case 'brand-kits list':
        return await runBrandKitsList(client, output);
      case 'assets list':
        return await runAssetsList(client, output, parsed.options);
      case 'avatars list':
        return await runAvatarsList(client, output);
      case 'generate':
        return await runGenerate(client, output, parsed.options);
      case 'projects list':
        return await runProjectsList(client, output, parsed.options);
      case 'projects get':
        return await runProjectsGet(client, output, parsed.options);
      case 'projects create':
        return await runProjectsCreate(client, output, parsed.options);
      case 'export':
        return await runExport(client, output, parsed.options);
      case 'edit':
        return await runEdit(client, output, parsed.options);
      case 'preview':
        return await runPreview(client, output, parsed.options);
      case 'editor-command':
        return await runEditorCommand(client, output, parsed.options);
    }
  } catch (err) {
    const cliErr = isCliError(err)
      ? err
      : new CliError(err instanceof Error ? err.message : String(err), {
          code: 'UNEXPECTED_ERROR',
          exitCode: EXIT_CODES.ERROR,
          cause: err,
        });
    output.emitError(commandLabel, cliErr);
    return cliErr.exitCode;
  }
}
