export {
  API_KEY_SCOPES,
  InvalidScopeError,
  isValidApiKeyScope,
  validateRequestedScopes,
} from './api-keys.scopes';
export type { ApiKeyScope } from './api-keys.scopes';

export {
  crc32,
  generateApiKeyToken,
  hashApiKey,
  isSyntacticallyValidApiKey,
  looksLikeApiKey,
  timingSafeHashEquals,
} from './api-keys.crypto';
export type {
  ApiKeyEnvironment,
  GeneratedApiKeyToken,
} from './api-keys.crypto';

export {
  API_KEY_LOCK_NAMESPACE,
  ApiKeyLimitError,
  ApiKeyRepository,
  MAX_ACTIVE_API_KEYS,
} from './api-keys.repository';
export {
  ApiKeyService,
  InvalidApiKeyInputError,
  getApiKeyService,
} from './api-keys.service';
export type {
  ApiKeyAuthContext,
  ApiKeyDeviceInfo,
  ApiKeyMetadata,
  ApiKeyOwnerSummary,
  ApiKeySource,
  CreateApiKeyInput,
  CreatedApiKeyResult,
  VerifiedApiKeyResult,
} from './types';

export { default as apiKeysRoutes } from './api-keys.routes';
