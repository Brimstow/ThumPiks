import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Monitor,
  RefreshCw,
  Shield,
  Terminal,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../../../contexts/AuthContext';
import {
  ApiKeysRequestError,
  approveDeviceCode,
  denyDeviceCode,
  verifyDeviceCode,
} from '../services/api-keys.service';
import {
  getScopeLabel,
  type PendingDeviceVerification,
} from '../types';

type PageView =
  | 'enter_code'
  | 'loading'
  | 'confirm'
  | 'approved'
  | 'denied'
  | 'error';

export const CliAuthorizePage: React.FC = () => {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryCode = searchParams.get('user_code') ?? '';

  const [view, setView] = useState<PageView>(
    queryCode.trim().length > 0 ? 'loading' : 'enter_code'
  );
  const [manualCode, setManualCode] = useState(queryCode);
  const [verification, setVerification] =
    useState<PendingDeviceVerification | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const trimmed = queryCode.trim();
    if (!trimmed) {
      setView('enter_code');
      setVerification(null);
      return;
    }

    let active = true;
    const inspect = async () => {
      setView('loading');
      setErrorMessage(null);
      try {
        // Strictly GET verify — NEVER auto-approve on mount
        const data = await verifyDeviceCode(trimmed);
        if (active) {
          setVerification(data);
          setView('confirm');
        }
      } catch (err) {
        if (active) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : 'This authorization code is invalid or has expired'
          );
          setView('error');
        }
      }
    };
    void inspect();
    return () => {
      active = false;
    };
  }, [queryCode]);

  const handleCodeSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const cleaned = manualCode.trim().toUpperCase();
    if (!cleaned) return;
    setSearchParams({ user_code: cleaned });
  };

  const handleApprove = async () => {
    if (!verification) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await approveDeviceCode(verification.userCode);
      setView('approved');
    } catch (err) {
      if (err instanceof ApiKeysRequestError && err.status === 409) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to approve CLI device'
        );
        setView('error');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeny = async () => {
    if (!verification) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await denyDeviceCode(verification.userCode);
      setView('denied');
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to deny request'
      );
      setView('error');
    } finally {
      setSubmitting(false);
    }
  };

  const atKeyLimit =
    verification !== null &&
    verification.activeKeyCount >= verification.maxActiveKeys;

  const deviceMeta = [
    verification?.deviceInfo?.hostname,
    verification?.deviceInfo?.cliVersion
      ? `CLI v${verification.deviceInfo.cliVersion}`
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
      <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900/80 p-6 sm:p-8 shadow-2xl space-y-6">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-blue-600 text-white shrink-0">
            <Terminal className="w-5 h-5" />
          </span>
          <div>
            <h1 className="text-xl font-semibold text-slate-100">
              Authorize ThumPiks CLI
            </h1>
            {user?.email && (
              <p className="text-xs text-slate-400">
                Signed in as{' '}
                <span className="text-slate-200 font-medium">{user.email}</span>
              </p>
            )}
          </div>
        </div>

        {view === 'enter_code' && (
          <form onSubmit={handleCodeSubmit} className="space-y-4">
            <p className="text-sm text-slate-400">
              Enter the 8-character verification code displayed in your terminal
              to connect your CLI or AI coding agent.
            </p>
            <div>
              <label
                htmlFor="device-code-input"
                className="block text-xs font-medium text-slate-300 mb-1.5"
              >
                Verification Code
              </label>
              <input
                id="device-code-input"
                type="text"
                value={manualCode}
                onChange={e => setManualCode(e.target.value.toUpperCase())}
                placeholder="BCDF-GHJK"
                maxLength={12}
                autoComplete="off"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-center font-mono text-2xl tracking-[0.2em] text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-blue-500"
              />
            </div>
            <button
              type="submit"
              disabled={manualCode.trim().length < 8}
              className="w-full rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 py-3 text-sm font-medium text-white transition-colors"
            >
              Continue
            </button>
          </form>
        )}

        {view === 'loading' && (
          <div className="flex flex-col items-center justify-center py-8 gap-3 text-sm text-slate-400">
            <RefreshCw className="w-7 h-7 animate-spin text-blue-400" />
            <span>Verifying device code…</span>
          </div>
        )}

        {view === 'confirm' && verification && (
          <div className="space-y-5">
            <div className="rounded-xl border border-blue-500/40 bg-slate-950 p-4 text-center space-y-1">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
                Verification Code
              </p>
              <p
                data-testid="device-user-code"
                className="font-mono text-3xl font-bold tracking-[0.2em] text-slate-100"
              >
                {verification.userCode}
              </p>
              <p className="text-xs text-slate-400">
                Confirm this code matches your terminal before approving.
              </p>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-800/40 px-4 py-3">
              <div className="flex items-center gap-3 min-w-0">
                <Monitor className="w-5 h-5 text-slate-400 shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-100 truncate">
                    {verification.deviceName}
                  </p>
                  {deviceMeta && (
                    <p className="text-xs text-slate-400 truncate">
                      {deviceMeta}
                    </p>
                  )}
                </div>
              </div>
              <span className="text-xs px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 shrink-0">
                CLI
              </span>
            </div>

            <div className="space-y-2.5">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                This device will be able to
              </p>
              <ul className="space-y-2 text-sm text-slate-200">
                {verification.scopes.map(scope => (
                  <li key={scope} className="flex items-center gap-2.5">
                    <Check className="w-4 h-4 text-green-400 shrink-0" />
                    <span>{getScopeLabel(scope)}</span>
                  </li>
                ))}
              </ul>
              <div className="flex items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-800/40 p-3 text-xs text-slate-400">
                <Shield className="w-4 h-4 text-slate-300 shrink-0 mt-0.5" />
                <span>
                  Cannot change your password, manage billing, create API keys,
                  or delete your account. You can revoke access anytime in
                  Account → Security.
                </span>
              </div>
            </div>

            {atKeyLimit && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border border-yellow-500/30 bg-yellow-500/10 p-3 text-xs text-yellow-200"
              >
                <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
                <span>
                  You already have {verification.activeKeyCount} /{' '}
                  {verification.maxActiveKeys} active CLI or API keys.{' '}
                  <Link
                    to="/dashboard/account/security"
                    className="underline text-yellow-100"
                  >
                    Revoke one in Security Settings
                  </Link>{' '}
                  before approving.
                </span>
              </div>
            )}

            {errorMessage && (
              <p role="alert" className="text-xs text-red-400">
                {errorMessage}
              </p>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-3 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={handleDeny}
                className="sm:flex-1 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 py-2.5 px-4 text-sm font-medium text-slate-200 transition-colors"
              >
                Deny
              </button>
              <button
                type="button"
                disabled={submitting || atKeyLimit}
                onClick={handleApprove}
                className="sm:flex-[2] rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed py-2.5 px-4 text-sm font-medium text-white transition-colors"
              >
                {submitting ? 'Approving…' : 'Approve CLI Access'}
              </button>
            </div>
          </div>
        )}

        {view === 'approved' && (
          <div className="text-center space-y-4 py-2">
            <CheckCircle2 className="w-12 h-12 text-green-400 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-slate-100">
                Device Connected
              </h2>
              <p className="text-sm text-slate-400">
                {verification?.deviceName ?? 'ThumPiks CLI'} is now authorized.
                You can close this tab and return to your terminal.
              </p>
            </div>
            <Link
              to="/dashboard/account/security"
              className="inline-flex items-center justify-center rounded-xl bg-blue-600 hover:bg-blue-500 px-4 py-2.5 text-sm font-medium text-white transition-colors"
            >
              Manage Connected Devices
            </Link>
          </div>
        )}

        {view === 'denied' && (
          <div className="text-center space-y-4 py-2">
            <XCircle className="w-12 h-12 text-red-400 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-slate-100">
                Access Denied
              </h2>
              <p className="text-sm text-slate-400">
                The authorization request was rejected. No CLI key was created.
              </p>
            </div>
            <Link
              to="/dashboard"
              className="inline-flex items-center justify-center rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 px-4 py-2.5 text-sm font-medium text-slate-200 transition-colors"
            >
              Back to Dashboard
            </Link>
          </div>
        )}

        {view === 'error' && (
          <div className="text-center space-y-4 py-2">
            <AlertTriangle className="w-12 h-12 text-yellow-400 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-slate-100">
                Invalid or Expired Code
              </h2>
              <p className="text-sm text-slate-400">
                {errorMessage ??
                  'This authorization code is invalid or has expired.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setManualCode('');
                setSearchParams({});
              }}
              className="inline-flex items-center justify-center rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 px-4 py-2.5 text-sm font-medium text-slate-200 transition-colors"
            >
              Enter Another Code
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
