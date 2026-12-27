import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, X } from 'lucide-react';

interface ApiKeyCreatedModalProps {
  keyName: string;
  plaintext: string;
  onClose: () => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export const ApiKeyCreatedModal: React.FC<ApiKeyCreatedModalProps> = ({
  keyName,
  plaintext,
  onClose,
}) => {
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedEnv, setCopiedEnv] = useState(false);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleCopyKey = async () => {
    const ok = await copyTextSafe(plaintext);
    if (ok) {
      setCopiedKey(true);
      setCopiedEnv(false);
    }
  };

  const handleCopyEnv = async () => {
    const ok = await copyTextSafe(`THUMPIKS_API_KEY=${plaintext}`);
    if (ok) {
      setCopiedEnv(true);
      setCopiedKey(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="api-key-created-title"
    >
      <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-5 sm:p-6 shadow-2xl space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3
              id="api-key-created-title"
              className="text-lg font-semibold text-slate-100"
            >
              API Key Created
            </h3>
            <p className="text-sm text-slate-400 mt-0.5">{keyName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-start gap-2.5 rounded-xl border border-yellow-500/30 bg-yellow-500/10 p-3 text-xs text-yellow-200">
          <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
          <span>
            This key is shown <strong>only once</strong>. Copy it now — closing
            this dialog permanently clears it from view.
          </span>
        </div>

        <div className="space-y-2">
          <p className="block text-xs font-medium text-slate-400">
            Secret Key
          </p>
          <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-950 p-3">
            <code
              data-testid="api-key-plaintext"
              className="flex-1 min-w-0 break-all font-mono text-xs text-slate-100 select-all"
            >
              {plaintext}
            </code>
            <button
              type="button"
              onClick={handleCopyKey}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 px-3 py-1.5 text-xs font-medium text-white shrink-0 transition-colors"
            >
              {copiedKey ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy
                </>
              )}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button
            type="button"
            onClick={handleCopyEnv}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs font-medium text-slate-200 transition-colors"
          >
            {copiedEnv ? (
              <>
                <Check className="w-3.5 h-3.5 text-green-400" />
                Copied env snippet
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                Copy THUMPIKS_API_KEY=...
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-slate-100 hover:bg-white px-4 py-2 text-sm font-medium text-slate-900 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
