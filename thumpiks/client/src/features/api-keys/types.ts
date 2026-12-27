export type ApiKeyScope =
  | 'brand-kit:read'
  | 'thumbnails:read'
  | 'thumbnails:generate'
  | 'projects:read'
  | 'projects:write'
  | 'editor:write';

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
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreatedApiKeyResult extends ApiKeyMetadata {
  plaintext: string;
}

export interface CreateApiKeyRequest {
  name: string;
  scopes: ApiKeyScope[];
  expiresInDays?: number;
}

export interface ScopeOption {
  value: ApiKeyScope;
  label: string;
  shortLabel: string;
  description: string;
}

export const API_KEY_SCOPE_OPTIONS: readonly ScopeOption[] = [
  {
    value: 'thumbnails:generate',
    label: 'Generate thumbnails',
    shortLabel: 'Generate',
    description: 'Create new AI thumbnail variants using your credits',
  },
  {
    value: 'thumbnails:read',
    label: 'Read & export thumbnails',
    shortLabel: 'Export',
    description: 'Inspect thumbnail metadata and export 1280×720 PNGs',
  },
  {
    value: 'brand-kit:read',
    label: 'Read Brand Kits',
    shortLabel: 'Brand Kit',
    description: 'Apply your saved colors, fonts, and style notes',
  },
  {
    value: 'projects:read',
    label: 'Read projects',
    shortLabel: 'Projects',
    description: 'List projects and browse generated thumbnail sets',
  },
  {
    value: 'projects:write',
    label: 'Update projects',
    shortLabel: 'Edit Projects',
    description: 'Create and organize thumbnails inside projects',
  },
  {
    value: 'editor:write',
    label: 'Run Studio editor commands',
    shortLabel: 'Editor',
    description: 'Execute structured canvas edits from CLI or agents',
  },
] as const;

export const CLI_RECOMMENDED_SCOPES: readonly ApiKeyScope[] =
  API_KEY_SCOPE_OPTIONS.map(o => o.value);

export const EXPIRY_PRESETS: ReadonlyArray<{
  label: string;
  days: number | undefined;
}> = [
  { label: '90 days', days: 90 },
  { label: '30 days', days: 30 },
  { label: '1 year', days: 365 },
  { label: 'Never', days: undefined },
];

export const MAX_ACTIVE_API_KEYS = 10;

export interface PendingDeviceVerification {
  status: 'pending';
  userCode: string;
  deviceName: string;
  deviceInfo: ApiKeyDeviceInfo | null;
  scopes: string[];
  expiresAt: string;
  activeKeyCount: number;
  maxActiveKeys: number;
}

export function getScopeShortLabel(scope: string): string {
  const match = API_KEY_SCOPE_OPTIONS.find(o => o.value === scope);
  return match ? match.shortLabel : scope;
}

export function getScopeLabel(scope: string): string {
  const match = API_KEY_SCOPE_OPTIONS.find(o => o.value === scope);
  return match ? match.label : scope;
}
