import type { ApiKeyScope } from './api-keys.scopes';

export type ApiKeySource = 'manual' | 'cli_device';

export interface ApiKeyDeviceInfo {
  os?: string;
  hostname?: string;
  cliVersion?: string;
}

export interface ApiKeyMetadata {
  id: string;
  userId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  source: ApiKeySource;
  deviceInfo: ApiKeyDeviceInfo | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface CreateApiKeyInput {
  name: string;
  scopes: ApiKeyScope[] | string[];
  expiresAt?: Date | null;
  source?: ApiKeySource;
  deviceInfo?: ApiKeyDeviceInfo | null;
  deviceAuthId?: string;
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
