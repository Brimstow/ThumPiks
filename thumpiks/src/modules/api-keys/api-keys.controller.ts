import type { Response } from 'express';
import type { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { logger } from '../../utils/logger';
import { getApiKeyService, InvalidApiKeyInputError } from './api-keys.service';
import { ApiKeyLimitError } from './api-keys.repository';
import { InvalidScopeError } from './api-keys.scopes';

function setNoStoreHeaders(res: Response): void {
  res.set('Cache-Control', 'private, no-store');
  res.set('Vary', 'Authorization, Cookie');
}

const MAX_EXPIRES_IN_DAYS = 365;
const MS_PER_DAY = 86_400_000;

function parseOptionalExpiresAt(
  rawExpiresAt: unknown,
  rawExpiresInDays: unknown
): Date | null | undefined {
  if (rawExpiresAt !== undefined) {
    if (rawExpiresAt === null || rawExpiresAt === '') return null;
    if (typeof rawExpiresAt !== 'string') {
      throw new InvalidApiKeyInputError('expiresAt must be an ISO date string');
    }
    const parsed = new Date(rawExpiresAt);
    if (Number.isNaN(parsed.getTime())) {
      throw new InvalidApiKeyInputError('expiresAt must be a valid ISO date');
    }
    return parsed;
  }

  if (rawExpiresInDays !== undefined && rawExpiresInDays !== null) {
    const days = Number(rawExpiresInDays);
    if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRES_IN_DAYS) {
      throw new InvalidApiKeyInputError(
        `expiresInDays must be an integer between 1 and ${MAX_EXPIRES_IN_DAYS}`
      );
    }
    return new Date(Date.now() + days * MS_PER_DAY);
  }

  return undefined;
}

export async function createApiKeyHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setNoStoreHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const expiresAt = parseOptionalExpiresAt(
      body.expiresAt,
      body.expiresInDays
    );
    const created = await getApiKeyService().createApiKey(user.id, {
      name: typeof body.name === 'string' ? body.name : '',
      scopes: Array.isArray(body.scopes) ? (body.scopes as string[]) : [],
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });

    return res.status(201).json({
      apiKey: created,
    });
  } catch (error: unknown) {
    if (
      error instanceof InvalidScopeError ||
      error instanceof InvalidApiKeyInputError
    ) {
      return res.status(error.statusCode).json({
        error: error.message,
        code: error.code,
      });
    }
    if (error instanceof ApiKeyLimitError) {
      return res.status(error.statusCode).json({
        error: error.message,
        code: error.code,
      });
    }
    logger.error(
      'Failed to create API key',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id }
    );
    return res.status(500).json({ error: 'Failed to create API key' });
  }
}

export async function listApiKeysHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setNoStoreHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  try {
    const apiKeys = await getApiKeyService().listApiKeys(user.id);
    return res.status(200).json({ apiKeys });
  } catch (error: unknown) {
    logger.error(
      'Failed to list API keys',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id }
    );
    return res.status(500).json({ error: 'Failed to list API keys' });
  }
}

export async function revokeApiKeyHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setNoStoreHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  const id = req.params.id;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'API key ID is required' });
  }

  try {
    const revoked = await getApiKeyService().revokeApiKey(id, user.id);
    if (!revoked) {
      return res.status(404).json({
        error: 'API key not found or already revoked',
        code: 'API_KEY_NOT_FOUND',
      });
    }
    return res.status(200).json({ success: true, id });
  } catch (error: unknown) {
    logger.error(
      'Failed to revoke API key',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id, apiKeyId: id }
    );
    return res.status(500).json({ error: 'Failed to revoke API key' });
  }
}

export async function revokeCurrentApiKeyHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setNoStoreHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  if (req.authKind !== 'api_key' || !req.apiKey) {
    return res.status(400).json({
      error: 'This endpoint requires an API key bearer token',
      code: 'API_KEY_REQUIRED',
    });
  }

  try {
    const revoked = await getApiKeyService().revokeCurrentApiKey(
      req.apiKey.id,
      user.id
    );
    if (!revoked) {
      return res.status(404).json({
        error: 'API key not found or already revoked',
        code: 'API_KEY_NOT_FOUND',
      });
    }
    return res.status(200).json({ success: true, id: req.apiKey.id });
  } catch (error: unknown) {
    logger.error(
      'Failed to revoke current API key',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id, apiKeyId: req.apiKey.id }
    );
    return res.status(500).json({ error: 'Failed to revoke API key' });
  }
}

export async function whoAmIHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setNoStoreHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  return res.status(200).json({
    authKind: req.authKind ?? 'session',
    user: {
      id: user.id,
      email: user.email,
      ...(user.name !== undefined ? { name: user.name } : {}),
    },
    ...(req.apiKey
      ? {
          apiKey: {
            id: req.apiKey.id,
            name: req.apiKey.name,
            keyPrefix: req.apiKey.keyPrefix,
            scopes: req.apiKey.scopes,
            expiresAt: req.apiKey.expiresAt,
          },
        }
      : {}),
  });
}
