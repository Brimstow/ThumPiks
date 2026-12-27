import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EXIT_CODES } from './constants.js';
import { CliError } from './errors.js';

const WIN32_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WIN32_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_BACKOFF_MS = [20, 50, 100, 180, 250];
const HALF_WRITTEN_GRACE_MS = 2_000;
const FOREIGN_HOST_STALE_MS = 60_000;
const LOCK_RETRY_MS = 40;
const LOCK_TIMEOUT_MS = 5_000;

interface LockPayload {
  pid: number;
  token: string;
  host: string;
  createdAt: number;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ESRCH') {
      return false;
    }
    // EPERM (process owned by another user) or any unexpected error -> fail-safe ALIVE
    return true;
  }
}

function parseLockPayload(raw: string): LockPayload | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.host === 'string' &&
      typeof parsed.createdAt === 'number'
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        host: parsed.host,
        createdAt: parsed.createdAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function tryReclaimStaleLock(lockPath: string): Promise<boolean> {
  let st;
  let raw = '';
  try {
    st = await fs.stat(lockPath);
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err) {
    return getErrCode(err) === 'ENOENT';
  }

  const now = Date.now();
  const payload = parseLockPayload(raw);
  let isStale = false;

  if (!payload) {
    // Allow creator time between open('wx') and write+close before treating empty/corrupt lock as stale
    isStale = now - st.mtimeMs > HALF_WRITTEN_GRACE_MS;
  } else if (payload.host === os.hostname()) {
    // Never steal a lock on the same host solely due to age while its owner PID is still alive
    isStale = !isPidAlive(payload.pid);
  } else {
    isStale = now - Math.max(st.mtimeMs, payload.createdAt) > FOREIGN_HOST_STALE_MS;
  }

  if (!isStale) {
    return false;
  }

  // TOCTOU-safe reclamation: rename to unique tombstone, verify token matches observed snapshot, then unlink
  const tombstone = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    await fs.rename(lockPath, tombstone);
  } catch {
    return false;
  }

  try {
    const tombstoneRaw = await fs.readFile(tombstone, 'utf8');
    const tombstonePayload = parseLockPayload(tombstoneRaw);
    if (
      payload &&
      tombstonePayload &&
      tombstonePayload.token !== payload.token
    ) {
      // A new owner won the lock right before rename; restore best-effort and do not delete it
      await fs.rename(tombstone, lockPath).catch(() => {});
      return false;
    }
    await fs.unlink(tombstone).catch(() => {});
    return true;
  } catch {
    await fs.unlink(tombstone).catch(() => {});
    return true;
  }
}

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

  const myToken = randomBytes(16).toString('hex');
  const myPayload: LockPayload = {
    pid: process.pid,
    token: myToken,
    host: os.hostname(),
    createdAt: Date.now(),
  };

  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(myPayload), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      acquired = true;
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
        await fs.unlink(lockPath).catch(() => {});
        throw err;
      }
      const code = getErrCode(err);
      if (code !== 'EEXIST') {
        throw err;
      }
      const reclaimed = await tryReclaimStaleLock(lockPath);
      if (reclaimed) {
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
    // Ownership-verified release: only unlink if the lockfile still belongs to this acquisition
    try {
      const currentRaw = await fs.readFile(lockPath, 'utf8');
      const current = parseLockPayload(currentRaw);
      if (current?.token === myToken) {
        await fs.unlink(lockPath).catch(() => {});
      }
    } catch {
      // Lock already removed or unreadable; do not unlink an unknown owner's file
    }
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
