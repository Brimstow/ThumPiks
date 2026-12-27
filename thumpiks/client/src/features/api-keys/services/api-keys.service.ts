import { authFetch } from '../../../utils/api';
import type {
  ApiKeyMetadata,
  CreateApiKeyRequest,
  CreatedApiKeyResult,
  PendingDeviceVerification,
} from '../types';

export class ApiKeysRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiKeysRequestError';
    this.status = status;
    this.code = code;
  }
}

async function parseJsonSafe(
  response: Response
): Promise<Record<string, unknown>> {
  try {
    const data = await response.json();
    return data && typeof data === 'object'
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toRequestError(
  response: Response,
  body: Record<string, unknown>,
  fallback: string
): ApiKeysRequestError {
  const message =
    typeof body.error === 'string' && body.error.length > 0
      ? body.error
      : fallback;
  const code = typeof body.code === 'string' ? body.code : undefined;
  return new ApiKeysRequestError(message, response.status, code);
}

export async function listApiKeys(): Promise<ApiKeyMetadata[]> {
  const response = await authFetch('/api/account/api-keys', {
    method: 'GET',
    cache: 'no-store',
  });
  const body = await parseJsonSafe(response);
  if (!response.ok) {
    throw toRequestError(response, body, 'Failed to load API keys');
  }
  return Array.isArray(body.apiKeys) ? (body.apiKeys as ApiKeyMetadata[]) : [];
}

export async function createApiKey(
  payload: CreateApiKeyRequest
): Promise<CreatedApiKeyResult> {
  const response = await authFetch('/api/account/api-keys', {
    method: 'POST',
    cache: 'no-store',
    body: JSON.stringify(payload),
  });
  const body = await parseJsonSafe(response);
  if (!response.ok) {
    throw toRequestError(response, body, 'Failed to create API key');
  }
  return body.apiKey as CreatedApiKeyResult;
}

export async function revokeApiKey(id: string): Promise<void> {
  const response = await authFetch(
    `/api/account/api-keys/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      cache: 'no-store',
    }
  );
  if (!response.ok) {
    const body = await parseJsonSafe(response);
    throw toRequestError(response, body, 'Failed to revoke API key');
  }
}

export async function verifyDeviceCode(
  userCode: string
): Promise<PendingDeviceVerification> {
  const response = await authFetch(
    `/api/auth/device/verify?user_code=${encodeURIComponent(userCode)}`,
    {
      method: 'GET',
      cache: 'no-store',
    }
  );
  const body = await parseJsonSafe(response);
  if (!response.ok) {
    throw toRequestError(
      response,
      body,
      'This authorization code is invalid or has expired'
    );
  }
  return body as unknown as PendingDeviceVerification;
}

export async function approveDeviceCode(
  userCode: string
): Promise<{ status: 'approved'; deviceName: string; scopes: string[] }> {
  const response = await authFetch('/api/auth/device/approve', {
    method: 'POST',
    cache: 'no-store',
    body: JSON.stringify({ user_code: userCode }),
  });
  const body = await parseJsonSafe(response);
  if (!response.ok) {
    throw toRequestError(response, body, 'Failed to approve CLI device');
  }
  return body as { status: 'approved'; deviceName: string; scopes: string[] };
}

export async function denyDeviceCode(userCode: string): Promise<void> {
  const response = await authFetch('/api/auth/device/deny', {
    method: 'POST',
    cache: 'no-store',
    body: JSON.stringify({ user_code: userCode }),
  });
  if (!response.ok) {
    const body = await parseJsonSafe(response);
    throw toRequestError(response, body, 'Failed to deny CLI device');
  }
}
