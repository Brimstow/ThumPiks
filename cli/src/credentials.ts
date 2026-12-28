import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT_CODES } from './constants.js';
import { CliError } from './errors.js';
import { withFileLock, writeFileAtomic } from './fs-atomic.js';
import { normalizeApiOrigin } from './url.js';

export interface StoredCredential {
  token: string;
  keyPrefix: string;
  keyId?: string;
  name?: string;
  scopes?: string[];
  email?: string;
  createdAt: string;
}

export interface CredentialStoreFile {
  version: 1;
  origins: Record<string, StoredCredential>;
}

export interface ActiveCredential {
  source: 'env' | 'file';
  origin: string;
  token: string;
  keyPrefix: string;
  keyId?: string;
  name?: string;
  scopes?: string[];
  email?: string;
}

export interface CredentialOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onWarn?: (message: string) => void;
}

function getErrCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function resolveConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const override = env.THUMPIKS_CONFIG_DIR?.trim();
  if (override) {
    return override;
  }

  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || env.APPDATA?.trim() || os.homedir();
    return path.join(base, 'thumpiks');
  }

  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg || path.join(os.homedir(), '.config');
  return path.join(base, 'thumpiks');
}

export function resolveCredentialsPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(resolveConfigDir(env, platform), 'credentials.json');
}

function emptyStore(): CredentialStoreFile {
  return { version: 1, origins: {} };
}

function isValidStoredCredential(value: unknown): value is StoredCredential {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.token === 'string' &&
    obj.token.length > 0 &&
    typeof obj.keyPrefix === 'string' &&
    typeof obj.createdAt === 'string'
  );
}

export async function readCredentialStore(
  filePath: string,
  options: { platform?: NodeJS.Platform; onWarn?: (msg: string) => void } = {}
): Promise<CredentialStoreFile> {
  const platform = options.platform ?? process.platform;
  let raw: string;
  try {
    if (platform !== 'win32') {
      const stat = await fs.stat(filePath);
      if ((stat.mode & 0o077) !== 0) {
        options.onWarn?.(
          `Warning: "${filePath}" has loose permissions. Run: chmod 600 "${filePath}"`
        );
      }
    }
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (getErrCode(err) === 'ENOENT') {
      return emptyStore();
    }
    throw new CliError(`Failed to read credentials file "${filePath}".`, {
      code: 'CREDENTIALS_READ_ERROR',
      exitCode: EXIT_CODES.ERROR,
      cause: err,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(
      `Malformed credentials file at "${filePath}". Delete it or run \`thumpiks auth login\` to re-authenticate.`,
      {
        code: 'CREDENTIALS_CORRUPT',
        exitCode: EXIT_CODES.ERROR,
      }
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as { version?: unknown }).version !== 1 ||
    typeof (parsed as { origins?: unknown }).origins !== 'object' ||
    (parsed as { origins?: unknown }).origins === null ||
    Array.isArray((parsed as { origins?: unknown }).origins)
  ) {
    throw new CliError(
      `Unsupported credentials format in "${filePath}". Delete it or run \`thumpiks auth login\`.`,
      {
        code: 'CREDENTIALS_CORRUPT',
        exitCode: EXIT_CODES.ERROR,
      }
    );
  }

  const originsRaw = (parsed as { origins: Record<string, unknown> }).origins;
  const origins: Record<string, StoredCredential> = {};
  for (const [key, val] of Object.entries(originsRaw)) {
    if (isValidStoredCredential(val)) {
      origins[key] = val;
    }
  }

  return { version: 1, origins };
}

export async function readStoredOriginCredential(
  origin: string,
  options: CredentialOptions = {}
): Promise<ActiveCredential | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const filePath = resolveCredentialsPath(env, platform);
  const store = await readCredentialStore(filePath, {
    platform,
    onWarn: options.onWarn,
  });
  const stored = Object.hasOwn(store.origins, normalizedOrigin)
    ? store.origins[normalizedOrigin]
    : undefined;
  if (!stored) return null;
  return {
    source: 'file',
    origin: normalizedOrigin,
    token: stored.token,
    keyPrefix: stored.keyPrefix,
    keyId: stored.keyId,
    name: stored.name,
    scopes: stored.scopes,
    email: stored.email,
  };
}

export async function saveOriginCredential(
  origin: string,
  cred: StoredCredential,
  options: CredentialOptions = {}
): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const configDir = resolveConfigDir(env, platform);
  const filePath = path.join(configDir, 'credentials.json');
  const lockPath = `${filePath}.lock`;

  await fs.mkdir(
    configDir,
    platform !== 'win32' ? { recursive: true, mode: 0o700 } : { recursive: true }
  );
  if (platform !== 'win32') {
    await fs.chmod(configDir, 0o700).catch(() => {});
  }

  await withFileLock(lockPath, async () => {
    let store: CredentialStoreFile;
    try {
      store = await readCredentialStore(filePath, { platform });
    } catch (err) {
      if (err instanceof CliError && err.code === 'CREDENTIALS_CORRUPT') {
        const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
        try {
          await fs.copyFile(filePath, backupPath, fsConstants.COPYFILE_EXCL);
          options.onWarn?.(
            `Existing credentials file was corrupt; backed it up to "${backupPath}" before saving the new login.`
          );
        } catch (copyErr) {
          throw new CliError(
            `Credentials file at "${filePath}" is corrupt and could not be backed up before overwriting.`,
            {
              code: 'CREDENTIALS_BACKUP_FAILED',
              exitCode: EXIT_CODES.ERROR,
              cause: copyErr,
            }
          );
        }
        store = emptyStore();
      } else {
        throw err;
      }
    }

    store.origins[normalizedOrigin] = cred;
    await writeFileAtomic(filePath, JSON.stringify(store, null, 2) + '\n', {
      mode: 0o600,
    });
  });

  return filePath;
}

export async function deleteOriginCredentialIfMatching(
  origin: string,
  expectedToken: string,
  options: CredentialOptions = {}
): Promise<'deleted' | 'missing' | 'changed'> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const filePath = resolveCredentialsPath(env, platform);
  const lockPath = `${filePath}.lock`;

  return withFileLock(lockPath, async () => {
    let store: CredentialStoreFile;
    try {
      store = await readCredentialStore(filePath, { platform });
    } catch (err) {
      if (err instanceof CliError && err.code === 'CREDENTIALS_CORRUPT') {
        return 'missing';
      }
      throw err;
    }

    if (!Object.hasOwn(store.origins, normalizedOrigin)) {
      return 'missing';
    }
    const existing = store.origins[normalizedOrigin];
    if (!existing || existing.token !== expectedToken) {
      return 'changed';
    }

    delete store.origins[normalizedOrigin];
    await writeFileAtomic(filePath, JSON.stringify(store, null, 2) + '\n', {
      mode: 0o600,
    });
    return 'deleted';
  });
}

export async function deleteOriginCredential(
  origin: string,
  options: CredentialOptions = {}
): Promise<boolean> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const filePath = resolveCredentialsPath(env, platform);
  const lockPath = `${filePath}.lock`;

  return withFileLock(lockPath, async () => {
    let store: CredentialStoreFile;
    try {
      store = await readCredentialStore(filePath, { platform });
    } catch (err) {
      if (err instanceof CliError && err.code === 'CREDENTIALS_CORRUPT') {
        return false;
      }
      throw err;
    }

    if (!Object.hasOwn(store.origins, normalizedOrigin)) {
      return false;
    }

    delete store.origins[normalizedOrigin];
    await writeFileAtomic(filePath, JSON.stringify(store, null, 2) + '\n', {
      mode: 0o600,
    });
    return true;
  });
}

export interface PendingDeviceLogin {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: number;
  intervalSeconds: number;
  lastPolledAt?: number;
}

interface PendingLoginStoreFile {
  version: 1;
  origins: Record<string, PendingDeviceLogin>;
}

export function resolvePendingLoginPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(resolveConfigDir(env, platform), 'pending-login.json');
}

function isValidPendingLogin(value: unknown): value is PendingDeviceLogin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.deviceCode === 'string' &&
    obj.deviceCode.length > 0 &&
    typeof obj.userCode === 'string' &&
    typeof obj.verificationUri === 'string' &&
    typeof obj.verificationUriComplete === 'string' &&
    typeof obj.expiresAt === 'number' &&
    typeof obj.intervalSeconds === 'number'
  );
}

async function readPendingStore(filePath: string): Promise<PendingLoginStoreFile> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.origins &&
      typeof parsed.origins === 'object' &&
      !Array.isArray(parsed.origins)
    ) {
      const origins: Record<string, PendingDeviceLogin> = {};
      for (const [k, v] of Object.entries(parsed.origins as Record<string, unknown>)) {
        if (isValidPendingLogin(v)) {
          origins[k] = v;
        }
      }
      return { version: 1, origins };
    }
    return { version: 1, origins: {} };
  } catch {
    return { version: 1, origins: {} };
  }
}

export async function savePendingLogin(
  origin: string,
  entry: PendingDeviceLogin,
  options: CredentialOptions = {}
): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const configDir = resolveConfigDir(env, platform);
  const filePath = path.join(configDir, 'pending-login.json');
  const lockPath = `${filePath}.lock`;

  await fs.mkdir(
    configDir,
    platform !== 'win32' ? { recursive: true, mode: 0o700 } : { recursive: true }
  );
  if (platform !== 'win32') {
    await fs.chmod(configDir, 0o700).catch(() => {});
  }

  await withFileLock(lockPath, async () => {
    const store = await readPendingStore(filePath);
    store.origins[normalizedOrigin] = entry;
    await writeFileAtomic(filePath, JSON.stringify(store, null, 2) + '\n', {
      mode: 0o600,
    });
  });

  return filePath;
}

export async function readPendingLogin(
  origin: string,
  options: CredentialOptions = {}
): Promise<PendingDeviceLogin | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const filePath = resolvePendingLoginPath(env, platform);
  const store = await readPendingStore(filePath);
  return Object.hasOwn(store.origins, normalizedOrigin)
    ? (store.origins[normalizedOrigin] ?? null)
    : null;
}

export async function deletePendingLogin(
  origin: string,
  options: CredentialOptions = {}
): Promise<void> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);
  const filePath = resolvePendingLoginPath(env, platform);
  const lockPath = `${filePath}.lock`;

  await withFileLock(lockPath, async () => {
    const store = await readPendingStore(filePath);
    if (!Object.hasOwn(store.origins, normalizedOrigin)) {
      return;
    }
    delete store.origins[normalizedOrigin];
    await writeFileAtomic(filePath, JSON.stringify(store, null, 2) + '\n', {
      mode: 0o600,
    });
  });
}

export async function listStoredCredentialOrigins(
  options: CredentialOptions = {}
): Promise<string[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const filePath = resolveCredentialsPath(env, platform);
  try {
    const store = await readCredentialStore(filePath, {
      platform,
      onWarn: options.onWarn,
    });
    return Object.keys(store.origins);
  } catch {
    return [];
  }
}

export async function resolveActiveCredential(
  origin: string,
  options: CredentialOptions = {}
): Promise<ActiveCredential | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const normalizedOrigin = normalizeApiOrigin(origin);

  const envToken = env.THUMPIKS_API_KEY?.trim();
  if (envToken) {
    return {
      source: 'env',
      origin: normalizedOrigin,
      token: envToken,
      keyPrefix: envToken.slice(0, Math.min(16, envToken.length)),
    };
  }

  return readStoredOriginCredential(normalizedOrigin, {
    env,
    platform,
    onWarn: options.onWarn,
  });
}
