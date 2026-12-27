/**
 * Single source of truth for Personal API Key scopes (Track D).
 * Deny-by-default: routes explicitly opt in via authenticateWithScope().
 */

export const API_KEY_SCOPES = [
  'brand-kit:read',
  'thumbnails:read',
  'thumbnails:generate',
  'projects:read',
  'projects:write',
  'editor:write',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

const ALLOWED_SCOPE_SET: ReadonlySet<string> = new Set<string>(API_KEY_SCOPES);

export class InvalidScopeError extends Error {
  readonly code = 'INVALID_SCOPE' as const;
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidScopeError';
  }
}

export function isValidApiKeyScope(value: string): value is ApiKeyScope {
  return ALLOWED_SCOPE_SET.has(value);
}

/**
 * Strictly validate requested scopes against the closed allowlist.
 * Rejects empty lists, non-strings, duplicates, and unknown scopes.
 */
export function validateRequestedScopes(raw: unknown): ApiKeyScope[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InvalidScopeError('At least one valid scope is required');
  }

  const seen = new Set<string>();
  const validated: ApiKeyScope[] = [];

  for (const item of raw) {
    if (typeof item !== 'string' || !isValidApiKeyScope(item)) {
      throw new InvalidScopeError(`Invalid API key scope: ${String(item)}`);
    }
    if (seen.has(item)) {
      throw new InvalidScopeError(`Duplicate API key scope: ${item}`);
    }
    seen.add(item);
    validated.push(item);
  }

  return validated;
}
