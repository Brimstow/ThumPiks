import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ImagePlus, Loader2, Sparkles, User, UserCircle, X } from 'lucide-react';
import Tooltip from '../../ui/Tooltip';
import {
  isSafeAssetUrl,
  SavedAssetPickerDrawer,
  type SavedAssetSelection,
} from '../../../features/user-assets';
import {
  AvatarPromptHelperBar,
  AvatarSelectorModal,
  EXPRESSION_LABELS,
  EXPRESSION_TAGS,
  listFaceAvatars,
  patchPromptAvatarToken,
  removeAvatarTokenFromPrompt,
  toAvatarSlug,
  useAvatarPromptChain,
  type AvatarModifierToken,
  type AvatarSelectionSummary,
  type ExpressionTag,
  type FaceAvatarRecord,
} from '../../../features/face-avatar';
import { STYLE_PRESETS } from './constants';

const MAX_SAVED_FACES = 3;

export interface QuickEditAiGenerateProps {
  aiPrompt: string;
  setAiPrompt: (prompt: string) => void;
  selectedStyle: string | null;
  setSelectedStyle: (style: string | null) => void;
  savedFaces?: SavedAssetSelection[];
  onSavedFacesChange?: (next: SavedAssetSelection[]) => void;
  savedLogo?: SavedAssetSelection | null;
  onSavedLogoChange?: (next: SavedAssetSelection | null) => void;
  selectedAvatar?: AvatarSelectionSummary | null;
  onSelectedAvatarChange?: (next: AvatarSelectionSummary | null) => void;
  onAvailableAvatarsChange?: (avatars: FaceAvatarRecord[]) => void;
  loading: boolean;
  onGenerate: () => void;
  onBack: () => void;
}

const QuickEditAiGenerate: React.FC<QuickEditAiGenerateProps> = ({
  aiPrompt,
  setAiPrompt,
  selectedStyle,
  setSelectedStyle,
  savedFaces,
  onSavedFacesChange,
  savedLogo,
  onSavedLogoChange,
  selectedAvatar,
  onSelectedAvatarChange,
  onAvailableAvatarsChange,
  loading,
  onGenerate,
  onBack,
}) => {
  const [internalFaces, setInternalFaces] = useState<SavedAssetSelection[]>([]);
  const [internalLogo, setInternalLogo] = useState<SavedAssetSelection | null>(null);
  const [internalAvatar, setInternalAvatar] = useState<AvatarSelectionSummary | null>(null);
  const [availableAvatars, setAvailableAvatars] = useState<FaceAvatarRecord[]>([]);
  const [pickerRole, setPickerRole] = useState<'face' | 'logo' | null>(null);
  const [isAvatarModalOpen, setIsAvatarModalOpen] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);

  const avatarsLoadedRef = useRef(false);
  const avatarsFetchingRef = useRef(false);
  const avatarsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      avatarsAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (
      !aiPrompt.includes('@') ||
      avatarsLoadedRef.current ||
      avatarsFetchingRef.current
    ) {
      return;
    }
    avatarsFetchingRef.current = true;
    const controller = new AbortController();
    avatarsAbortRef.current = controller;
    void Promise.resolve(listFaceAvatars({ signal: controller.signal }))
      .then(list => {
        if (controller.signal.aborted) return;
        if (Array.isArray(list)) {
          setAvailableAvatars(list);
          onAvailableAvatarsChange?.(list);
          avatarsLoadedRef.current = true;
        }
      })
      .catch(() => {
        // Leave avatarsLoadedRef false so a later prompt edit can retry after transient errors
      })
      .finally(() => {
        avatarsFetchingRef.current = false;
      });
  }, [aiPrompt, onAvailableAvatarsChange]);

  const avatarChain = useAvatarPromptChain({
    prompt: aiPrompt,
    setPrompt: setAiPrompt,
    avatars: availableAvatars,
    textareaRef: promptRef,
  });

  const activeFaces = onSavedFacesChange ? (savedFaces ?? []) : internalFaces;
  const activeLogo = onSavedLogoChange ? (savedLogo ?? null) : internalLogo;
  const activeAvatar = onSelectedAvatarChange
    ? (selectedAvatar ?? null)
    : internalAvatar;

  const maxSavedFaces = activeAvatar ? MAX_SAVED_FACES - 1 : MAX_SAVED_FACES;
  const isAvatarDisabled = !activeAvatar && activeFaces.length >= MAX_SAVED_FACES;

  const updateFaces = (next: SavedAssetSelection[]) => {
    const capped = next.slice(0, maxSavedFaces);
    if (onSavedFacesChange) {
      onSavedFacesChange(capped);
    } else {
      setInternalFaces(capped);
    }
  };

  const updateLogo = (next: SavedAssetSelection | null) => {
    if (onSavedLogoChange) {
      onSavedLogoChange(next);
    } else {
      setInternalLogo(next);
    }
  };

  const updateAvatar = (next: AvatarSelectionSummary | null) => {
    if (next !== null && activeFaces.length >= MAX_SAVED_FACES) {
      return;
    }
    if (onSelectedAvatarChange) {
      onSelectedAvatarChange(next);
    } else {
      setInternalAvatar(next);
    }
    if (next) {
      const hasExplicitMods = Boolean(next.modifiers && next.modifiers.length > 0);
      if (hasExplicitMods || avatarChain.parsedChain) {
        const slug = toAvatarSlug(next.name);
        const nextMods: AvatarModifierToken[] = [
          ...(next.modifiers ?? []),
          ...(next.expression &&
          next.expression !== 'neutral' &&
          next.expression !== 'custom' &&
          !(next.modifiers ?? []).includes(
            next.expression as AvatarModifierToken
          )
            ? [next.expression as AvatarModifierToken]
            : []),
        ];
        const patched = patchPromptAvatarToken(
          aiPrompt,
          slug,
          nextMods,
          availableAvatars
        );
        setAiPrompt(patched.prompt);
      }
    } else if (avatarChain.parsedChain) {
      setAiPrompt(removeAvatarTokenFromPrompt(aiPrompt, availableAvatars));
    }
  };

  return (
    <div className="max-w-2xl mx-auto px-4 py-8">
      <button
        type="button"
        onClick={onBack}
        className="flex items-center gap-2 text-gray-400 hover:text-white mb-6 transition-colors"
      >
        <ArrowLeft className="w-4 h-4" />
        Back
      </button>

      <h2 className="text-2xl font-bold text-white mb-2">Generate with AI</h2>
      <p className="text-gray-400 mb-6">
        Tap a style to load a sample prompt — or write your own below.
      </p>

      <div className="relative">
        <textarea
          ref={promptRef}
          value={aiPrompt}
          onChange={e => {
            setAiPrompt(e.target.value);
            avatarChain.syncCaretFromTarget(e.target);
          }}
          onKeyDown={avatarChain.handleKeyDown}
          onSelect={avatarChain.handleSelectOrClick}
          onClick={avatarChain.handleSelectOrClick}
          onCompositionStart={avatarChain.handleCompositionStart}
          onCompositionEnd={avatarChain.handleCompositionEnd}
          {...avatarChain.textareaAriaProps}
          placeholder="e.g. A person reacting with shock, neon background — or @kells(clean-shaven, glasses)"
          rows={3}
          className="w-full px-4 py-3 pr-9 rounded-xl bg-gray-800 border border-gray-700
                     text-white placeholder-gray-500 focus:outline-none focus:border-amber-500
                     transition-colors resize-none"
        />
        <AvatarPromptHelperBar
          listboxId={avatarChain.listboxId}
          isOpen={avatarChain.isOpen}
          options={avatarChain.options}
          activeIndex={avatarChain.activeIndex}
          parsedChain={avatarChain.parsedChain}
          defaultAvatarSlug={avatarChain.defaultAvatarSlug}
          theme="dark"
          onApplyOption={avatarChain.applyOption}
          onRemoveModifier={mod => {
            avatarChain.removeModifier(mod);
            if (!activeAvatar) return;
            const nextMods = activeAvatar.modifiers?.filter(m => m !== mod);
            const nextAvatar: AvatarSelectionSummary = {
              ...activeAvatar,
              ...(nextMods && nextMods.length > 0
                ? { modifiers: nextMods }
                : { modifiers: undefined }),
              ...(activeAvatar.expression === mod
                ? { expression: undefined }
                : {}),
            };
            if (onSelectedAvatarChange) {
              onSelectedAvatarChange(nextAvatar);
            } else {
              setInternalAvatar(nextAvatar);
            }
          }}
          onClearChain={() => {
            avatarChain.clearChain();
            if (onSelectedAvatarChange) {
              onSelectedAvatarChange(null);
            } else {
              setInternalAvatar(null);
            }
          }}
          onApplyTypoFix={avatarChain.applyTypoFix}
          onHoverIndex={avatarChain.setActiveIndex}
        />
        {aiPrompt && (
          <Tooltip content="Clear prompt">
            <button
              type="button"
              onClick={() => {
                setAiPrompt('');
                setSelectedStyle(null);
              }}
              className="absolute top-2.5 right-2.5 text-gray-500 hover:text-white transition-colors"
              aria-label="Clear prompt"
            >
              <X className="w-4 h-4" />
            </button>
          </Tooltip>
        )}
      </div>

      {/* Saved Assets (optional) */}
      <div className="mt-4">
        <p className="text-sm text-gray-400 mb-2">Saved assets (optional)</p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setPickerRole('face')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium bg-gray-800 border border-gray-700 text-gray-200 hover:border-amber-500/70 transition-colors"
          >
            <User className="w-3.5 h-3.5" aria-hidden="true" />
            Saved Face ({activeFaces.length}/{maxSavedFaces})
          </button>
          <button
            type="button"
            disabled={isAvatarDisabled}
            title={
              isAvatarDisabled
                ? 'Remove a saved face to select an avatar (max 3 faces total)'
                : undefined
            }
            onClick={() => setIsAvatarModalOpen(true)}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              activeAvatar
                ? 'bg-indigo-500/20 border-indigo-400 text-indigo-100'
                : 'bg-gray-800 border-gray-700 text-gray-200 hover:border-amber-500/70'
            }`}
          >
            <UserCircle className="w-3.5 h-3.5" aria-hidden="true" />
            My Avatar
          </button>
          <button
            type="button"
            onClick={() => setPickerRole('logo')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium bg-gray-800 border border-gray-700 text-gray-200 hover:border-amber-500/70 transition-colors"
          >
            <ImagePlus className="w-3.5 h-3.5" aria-hidden="true" />
            Saved Logo
          </button>
        </div>

        {(activeFaces.length > 0 || activeLogo || activeAvatar) && (
          <div className="mt-2.5 flex flex-wrap gap-2" aria-label="Selected saved assets">
            {activeAvatar && (
              <span className="inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs bg-gray-800 border border-indigo-500/60 text-gray-100">
                {activeAvatar.previewUrl &&
                isSafeAssetUrl(activeAvatar.previewUrl) ? (
                  <img
                    src={activeAvatar.previewUrl}
                    alt={activeAvatar.name}
                    className="w-5 h-5 rounded-full object-cover"
                  />
                ) : (
                  <UserCircle className="w-4 h-4 text-indigo-400" aria-hidden="true" />
                )}
                <span className="max-w-[120px] truncate">{activeAvatar.name}</span>
                <select
                  aria-label="Avatar expression"
                  value={activeAvatar.expression ?? ''}
                  onChange={e => {
                    const val = e.target.value as ExpressionTag | '';
                    updateAvatar({
                      ...activeAvatar,
                      ...(val ? { expression: val } : { expression: undefined }),
                    });
                  }}
                  className="text-[11px] rounded px-1 py-0.5 bg-gray-900 border border-gray-700 text-gray-200"
                >
                  <option value="">Auto</option>
                  {EXPRESSION_TAGS.map(tag => (
                    <option key={tag} value={tag}>
                      {EXPRESSION_LABELS[tag]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label={`Remove avatar ${activeAvatar.name}`}
                  onClick={() => updateAvatar(null)}
                  className="text-gray-400 hover:text-red-400 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            )}
            {activeFaces.map(face => (
              <span
                key={`${face.source}:${face.id}`}
                className="inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs bg-gray-800 border border-gray-600 text-gray-100"
              >
                <img
                  src={face.url}
                  alt={face.name}
                  className="w-5 h-5 rounded-full object-cover"
                />
                <span className="max-w-[120px] truncate">{face.name}</span>
                <button
                  type="button"
                  aria-label={`Remove saved face ${face.name}`}
                  onClick={() =>
                    updateFaces(
                      activeFaces.filter(
                        item => !(item.source === face.source && item.id === face.id)
                      )
                    )
                  }
                  className="text-gray-400 hover:text-red-400 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            ))}
            {activeLogo && (
              <span className="inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs bg-gray-800 border border-gray-600 text-gray-100">
                <img
                  src={activeLogo.url}
                  alt={activeLogo.name}
                  className="w-5 h-5 rounded object-contain bg-gray-900/40"
                />
                <span className="max-w-[120px] truncate">{activeLogo.name}</span>
                <button
                  type="button"
                  aria-label={`Remove saved logo ${activeLogo.name}`}
                  onClick={() => updateLogo(null)}
                  className="text-gray-400 hover:text-red-400 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Style Presets */}
      <div className="mt-4">
        <p className="text-sm text-gray-500 mb-3">Style (optional)</p>
        <div className="flex flex-wrap gap-2">
          {STYLE_PRESETS.map(style => (
            <button
              key={style.id}
              type="button"
              onClick={() => {
                if (selectedStyle === style.id) {
                  setSelectedStyle(null);
                  setAiPrompt('');
                } else {
                  setSelectedStyle(style.id);
                  setAiPrompt(style.samplePrompt);
                }
              }}
              className={`px-4 py-2 rounded-full text-sm font-medium transition-all
                ${
                  selectedStyle === style.id
                    ? 'bg-amber-500/20 border-amber-500 text-amber-300 border'
                    : 'bg-gray-800 border border-gray-700 text-gray-400 hover:border-gray-600'
                }`}
            >
              {style.emoji} {style.label}
            </button>
          ))}
        </div>
      </div>

      <button
        type="button"
        onClick={onGenerate}
        disabled={loading || !aiPrompt.trim()}
        className="mt-6 w-full px-6 py-3 rounded-xl bg-amber-600 hover:bg-amber-500
                   text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed
                   transition-colors flex items-center justify-center gap-2"
      >
        {loading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin" />
            Generating...
          </>
        ) : (
          <>
            <Sparkles className="w-4 h-4" />
            Generate Thumbnail
          </>
        )}
      </button>

      <SavedAssetPickerDrawer
        isOpen={pickerRole !== null}
        role={pickerRole ?? 'face'}
        maxSelect={pickerRole === 'face' ? maxSavedFaces : 1}
        selected={
          pickerRole === 'face'
            ? activeFaces
            : activeLogo
              ? [activeLogo]
              : []
        }
        onSelect={next => {
          if (pickerRole === 'face') {
            updateFaces(next);
          } else if (pickerRole === 'logo') {
            updateLogo(next[0] ?? null);
          }
        }}
        onClose={() => setPickerRole(null)}
      />

      <AvatarSelectorModal
        isOpen={isAvatarModalOpen}
        selectedAvatar={activeAvatar}
        onSelect={updateAvatar}
        onClose={() => setIsAvatarModalOpen(false)}
      />
    </div>
  );
};

export default QuickEditAiGenerate;
