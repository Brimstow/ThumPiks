import type { ApiKeyScope } from './api-keys.scopes';

export interface ApiKeyMetadata {
  id: string;
  userId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface CreateApiKeyInput {
  name: string;
  scopes: ApiKeyScope[] | string[];
  expiresAt?: Date | null;
}

export interface CreatedApiKeyResult extends ApiKeyMetadata {
  plaintext: string;
}

export interface ApiKeyOwnerSummary {
  id: string;
  email: string;
  name: string | null;
  isVerified: boolean;
  isActive: boolean;
}

export interface VerifiedApiKeyResult {
  id: string;
  userId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  expiresAt: Date | null;
  user: ApiKeyOwnerSummary;
}

export interface ApiKeyAuthContext {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: readonly string[];
  expiresAt: Date | null;
}
