import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  KeyRound,
  Monitor,
  Plus,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import {
  ApiKeysRequestError,
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from '../services/api-keys.service';
import {
  API_KEY_SCOPE_OPTIONS,
  CLI_RECOMMENDED_SCOPES,
  EXPIRY_PRESETS,
  MAX_ACTIVE_API_KEYS,
  getScopeShortLabel,
  type ApiKeyMetadata,
  type ApiKeyScope,
  type CreatedApiKeyResult,
} from '../types';
import { ApiKeyCreatedModal } from './ApiKeyCreatedModal';

function isKeyExpired(key: ApiKeyMetadata): boolean {
  if (!key.expiresAt) return false;
  return new Date(key.expiresAt).getTime() <= Date.now();
}

function isKeyActive(key: ApiKeyMetadata): boolean {
  return key.revokedAt === null && !isKeyExpired(key);
}

function formatDate(value: string | null): string {
  if (!value) return 'Never used';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return 'Unknown';
  return parsed.toLocaleDateString();
}

export const ApiKeysSection: React.FC = () => {
  const [keys, setKeys] = useState<ApiKeyMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  // Manual API Keys progressive disclosure drawer (collapsed by default)
  const [manualOpen, setManualOpen] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<ApiKeyScope[]>([
    'thumbnails:generate',
    'thumbnails:read',
    'brand-kit:read',
  ]);
  const [expiresInDays, setExpiresInDays] = useState<number | undefined>(90);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<CreatedApiKeyResult | null>(
    null
  );

  useEffect(() => {
    let active = true;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const fetched = await listApiKeys();
        if (active) setKeys(fetched);
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error ? err.message : 'Failed to load API keys'
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
      // Clear any show-once plaintext token on unmount
      setCreatedKey(null);
    };
  }, []);

  const cliDevices = useMemo(
    () => keys.filter(k => k.source === 'cli_device'),
    [keys]
  );
  const manualKeys = useMemo(
    () => keys.filter(k => k.source !== 'cli_device'),
    [keys]
  );
  const activeCount = useMemo(() => keys.filter(isKeyActive).length, [keys]);
  const atLimit = activeCount >= MAX_ACTIVE_API_KEYS;

  const toggleScope = (scope: ApiKeyScope) => {
    setSelectedScopes(prev =>
      prev.includes(scope) ? prev.filter(s => s !== scope) : [...prev, scope]
    );
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = keyName.trim();
    if (!trimmed) {
      setFormError('Enter a name for this API key');
      return;
    }
    if (selectedScopes.length === 0) {
      setFormError('Select at least one permission scope');
      return;
    }

    setSubmitting(true);
    setFormError(null);
    try {
      const created = await createApiKey({
        name: trimmed,
        scopes: selectedScopes,
        ...(expiresInDays !== undefined ? { expiresInDays } : {}),
      });
      // Strip plaintext before storing metadata in the list state so closing
      // the show-once modal leaves zero copies of the secret in React memory.
      const safeMetadata: ApiKeyMetadata = {
        id: created.id,
        userId: created.userId,
        name: created.name,
        keyPrefix: created.keyPrefix,
        scopes: created.scopes,
        source: created.source,
        deviceInfo: created.deviceInfo,
        lastUsedAt: created.lastUsedAt,
        expiresAt: created.expiresAt,
        revokedAt: created.revokedAt,
        createdAt: created.createdAt,
      };
      setKeys(prev => [safeMetadata, ...prev]);
      setCreatedKey(created);
      setKeyName('');
      setShowCreateForm(false);
    } catch (err) {
      if (err instanceof ApiKeysRequestError && err.status === 409) {
        setFormError(
          `Maximum of ${MAX_ACTIVE_API_KEYS} active keys reached. Revoke an unused device or key first.`
        );
      } else {
        setFormError(
          err instanceof Error ? err.message : 'Failed to create API key'
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRevoke = async (id: string) => {
    setRevokingId(id);
    setError(null);
    try {
      await revokeApiKey(id);
      const nowIso = new Date().toISOString();
      setKeys(prev =>
        prev.map(k => (k.id === id ? { ...k, revokedAt: nowIso } : k))
      );
      setConfirmRevokeId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke key');
    } finally {
      setRevokingId(null);
    }
  };

  const renderKeyRow = (key: ApiKeyMetadata, isCli: boolean) => {
    const expired = isKeyExpired(key);
    const revoked = key.revokedAt !== null;
    const isConfirming = confirmRevokeId === key.id;
    const deviceMeta = [
      key.deviceInfo?.os,
      key.deviceInfo?.cliVersion ? `v${key.deviceInfo.cliVersion}` : undefined,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div
        key={key.id}
        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-slate-700 bg-slate-800/50 ${
          revoked ? 'opacity-60' : ''
        }`}
      >
        <div className="flex items-start gap-3 min-w-0">
          {isCli ? (
            <Monitor className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
          ) : (
            <KeyRound className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
          )}
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-slate-200 truncate">
                {key.name}
              </p>
              {isCli && !revoked && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300">
                  CLI
                </span>
              )}
              {revoked && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-red-500/20 text-red-400">
                  Revoked
                </span>
              )}
              {!revoked && expired && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-yellow-500/20 text-yellow-400">
                  Expired
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
              <code className="font-mono text-slate-300">
                {key.keyPrefix}…
              </code>
              {deviceMeta && (
                <>
                  <span>&bull;</span>
                  <span>{deviceMeta}</span>
                </>
              )}
              <span>&bull;</span>
              <span>
                Last used:{' '}
                {key.lastUsedAt ? formatDate(key.lastUsedAt) : 'Never used'}
              </span>
              <span>&bull;</span>
              <span>
                Expires: {key.expiresAt ? formatDate(key.expiresAt) : 'Never'}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {key.scopes.map(scope => (
                <span
                  key={scope}
                  className="text-xs px-2 py-0.5 rounded-md border border-slate-700 bg-slate-900/60 text-slate-300"
                >
                  {isCli ? getScopeShortLabel(scope) : scope}
                </span>
              ))}
            </div>
          </div>
        </div>

        {!revoked && (
          <div className="flex items-center gap-2 shrink-0">
            {isConfirming ? (
              <>
                <button
                  type="button"
                  disabled={revokingId === key.id}
                  onClick={() => handleConfirmRevoke(key.id)}
                  className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-xs font-medium text-white transition-colors"
                >
                  {revokingId === key.id ? 'Revoking…' : 'Confirm'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRevokeId(null)}
                  className="px-3 py-1.5 rounded-lg border border-slate-600 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmRevokeId(key.id)}
                className="text-xs font-medium text-red-400 hover:text-red-300 px-2.5 py-1.5 rounded-lg hover:bg-red-500/10 transition-colors"
              >
                Revoke
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Primary Card: Connected CLI & Agents */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2 sm:gap-3 mb-1.5">
              <Terminal className="w-5 h-5 text-blue-400" />
              <h2 className="text-lg font-semibold text-slate-100">
                Connected CLI &amp; Agents
              </h2>
              <span className="text-xs px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-300">
                {activeCount} / {MAX_ACTIVE_API_KEYS} active
              </span>
            </div>
            <p className="text-sm text-slate-400">
              Devices authorized via{' '}
              <code className="font-mono text-xs text-slate-200">
                thumpiks auth login
              </code>
              . Revoking immediately disconnects that device.
            </p>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300"
          >
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <RefreshCw className="w-6 h-6 animate-spin text-slate-500" />
          </div>
        ) : cliDevices.length > 0 ? (
          <div className="space-y-3">
            {cliDevices.map(key => renderKeyRow(key, true))}
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/30 px-4 py-6 text-center text-sm text-slate-400">
            No CLI devices connected yet. Run{' '}
            <code className="font-mono text-xs text-slate-200">
              thumpiks auth login
            </code>{' '}
            in your terminal to connect a CLI or AI coding agent.
          </div>
        )}
      </div>

      {/* Secondary Card (Collapsed by default): Manual API Keys */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-2xl overflow-hidden">
        <button
          type="button"
          aria-expanded={manualOpen}
          onClick={() => setManualOpen(prev => !prev)}
          className="w-full px-4 sm:px-6 py-4 flex items-center justify-between gap-3 text-left hover:bg-slate-800/40 transition-colors"
        >
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <KeyRound className="w-4 h-4 text-slate-400" />
              <h2 className="text-base font-semibold text-slate-100">
                Manual API Keys (CI / Headless Automation)
              </h2>
              {manualKeys.length > 0 && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">
                  {manualKeys.filter(isKeyActive).length}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Optional keys for CI pipelines, scripts, or tools without a
              browser.
            </p>
          </div>
          {manualOpen ? (
            <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
          )}
        </button>

        {manualOpen && (
          <div className="border-t border-slate-800 px-4 sm:px-6 py-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-slate-400">
                Manual keys share the {MAX_ACTIVE_API_KEYS}-active-key limit and
                cannot change passwords, billing, or account settings.
              </p>
              <button
                type="button"
                disabled={atLimit}
                onClick={() => {
                  setShowCreateForm(prev => !prev);
                  setFormError(null);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-medium text-white transition-colors shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                Create API Key
              </button>
            </div>

            {atLimit && (
              <p className="text-xs text-yellow-400">
                You have reached the maximum of {MAX_ACTIVE_API_KEYS} active
                keys. Revoke an unused device or key to create a new one.
              </p>
            )}

            {showCreateForm && (
              <form
                onSubmit={handleCreate}
                className="rounded-xl border border-slate-700 bg-slate-800/40 p-4 space-y-4"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="api-key-name-input"
                      className="block text-xs font-medium text-slate-300 mb-1.5"
                    >
                      Key Name
                    </label>
                    <input
                      id="api-key-name-input"
                      type="text"
                      maxLength={64}
                      value={keyName}
                      onChange={e => setKeyName(e.target.value)}
                      placeholder="e.g. GitHub Actions CI"
                      className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="api-key-expiry-select"
                      className="block text-xs font-medium text-slate-300 mb-1.5"
                    >
                      Expiration
                    </label>
                    <select
                      id="api-key-expiry-select"
                      value={
                        expiresInDays === undefined ? '' : String(expiresInDays)
                      }
                      onChange={e =>
                        setExpiresInDays(
                          e.target.value === ''
                            ? undefined
                            : Number(e.target.value)
                        )
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                    >
                      {EXPIRY_PRESETS.map(preset => (
                        <option
                          key={preset.label}
                          value={
                            preset.days === undefined ? '' : String(preset.days)
                          }
                        >
                          {preset.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <span className="text-xs font-medium text-slate-300">
                      Permission Scopes
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedScopes([...CLI_RECOMMENDED_SCOPES])
                      }
                      className="text-xs text-blue-400 hover:text-blue-300 transition-colors"
                    >
                      Select all CLI scopes
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {API_KEY_SCOPE_OPTIONS.map(option => {
                      const checked = selectedScopes.includes(option.value);
                      const checkboxId = `api-key-scope-${option.value.replace(/[^a-z0-9]/gi, '-')}`;
                      return (
                        <div
                          key={option.value}
                          className={`flex items-start gap-2.5 p-2.5 rounded-lg border transition-colors ${
                            checked
                              ? 'border-blue-500/60 bg-blue-500/10'
                              : 'border-slate-700 bg-slate-900/60 hover:border-slate-600'
                          }`}
                        >
                          <input
                            id={checkboxId}
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleScope(option.value)}
                            className="mt-0.5 accent-blue-600"
                          />
                          <label
                            htmlFor={checkboxId}
                            className="min-w-0 flex-1 cursor-pointer text-xs font-medium text-slate-200"
                          >
                            {option.label}
                            <span className="block font-normal text-slate-400">
                              {option.description}
                            </span>
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {formError && (
                  <p role="alert" className="text-xs text-red-400">
                    {formError}
                  </p>
                )}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowCreateForm(false)}
                    className="px-3.5 py-2 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-medium text-white transition-colors"
                  >
                    {submitting ? 'Creating…' : 'Generate Key'}
                  </button>
                </div>
              </form>
            )}

            {manualKeys.length > 0 ? (
              <div className="space-y-3">
                {manualKeys.map(key => renderKeyRow(key, false))}
              </div>
            ) : (
              <p className="text-sm text-slate-400 text-center py-4">
                No manual API keys created yet.
              </p>
            )}
          </div>
        )}
      </div>

      {createdKey && (
        <ApiKeyCreatedModal
          keyName={createdKey.name}
          plaintext={createdKey.plaintext}
          onClose={() => setCreatedKey(null)}
        />
      )}
    </div>
  );
};
