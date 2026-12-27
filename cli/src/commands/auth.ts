import os from 'node:os';
import { CLI_VERSION, EXIT_CODES, MAX_RETRY_AFTER_MS } from '../constants.js';
import { CliError } from '../errors.js';
import { shouldAutoOpenBrowser } from '../browser.js';
import {
  deleteOriginCredential,
  readStoredOriginCredential,
  resolveActiveCredential,
  saveOriginCredential,
} from '../credentials.js';
import { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';
import { parseRetryAfterMs, validateVerificationUrl } from '../url.js';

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

export async function runAuthLogin(
  ctx: AuthCommandContext,
  options: { noBrowser: boolean }
): Promise<number> {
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

  const autoOpen = shouldAutoOpenBrowser({
    noBrowser: options.noBrowser,
    json: ctx.output.jsonMode,
    isStdinTTY: ctx.isStdinTTY,
    isStderrTTY: ctx.isStderrTTY,
    env: ctx.env,
    platform: ctx.platform,
  });

  // Always print URL + verification code to stderr so headless/agent flows can hand off cleanly.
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

  let intervalSeconds = Math.max(1, Number(device.interval) || 5);
  const expiresInMs = Math.max(5, Number(device.expires_in) || 600) * 1000;
  const deadline = ctx.now() + expiresInMs;

  while (ctx.now() < deadline) {
    await ctx.sleep(intervalSeconds * 1000);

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
        intervalSeconds = Math.min(intervalSeconds * 2, MAX_RETRY_AFTER_MS / 1000);
        continue;
      }
      throw err;
    }

    const body = pollRes.data;
    if (pollRes.status === 200 && body.access_token && body.apiKey && body.user) {
      const credsPath = await saveOriginCredential(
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

    const errCode = body.error;
    if (errCode === 'authorization_pending') {
      continue;
    }
    if (errCode === 'slow_down') {
      const serverInterval = Number(body.interval) || 0;
      intervalSeconds = Math.max(intervalSeconds + 5, serverInterval);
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
      intervalSeconds = Math.min(intervalSeconds * 2, MAX_RETRY_AFTER_MS / 1000);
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
    throw new CliError(
      `Not authenticated for ${ctx.apiOrigin}. Run \`thumpiks auth login\` or set THUMPIKS_API_KEY.`,
      {
        code: 'AUTH_REQUIRED',
        exitCode: EXIT_CODES.AUTH,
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

  const localRemoved = await deleteOriginCredential(ctx.apiOrigin, {
    env: ctx.env,
    platform: ctx.platform,
  });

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
        : `No stored CLI credentials found for ${ctx.apiOrigin}.`,
    }
  );
  return EXIT_CODES.OK;
}
