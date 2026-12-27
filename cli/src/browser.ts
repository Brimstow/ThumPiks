import { spawn } from 'node:child_process';
import { validateVerificationUrl } from './url.js';

export interface ShouldAutoOpenOptions {
  noBrowser?: boolean;
  json?: boolean;
  isStdinTTY?: boolean;
  isStderrTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export function shouldAutoOpenBrowser(opts: ShouldAutoOpenOptions): boolean {
  if (opts.noBrowser || opts.json) return false;
  if (!opts.isStdinTTY || !opts.isStderrTTY) return false;

  const env = opts.env ?? process.env;
  if (env.CI || env.DEBIAN_FRONTEND === 'noninteractive') return false;
  if (env.NODE_ENV === 'test' || env.VITEST) return false;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;

  const platform = opts.platform ?? process.platform;
  if (platform === 'linux') {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY && !env.MIR_SOCKET) {
      return false;
    }
  }

  return true;
}

export interface OpenBrowserOptions {
  expectedOrigin?: string;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
}

export function openBrowser(
  rawUrl: string,
  options: OpenBrowserOptions = {}
): boolean {
  let safeUrl: string;
  try {
    safeUrl = validateVerificationUrl(rawUrl, options.expectedOrigin);
  } catch {
    return false;
  }

  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawnImpl ?? spawn;

  const spawnOptions = {
    detached: true,
    stdio: 'ignore' as const,
    shell: false,
    windowsHide: true,
  };

  let command: string;
  let args: string[];

  if (platform === 'win32') {
    command = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', safeUrl];
  } else if (platform === 'darwin') {
    command = 'open';
    args = [safeUrl];
  } else {
    command = 'xdg-open';
    args = [safeUrl];
  }

  try {
    const child = spawnFn(command, args, spawnOptions);
    child.once('error', () => {
      // Browser auto-open is strictly best-effort; URL + code are always printed.
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}
