import os from 'node:os';
import { CLI_VERSION, EXIT_CODES, MAX_RETRY_AFTER_MS } from '../constants.js';
import { CliError } from '../errors.js';
import { shouldAutoOpenBrowser } from '../browser.js';
import {
  deleteOriginCredentialIfMatching,
  deletePendingLogin,
  listStoredCredentialOrigins,
  readPendingLogin,
  readStoredOriginCredential,
  resolveActiveCredential,
  saveOriginCredential,
  savePendingLogin,
} from '../credentials.js';
import { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';
import { parseRetryAfterMs, validateVerificationUrl } from '../url.js';

const COMPENSATING_REVOKE_TIMEOUT_MS = 3_000;

interface DeviceAuthorizeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

interface DeviceTokenResponse {
  access_token?: string;
  token_type?: string;
  apiKey?: {
    id: string;
    name: string;
    keyPrefix: string;
    scopes: string[];
    expiresAt: string | null;
    createdAt: string;
  };
  user?: {
    id: string;
    email: string;
    name?: string;
  };
  error?: string;
  error_description?: string;
  interval?: number;
}

interface WhoAmIResponse {
  authKind: string;
  user: {
    id: string;
    email: string;
    name?: string;
  };
  apiKey?: {
    id: string;
    name: string;
    keyPrefix: string;
    scopes: string[];
    expiresAt?: string | null;
  };
}

export interface AuthCommandContext {
  apiOrigin: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  isStdinTTY: boolean;
  isStderrTTY: boolean;
  fetchImpl?: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  openBrowser: (url: string) => boolean;
  output: OutputWriter;
}

async function persistMintedCredentialOrRevoke(
  ctx: AuthCommandContext,
  body: Required<Pick<DeviceTokenResponse, 'access_token' | 'apiKey' | 'user'>>
): Promise<string> {
  try {
    return await saveOriginCredential(
      ctx.apiOrigin,
      {
        token: body.access_token,
        keyPrefix: body.apiKey.keyPrefix,
        keyId: body.apiKey.id,
        name: body.apiKey.name,
        scopes: body.apiKey.scopes,
        email: body.user.email,
        createdAt: body.apiKey.createdAt ?? new Date(ctx.now()).toISOString(),
      },
      {
        env: ctx.env,
        platform: ctx.platform,
        onWarn: msg => ctx.output.warn(msg),
      }
    );
  } catch (saveErr) {
    // Best-effort compensating revoke so a newly minted key is not left orphaned on the account
    let orphanKeyRevoked = false;
    try {
      const revokeClient = new ThumPiksHttpClient({
        apiOrigin: ctx.apiOrigin,
        token: body.access_token,
        fetchImpl: ctx.fetchImpl,
        timeoutMs: COMPENSATING_REVOKE_TIMEOUT_MS,
      });
      await revokeClient.requestJson('/api/account/api-keys/revoke-current', {
        method: 'POST',
        timeoutMs: COMPENSATING_REVOKE_TIMEOUT_MS,
      });
      orphanKeyRevoked = true;
    } catch {
      orphanKeyRevoked = false;
    }

    const baseMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
    const remediation = orphanKeyRevoked
      ? 'The newly issued key was automatically revoked.'
      : 'Automatic revocation of the newly issued key failed; revoke it manually in Account -> Security -> Connected CLI & API Keys.';

    throw new CliError(
      `Failed to save CLI credentials locally (${baseMsg}). ${remediation}`,
      {
        code: 'CREDENTIALS_SAVE_FAILED',
        exitCode: EXIT_CODES.ERROR,
        details: { orphanKeyRevoked },
        cause: saveErr,
      }
    );
  }
}

function emitLoginSuccess(
  ctx: AuthCommandContext,
  credsPath: string,
  body: Required<Pick<DeviceTokenResponse, 'access_token' | 'apiKey' | 'user'>>
): number {
  ctx.output.emitSuccess(
    'auth login',
    {
      origin: ctx.apiOrigin,
      credentialsPath: credsPath,
      user: body.user,
      apiKey: {
        id: body.apiKey.id,
        name: body.apiKey.name,
        keyPrefix: body.apiKey.keyPrefix,
        scopes: body.apiKey.scopes,
        expiresAt: body.apiKey.expiresAt,
      },
    },
    {
      humanText: `Signed in as ${body.user.email} (${body.apiKey.keyPrefix}...).\nCredentials stored at ${credsPath}`,
    }
  );
  return EXIT_CODES.OK;
}

async function runAuthLoginResume(ctx: AuthCommandContext): Promise<number> {
  const pending = await readPendingLogin(ctx.apiOrigin, {
    env: ctx.env,
    platform: ctx.platform,
  });

  if (!pending) {
    throw new CliError(
      `No pending CLI login found for ${ctx.apiOrigin}. Start one with \`thumpiks auth login --no-wait --json\`.`,
      {
        code: 'NO_PENDING_LOGIN',
        exitCode: EXIT_CODES.AUTH,
      }
    );
  }

  const nowMs = ctx.now();
  if (pending.expiresAt <= nowMs) {
    await deletePendingLogin(ctx.apiOrigin, {
      env: ctx.env,
      platform: ctx.platform,
    });
    throw new CliError(
      'Pending device authorization code has expired. Start a new login with `thumpiks auth login --no-wait --json`.',
      {
        code: 'EXPIRED_TOKEN',
        exitCode: EXIT_CODES.AUTH,
      }
    );
  }

  // Respect persisted RFC 8628 poll interval if caller invoked --resume early
  if (pending.lastPolledAt !== undefined) {
    const elapsedMs = nowMs - pending.lastPolledAt;
    const requiredMs = pending.intervalSeconds * 1000;
    if (elapsedMs >= 0 && elapsedMs < requiredMs) {
      await ctx.sleep(requiredMs - elapsedMs);
    }
  }

  const client = new ThumPiksHttpClient({
    apiOrigin: ctx.apiOrigin,
    fetchImpl: ctx.fetchImpl,
  });

  const pollRes = await client.requestJson<DeviceTokenResponse>(
    '/api/auth/device/token',
    {
      method: 'POST',
      body: { device_code: pending.deviceCode },
      allowErrorStatus: true,
    }
  );

  const pollTime = ctx.now();
  const body = pollRes.data;

  if (pollRes.status === 200 && body.access_token && body.apiKey && body.user) {
    const minted = {
      access_token: body.access_token,
      apiKey: body.apiKey,
      user: body.user,
    };
    const credsPath = await persistMintedCredentialOrRevoke(ctx, minted);
    await deletePendingLogin(ctx.apiOrigin, {
      env: ctx.env,
      platform: ctx.platform,
    });
    return emitLoginSuccess(ctx, credsPath, minted);
  }

  if (pollRes.status === 429) {
    const retryMs = parseRetryAfterMs(
      pollRes.headers.get('retry-after'),
      pollTime
    );
    const retryAfterSeconds =
      retryMs !== undefined ? Math.ceil(retryMs / 1000) : pending.intervalSeconds;
    throw new CliError(
      body.error_description || 'Too many requests while checking login status.',
      {
        code: 'RATE_LIMITED',
        exitCode: EXIT_CODES.RATE_LIMIT,
        statusCode: 429,
        retryable: true,
        retryAfterSeconds,
      }
    );
  }

  const errCode = body.error;
  if (errCode === 'authorization_pending') {
    await savePendingLogin(
      ctx.apiOrigin,
      { ...pending, lastPolledAt: pollTime },
      { env: ctx.env, platform: ctx.platform }
    );
    throw new CliError(
      'Waiting for browser approval. Ask the user to approve the link and code, then re-run `thumpiks auth login --resume --json`.',
      {
        code: 'AUTHORIZATION_PENDING',
        exitCode: EXIT_CODES.AUTH,
        retryable: true,
        retryAfterSeconds: pending.intervalSeconds,
        details: {
          userCode: pending.userCode,
          verificationUriComplete: pending.verificationUriComplete,
          nextCommand: 'thumpiks auth login --resume --json',
        },
      }
    );
  }

  if (errCode === 'slow_down') {
    const serverInterval = Number(body.interval) || 0;
    const nextInterval = Math.max(pending.intervalSeconds + 5, serverInterval);
    await savePendingLogin(
      ctx.apiOrigin,
      { ...pending, intervalSeconds: nextInterval, lastPolledAt: pollTime },
      { env: ctx.env, platform: ctx.platform }
    );
    throw new CliError(
      `Polling too frequently. Wait ${nextInterval}s before running \`thumpiks auth login --resume --json\`.`,
      {
        code: 'SLOW_DOWN',
        exitCode: EXIT_CODES.RATE_LIMIT,
        retryable: true,
        retryAfterSeconds: nextInterval,
      }
    );
  }

  if (errCode === 'key_limit_exceeded') {
    // Keep pending login so user can revoke a key and retry --resume
    throw new CliError(
      'Maximum number of active CLI/API keys reached. Revoke an unused key in Account -> Security -> Connected CLI & API Keys and re-run `thumpiks auth login --resume --json`.',
      {
        code: 'KEY_LIMIT_EXCEEDED',
        exitCode: EXIT_CODES.QUOTA,
      }
    );
  }

  if (
    errCode === 'access_denied' ||
    errCode === 'expired_token' ||
    errCode === 'invalid_grant'
  ) {
    await deletePendingLogin(ctx.apiOrigin, {
      env: ctx.env,
      platform: ctx.platform,
    });
    const codeMap = {
      access_denied: 'ACCESS_DENIED',
      expired_token: 'EXPIRED_TOKEN',
      invalid_grant: 'INVALID_GRANT',
    } as const;
    throw new CliError(
      body.error_description || `Device authorization ended (${errCode}).`,
      {
        code: codeMap[errCode],
        exitCode: EXIT_CODES.AUTH,
      }
    );
  }

  throw new CliError(
    body.error_description || `Device login check failed (${errCode ?? pollRes.status}).`,
    {
      code: errCode ?? `HTTP_${pollRes.status}`,
      exitCode: EXIT_CODES.ERROR,
      statusCode: pollRes.status,
      retryable: pollRes.status >= 500,
    }
  );
}

export async function runAuthLogin(
  ctx: AuthCommandContext,
  options: { noBrowser: boolean; noWait?: boolean; resume?: boolean }
): Promise<number> {
  if (options.resume) {
    return runAuthLoginResume(ctx);
  }

  const client = new ThumPiksHttpClient({
    apiOrigin: ctx.apiOrigin,
    fetchImpl: ctx.fetchImpl,
  });

  const startRes = await client.requestJson<DeviceAuthorizeResponse>(
    '/api/auth/device/authorize',
    {
      method: 'POST',
      body: {
        os: ctx.platform,
        hostname: os.hostname(),
        cliVersion: CLI_VERSION,
      },
    }
  );

  const device = startRes.data;
  if (!device.device_code || !device.user_code || !device.verification_uri_complete) {
    throw new CliError('Server returned an incomplete device authorization response.', {
      code: 'INVALID_DEVICE_RESPONSE',
      exitCode: EXIT_CODES.ERROR,
    });
  }

  const safeVerifyUrl = validateVerificationUrl(device.verification_uri_complete);
  const intervalSeconds = Math.max(1, Number(device.interval) || 5);
  const expiresInSec = Math.max(5, Number(device.expires_in) || 600);

  if (options.noWait) {
    // Store private device_code in 0600 file; NEVER print device_code to stdout/stderr
    await savePendingLogin(
      ctx.apiOrigin,
      {
        deviceCode: device.device_code,
        userCode: device.user_code,
        verificationUri: device.verification_uri,
        verificationUriComplete: safeVerifyUrl,
        expiresAt: ctx.now() + expiresInSec * 1000,
        intervalSeconds,
      },
      { env: ctx.env, platform: ctx.platform }
    );

    ctx.output.writeStderr(
      `\nTo sign in to ThumPiks, open this URL in your browser:\n  ${safeVerifyUrl}\n\nVerification code: ${device.user_code}\n\n`
    );

    ctx.output.emitSuccess(
      'auth login',
      {
        status: 'action_required',
        origin: ctx.apiOrigin,
        userCode: device.user_code,
        verificationUri: device.verification_uri,
        verificationUriComplete: safeVerifyUrl,
        expiresIn: expiresInSec,
        interval: intervalSeconds,
        nextCommand: 'thumpiks auth login --resume --json',
        agentNextSteps:
          'Show verificationUriComplete and userCode to the user. Wait for them to click Approve in the browser, then run nextCommand.',
      },
      {
        humanText: `After approving in your browser, finish sign-in by running:\n  thumpiks auth login --resume`,
      }
    );
    return EXIT_CODES.OK;
  }

  const autoOpen = shouldAutoOpenBrowser({
    noBrowser: options.noBrowser,
    json: ctx.output.jsonMode,
    isStdinTTY: ctx.isStdinTTY,
    isStderrTTY: ctx.isStderrTTY,
    env: ctx.env,
    platform: ctx.platform,
  });

  // Always print URL + verification code to stderr so interactive/streaming flows can hand off cleanly.
  ctx.output.writeStderr(
    `\nTo sign in to ThumPiks, open this URL in your browser:\n  ${safeVerifyUrl}\n\nVerification code: ${device.user_code}\n\n`
  );

  if (autoOpen) {
    const opened = ctx.openBrowser(safeVerifyUrl);
    if (opened) {
      ctx.output.info('Opened browser automatically. Waiting for approval...');
    } else {
      ctx.output.info('Could not open browser automatically. Open the link above to approve.');
    }
  } else {
    ctx.output.info('Waiting for browser approval...');
  }

  let currentIntervalSeconds = intervalSeconds;
  const deadline = ctx.now() + expiresInSec * 1000;

  while (ctx.now() < deadline) {
    await ctx.sleep(currentIntervalSeconds * 1000);

    let pollRes;
    try {
      pollRes = await client.requestJson<DeviceTokenResponse>(
        '/api/auth/device/token',
        {
          method: 'POST',
          body: { device_code: device.device_code },
          allowErrorStatus: true,
        }
      );
    } catch (err) {
      // Transient network error while polling: back off and retry until deadline
      if (err instanceof CliError && err.retryable) {
        currentIntervalSeconds = Math.min(
          currentIntervalSeconds * 2,
          MAX_RETRY_AFTER_MS / 1000
        );
        continue;
      }
      throw err;
    }

    const body = pollRes.data;
    if (pollRes.status === 200 && body.access_token && body.apiKey && body.user) {
      const minted = {
        access_token: body.access_token,
        apiKey: body.apiKey,
        user: body.user,
      };
      const credsPath = await persistMintedCredentialOrRevoke(ctx, minted);
      return emitLoginSuccess(ctx, credsPath, minted);
    }

    const errCode = body.error;
    if (errCode === 'authorization_pending') {
      continue;
    }
    if (errCode === 'slow_down') {
      const serverInterval = Number(body.interval) || 0;
      currentIntervalSeconds = Math.max(currentIntervalSeconds + 5, serverInterval);
      continue;
    }
    if (errCode === 'access_denied') {
      throw new CliError('Authorization was denied in the browser.', {
        code: 'ACCESS_DENIED',
        exitCode: EXIT_CODES.AUTH,
      });
    }
    if (errCode === 'expired_token') {
      throw new CliError(
        'Device authorization code expired. Run `thumpiks auth login` to start a new login.',
        {
          code: 'EXPIRED_TOKEN',
          exitCode: EXIT_CODES.AUTH,
        }
      );
    }
    if (errCode === 'key_limit_exceeded') {
      throw new CliError(
        'Maximum number of active CLI/API keys reached. Revoke an unused key in Account -> Security -> Connected CLI & API Keys and try again.',
        {
          code: 'KEY_LIMIT_EXCEEDED',
          exitCode: EXIT_CODES.QUOTA,
        }
      );
    }
    if (errCode === 'invalid_grant') {
      throw new CliError(
        body.error_description || 'Device authorization code is invalid or already used.',
        {
          code: 'INVALID_GRANT',
          exitCode: EXIT_CODES.AUTH,
        }
      );
    }

    if (pollRes.status === 429) {
      const retryMs = parseRetryAfterMs(
        pollRes.headers.get('retry-after'),
        ctx.now()
      );
      const retryAfterSeconds =
        retryMs !== undefined ? Math.ceil(retryMs / 1000) : undefined;
      throw new CliError(
        body.error_description || 'Too many requests while polling login status.',
        {
          code: 'RATE_LIMITED',
          exitCode: EXIT_CODES.RATE_LIMIT,
          statusCode: 429,
          retryable: true,
          retryAfterSeconds,
        }
      );
    }

    if (pollRes.status >= 500) {
      currentIntervalSeconds = Math.min(
        currentIntervalSeconds * 2,
        MAX_RETRY_AFTER_MS / 1000
      );
      continue;
    }

    throw new CliError(
      body.error_description || `Device login failed (${errCode ?? pollRes.status}).`,
      {
        code: errCode ?? `HTTP_${pollRes.status}`,
        exitCode: EXIT_CODES.ERROR,
        statusCode: pollRes.status,
      }
    );
  }

  throw new CliError(
    'Timed out waiting for browser approval. Run `thumpiks auth login` to try again.',
    {
      code: 'EXPIRED_TOKEN',
      exitCode: EXIT_CODES.AUTH,
    }
  );
}

export async function runAuthStatus(ctx: AuthCommandContext): Promise<number> {
  const active = await resolveActiveCredential(ctx.apiOrigin, {
    env: ctx.env,
    platform: ctx.platform,
    onWarn: msg => ctx.output.warn(msg),
  });

  if (!active) {
    const otherOrigins = (
      await listStoredCredentialOrigins({
        env: ctx.env,
        platform: ctx.platform,
      })
    ).filter(o => o !== ctx.apiOrigin);
    const hint =
      otherOrigins.length > 0
        ? ` Saved credentials exist for: ${otherOrigins.join(', ')}. Pass --api-url <origin> or set THUMPIKS_API_URL.`
        : '';
    throw new CliError(
      `Not authenticated for ${ctx.apiOrigin}. Run \`thumpiks auth login\` or set THUMPIKS_API_KEY.${hint}`,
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
    apiOrigin: ctx.apiOrigin,
    token: active.token,
    fetchImpl: ctx.fetchImpl,
  });

  const res = await client.requestJson<WhoAmIResponse>(
    '/api/account/api-keys/whoami'
  );

  const data = {
    authenticated: true,
    source: active.source,
    origin: ctx.apiOrigin,
    keyPrefix: res.data.apiKey?.keyPrefix ?? active.keyPrefix,
    user: res.data.user,
    ...(res.data.apiKey ? { apiKey: res.data.apiKey } : {}),
  };

  ctx.output.emitSuccess('auth status', data, {
    humanText: `Authenticated as ${res.data.user.email} via ${active.source} (${data.keyPrefix}...) on ${ctx.apiOrigin}`,
  });
  return EXIT_CODES.OK;
}

export async function runAuthLogout(
  ctx: AuthCommandContext,
  options: { force?: boolean } = {}
): Promise<number> {
  const warnings: string[] = [];
  const stored = await readStoredOriginCredential(ctx.apiOrigin, {
    env: ctx.env,
    platform: ctx.platform,
    onWarn: msg => warnings.push(msg),
  });

  if (ctx.env.THUMPIKS_API_KEY?.trim()) {
    warnings.push(
      'THUMPIKS_API_KEY is set in your environment; unset it in your shell to stop using it.'
    );
  }

  let remoteRevoked = false;
  if (stored) {
    const client = new ThumPiksHttpClient({
      apiOrigin: ctx.apiOrigin,
      token: stored.token,
      fetchImpl: ctx.fetchImpl,
    });
    try {
      await client.requestJson('/api/account/api-keys/revoke-current', {
        method: 'POST',
      });
      remoteRevoked = true;
    } catch (err) {
      const alreadyInvalid =
        err instanceof CliError &&
        (err.statusCode === 401 || err.statusCode === 404);
      if (!alreadyInvalid && !options.force) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError(
          `Failed to revoke CLI key on server; kept local credentials so you can retry \`thumpiks auth logout\` (or pass --force to clear locally and revoke in Account -> Security): ${msg}`,
          {
            code: 'LOGOUT_REVOKE_FAILED',
            exitCode: EXIT_CODES.ERROR,
            retryable: true,
            cause: err,
          }
        );
      }
      if (!alreadyInvalid) {
        warnings.push(
          `Remote key revocation failed; cleared local credentials due to --force (${err instanceof Error ? err.message : String(err)}). Revoke the device key in Account -> Security.`
        );
      }
    }
  }

  let localRemoved = false;
  if (stored) {
    const outcome = await deleteOriginCredentialIfMatching(
      ctx.apiOrigin,
      stored.token,
      { env: ctx.env, platform: ctx.platform }
    );
    localRemoved = outcome === 'deleted';
    if (outcome === 'changed') {
      warnings.push(
        'Another login replaced the stored credential while logout was running; revoked only the previous key and preserved the newer login.'
      );
    }
  }

  ctx.output.emitSuccess(
    'auth logout',
    {
      origin: ctx.apiOrigin,
      remoteRevoked,
      localRemoved,
    },
    {
      warnings,
      humanText: localRemoved
        ? `Signed out of ${ctx.apiOrigin}${remoteRevoked ? ' (key revoked)' : ' (local credentials removed)'}.`
        : stored
          ? `Revoked previous key for ${ctx.apiOrigin}; newer stored login was preserved.`
          : `No stored CLI credentials found for ${ctx.apiOrigin}.`,
    }
  );
  return EXIT_CODES.OK;
}
