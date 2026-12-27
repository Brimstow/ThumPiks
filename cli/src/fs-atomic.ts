import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EXIT_CODES } from './constants.js';
import { CliError } from './errors.js';

const WIN32_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WIN32_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_BACKOFF_MS = [20, 50, 100, 180, 250];
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 40;
const LOCK_TIMEOUT_MS = 5_000;

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>
): Promise<T> {
  const dir = path.dirname(lockPath);
  await fs.mkdir(
    dir,
    process.platform !== 'win32'
      ? { recursive: true, mode: 0o700 }
      : { recursive: true }
  );

  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let handle: fs.FileHandle | undefined;
  while (!handle) {
    try {
      handle = await fs.open(lockPath, 'wx', 0o600);
    } catch (err) {
      if (getErrCode(err) !== 'EEXIST') {
        throw err;
      }
      // Reclaim stale lock left behind by a crashed CLI process
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CliError(
          `Timed out waiting for credentials lock at "${lockPath}". Retry in a moment.`,
          {
            code: 'CREDENTIALS_LOCK_TIMEOUT',
            exitCode: EXIT_CODES.ERROR,
            retryable: true,
          }
        );
      }
      await delay(LOCK_RETRY_MS);
    }
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
  }
}

function getErrCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function writeFileAtomic(
  destPath: string,
  data: Buffer | string,
  options: { mode?: number } = {}
): Promise<void> {
  const resolvedDest = path.resolve(destPath);
  const dir = path.dirname(resolvedDest);
  const base = path.basename(resolvedDest);
  const mode = options.mode;

  await fs.mkdir(
    dir,
    mode !== undefined && process.platform !== 'win32'
      ? { recursive: true, mode: 0o700 }
      : { recursive: true }
  );

  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'wx', mode);
    await handle.writeFile(buf);
    await handle.sync();
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
      handle = undefined;
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }

  await handle.close();

  try {
    if (process.platform === 'win32') {
      let attempt = 0;
      while (true) {
        try {
          await fs.rename(tmpPath, resolvedDest);
          break;
        } catch (err) {
          const code = getErrCode(err);
          const backoff = RENAME_BACKOFF_MS[attempt];
          if (code && WIN32_RETRYABLE_CODES.has(code) && backoff !== undefined) {
            attempt += 1;
            await delay(backoff);
            continue;
          }
          throw err;
        }
      }
    } else {
      await fs.rename(tmpPath, resolvedDest);
      if (mode !== undefined) {
        await fs.chmod(resolvedDest, mode).catch(() => {});
      }
    }
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function assertValidPathSegments(rawPath: string, resolved: string): void {
  if (!rawPath || rawPath.includes('\0')) {
    throw new CliError('Output path is invalid.', {
      code: 'INVALID_OUTPUT_PATH',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const base = path.basename(resolved);
  if (!base || base === '.' || base === '..') {
    throw new CliError(`Invalid output path: "${rawPath}"`, {
      code: 'INVALID_OUTPUT_PATH',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (WIN32_RESERVED_NAME_RE.test(base)) {
    throw new CliError(
      `Output path uses a reserved Windows device name: "${base}"`,
      {
        code: 'INVALID_OUTPUT_PATH',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }

  if (/[. ]$/.test(base)) {
    throw new CliError(
      `Output path must not end with a trailing dot or space: "${base}"`,
      {
        code: 'INVALID_OUTPUT_PATH',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }
}

export async function preflightOutputPath(
  targetPath: string,
  kind: 'file' | 'dir'
): Promise<string> {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    throw new CliError('Output path cannot be empty.', {
      code: 'INVALID_OUTPUT_PATH',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const resolved = path.resolve(trimmed);
  assertValidPathSegments(trimmed, resolved);

  let existingStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    existingStat = await fs.stat(resolved);
  } catch (err) {
    const code = getErrCode(err);
    if (code !== 'ENOENT') {
      throw new CliError(
        `Cannot access output path "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'INVALID_OUTPUT_PATH',
          exitCode: EXIT_CODES.USAGE,
          cause: err,
        }
      );
    }
  }

  if (kind === 'dir') {
    if (existingStat && !existingStat.isDirectory()) {
      throw new CliError(
        `Expected a directory for --out, but "${resolved}" is an existing file.`,
        {
          code: 'INVALID_OUTPUT_PATH',
          exitCode: EXIT_CODES.USAGE,
        }
      );
    }
    try {
      await fs.mkdir(resolved, { recursive: true });
      await fs.access(resolved, fsConstants.W_OK);
    } catch (err) {
      throw new CliError(
        `Output directory "${resolved}" is not writable.`,
        {
          code: 'INVALID_OUTPUT_PATH',
          exitCode: EXIT_CODES.USAGE,
          cause: err,
        }
      );
    }
    return resolved;
  }

  if (existingStat?.isDirectory()) {
    throw new CliError(
      `Expected a file path for --out, but "${resolved}" is an existing directory.`,
      {
        code: 'INVALID_OUTPUT_PATH',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }

  const parentDir = path.dirname(resolved);
  try {
    await fs.mkdir(parentDir, { recursive: true });
    await fs.access(parentDir, fsConstants.W_OK);
  } catch (err) {
    throw new CliError(
      `Parent directory "${parentDir}" is not writable.`,
      {
        code: 'INVALID_OUTPUT_PATH',
        exitCode: EXIT_CODES.USAGE,
        cause: err,
      }
    );
  }

  return resolved;
}
