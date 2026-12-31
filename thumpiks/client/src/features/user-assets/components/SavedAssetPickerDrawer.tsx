import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, FolderOpen, Loader2, RefreshCw, Sparkles, X } from 'lucide-react';
import { getUserAssets } from '../../../services/quickEditService';
import { authGet } from '../../../utils/api';
import { trapFocusKeyDown } from '../../../utils/focusTrap';
import { isImeComposing } from '../../../utils/keyboardGuards';
import {
  computeNextSelection,
  formatAssetLoadError,
  getRoleTitle,
  getUserAssetQueryType,
  isAbortError,
  isItemSelected,
  mapUserAssetsToSelections,
  parseBrandKitFaceSelections,
  type SavedAssetPickerRole,
  type SavedAssetSelection,
  type SavedAssetSource,
} from '../utils/savedAssetPicker.utils';

export type { SavedAssetSource, SavedAssetSelection, SavedAssetPickerRole };

export interface SavedAssetPickerDrawerProps {
  isOpen: boolean;
  role: SavedAssetPickerRole;
  maxSelect: number;
  selected: SavedAssetSelection[];
  onSelect: (next: SavedAssetSelection[]) => void;
  onClose: () => void;
  onConfirm?: () => void;
}

type PickerTab = 'uploads' | 'brand_kit';

export const SavedAssetPickerDrawer: React.FC<SavedAssetPickerDrawerProps> = ({
  isOpen,
  role,
  maxSelect,
  selected,
  onSelect,
  onClose,
  onConfirm,
}) => {
  const [activeTab, setActiveTab] = useState<PickerTab>('uploads');
  const [items, setItems] = useState<SavedAssetSelection[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const titleId = useId();
  const uploadsTabId = useId();
  const brandKitTabId = useId();
  const panelId = useId();

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const uploadsTabRef = useRef<HTMLButtonElement | null>(null);
  const brandKitTabRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);

  const showTabs = role === 'face';
  const effectiveTab: PickerTab = showTabs ? activeTab : 'uploads';

  useEffect(() => {
    if (!isOpen) {
      setActiveTab('uploads');
      setItems([]);
      setIsLoading(false);
      setLimitNotice(null);
      setErrorMessage(null);
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();

    return () => {
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, [isOpen]);

  useEffect(() => {
    setActiveTab('uploads');
    setItems([]);
    setLimitNotice(null);
  }, [role]);

  useEffect(() => {
    if (selected.length < maxSelect && limitNotice) {
      setLimitNotice(null);
    }
  }, [selected.length, maxSelect, limitNotice]);

  useEffect(() => {
    if (!isOpen) return;

    const handleDocumentKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || isImeComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };

    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    const controller = new AbortController();

    const loadAssets = async () => {
      setItems([]);
      setIsLoading(true);
      setErrorMessage(null);
      try {
        let fetched: SavedAssetSelection[];
        if (effectiveTab === 'brand_kit' && role === 'face') {
          const res = await authGet('/api/brand-kit', { signal: controller.signal });
          if (!res.ok) {
            throw new Error('Failed to load Brand Kit photos. Please try again.');
          }
          const data: unknown = await res.json().catch(() => {
            throw new Error('Failed to load Brand Kit photos. Please try again.');
          });
          fetched = parseBrandKitFaceSelections(data);
        } else {
          const assets = await getUserAssets(getUserAssetQueryType(role), {
            signal: controller.signal,
          });
          fetched = mapUserAssetsToSelections(assets, role);
        }

        if (!cancelled && !controller.signal.aborted) {
          setItems(fetched);
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted || isAbortError(err)) {
          return;
        }
        setItems([]);
        setErrorMessage(
          formatAssetLoadError(err, 'Could not load saved assets. Please try again.')
        );
      } finally {
        if (!cancelled && !controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    };

    void loadAssets();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isOpen, role, effectiveTab, retryNonce]);

  if (!isOpen) return null;

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      trapFocusKeyDown(e, dialogRef.current);
      return;
    }
    if (e.key === 'Escape') {
      if (e.defaultPrevented || isImeComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const activateTab = (nextTab: PickerTab, focusTab: boolean) => {
    setActiveTab(nextTab);
    if (focusTab) {
      const targetBtn =
        nextTab === 'uploads' ? uploadsTabRef.current : brandKitTabRef.current;
      targetBtn?.focus();
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const nextTab: PickerTab = effectiveTab === 'uploads' ? 'brand_kit' : 'uploads';
      activateTab(nextTab, true);
    } else if (e.key === 'Home') {
      e.preventDefault();
      activateTab('uploads', true);
    } else if (e.key === 'End') {
      e.preventDefault();
      activateTab('brand_kit', true);
    }
  };

  const handleCardToggle = (item: SavedAssetSelection) => {
    const { next, limitReached } = computeNextSelection(selected, item, maxSelect);
    if (limitReached) {
      setLimitNotice(
        maxSelect <= 0
          ? 'Maximum limit reached. Remove an attached asset before selecting another.'
          : `You can select up to ${maxSelect} items. Deselect one to choose another.`
      );
      return;
    }
    setLimitNotice(null);
    onSelect(next);
  };

  const emptyHref = effectiveTab === 'brand_kit' ? '/dashboard/brand' : '/dashboard/uploads';
  const emptyCtaLabel =
    effectiveTab === 'brand_kit' ? 'Manage Brand Kit' : 'Go to My Uploads';
  const emptyDescription =
    effectiveTab === 'brand_kit'
      ? 'No Brand Kit photos found yet. Add headshots or photos in your Brand Kit to reuse them here.'
      : 'No saved uploads found for this category yet. Upload reusable assets in My Uploads.';

  const contentBody = (
    <div className="flex-1 overflow-y-auto p-4 space-y-3">
      {limitNotice && (
        <p
          role="status"
          className="px-3 py-2 rounded-lg text-xs font-medium bg-amber-500/15 border border-amber-500/40 text-amber-200"
        >
          {limitNotice}
        </p>
      )}

      {isLoading ? (
        <div
          role="status"
          aria-busy="true"
          className="py-12 flex flex-col items-center justify-center gap-2 text-gray-300"
        >
          <Loader2 className="w-6 h-6 animate-spin text-indigo-400" aria-hidden="true" />
          <span className="text-sm">Loading saved assets...</span>
        </div>
      ) : errorMessage ? (
        <div className="py-10 px-4 text-center space-y-3">
          <p role="alert" className="text-sm text-red-300 font-medium">
            {errorMessage}
          </p>
          <button
            type="button"
            onClick={() => setRetryNonce(prev => prev + 1)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-white border border-gray-600 transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="py-10 px-4 text-center space-y-3">
          <FolderOpen className="w-9 h-9 mx-auto text-gray-500" aria-hidden="true" />
          <p className="text-sm text-gray-300 max-w-xs mx-auto">{emptyDescription}</p>
          <a
            href={emptyHref}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors"
          >
            {emptyCtaLabel}
          </a>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {items.map(item => {
            const isSelected = isItemSelected(selected, item);
            return (
              <button
                key={`${item.source}:${item.id}`}
                type="button"
                aria-pressed={isSelected}
                onClick={() => handleCardToggle(item)}
                className={`group relative flex flex-col rounded-xl overflow-hidden border text-left transition-all focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                  isSelected
                    ? 'border-indigo-400 bg-indigo-500/15 ring-1 ring-indigo-400'
                    : 'border-gray-700 bg-gray-800/80 hover:border-gray-500'
                }`}
              >
                <div className="relative aspect-square w-full bg-gray-900 overflow-hidden">
                  <img
                    src={item.url}
                    alt={item.name}
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className="absolute top-2 right-2 w-6 h-6 rounded-full bg-indigo-500 text-white flex items-center justify-center shadow"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </span>
                  )}
                </div>
                <span className="px-2.5 py-2 text-xs font-medium text-gray-100 truncate w-full">
                  {item.name}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/65 flex justify-end"
      role="presentation"
      onPointerDown={e => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onMouseDown={e => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={e => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
      onKeyDown={handleDialogKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full max-w-md h-full bg-gray-900 border-l border-gray-700 shadow-2xl flex flex-col text-white focus:outline-none"
      >
        <div className="px-4 py-3.5 border-b border-gray-700 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-indigo-400 flex-shrink-0" aria-hidden="true" />
            <h2 id={titleId} className="text-base font-semibold text-white truncate">
              {getRoleTitle(role)}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close saved asset picker"
            className="p-1.5 rounded-md text-gray-300 hover:bg-gray-800 hover:text-white transition-colors"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {showTabs && (
          <div
            role="tablist"
            aria-label="Saved asset sources"
            className="px-4 pt-3 pb-2 border-b border-gray-800 flex gap-2"
          >
            <button
              ref={uploadsTabRef}
              type="button"
              role="tab"
              id={uploadsTabId}
              tabIndex={effectiveTab === 'uploads' ? 0 : -1}
              aria-selected={effectiveTab === 'uploads'}
              aria-controls={panelId}
              onClick={() => activateTab('uploads', false)}
              onKeyDown={handleTabKeyDown}
              className={`flex-1 px-3 py-2 rounded-lg text-xs font-medium border transition-colors ${
                effectiveTab === 'uploads'
                  ? 'bg-indigo-600/25 border-indigo-400 text-indigo-100'
                  : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-700'
              }`}
            >
              My Uploads
            </button>
            <button
              ref={brandKitTabRef}
              type="button"
              role="tab"
              id={brandKitTabId}
              tabIndex={effectiveTab === 'brand_kit' ? 0 : -1}
              aria-selected={effectiveTab === 'brand_kit'}
              aria-controls={panelId}
              onClick={() => activateTab('brand_kit', false)}
              onKeyDown={handleTabKeyDown}
              className={`flex-1 px-3 py-2 rounded-lg text-xs font-medium border transition-colors ${
                effectiveTab === 'brand_kit'
                  ? 'bg-indigo-600/25 border-indigo-400 text-indigo-100'
                  : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-700'
              }`}
            >
              Brand Kit
            </button>
          </div>
        )}

        {showTabs ? (
          <div
            id={panelId}
            role="tabpanel"
            aria-labelledby={effectiveTab === 'uploads' ? uploadsTabId : brandKitTabId}
            className="flex-1 flex flex-col min-h-0"
          >
            {contentBody}
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-0">{contentBody}</div>
        )}

        <div className="px-4 py-3 border-t border-gray-700 flex items-center justify-between gap-3">
          <span className="text-xs text-gray-300">
            {selected.length}/{maxSelect} selected
          </span>
          <button
            type="button"
            onClick={onConfirm ?? onClose}
            className="px-4 py-2 rounded-lg text-sm font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

export default SavedAssetPickerDrawer;
