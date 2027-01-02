import React, { useEffect, useId, useRef, useState } from 'react';
import { FolderOpen, ImagePlus, Layers, Link2, Monitor, Sparkles, User, UserCircle, X } from 'lucide-react';
import {
  extractFirstYouTubeUrl,
  isYouTubeUrl,
  prepareImageAsset,
  type ClientAssetRole,
  type PreparedImageAsset,
} from '../utils/assetImagePrep';
import {
  isSafeAssetUrl,
  SavedAssetPickerDrawer,
  type SavedAssetPickerRole,
  type SavedAssetSelection,
} from '../features/user-assets';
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
} from '../features/face-avatar';
import { isImeComposing } from '../utils/keyboardGuards';
import { trapFocusKeyDown } from '../utils/focusTrap';

export type GenerationTierChoice = 'flash' | 'standard' | 'pro';

export interface CreateThumbnailLayeredOptions {
  layered: boolean;
  variants: 1 | 3;
  tier: GenerationTierChoice;
  headline?: string;
  assets?: {
    faces?: string[];
    faceAssetIds?: string[];
    brandPhotoIds?: string[];
    avatarId?: string;
    avatarPhotoId?: string;
    avatarModifiers?: AvatarModifierToken[];
    expression?: ExpressionTag;
    logo?: string;
    logoAssetId?: string;
    screenshot?: string;
    screenshotAssetId?: string;
    inspire?: string;
  };
}

interface CreateThumbnailProps {
  onClose: () => void;
  onCreate: (
    prompt: string,
    style: string,
    projectId: string,
    options?: CreateThumbnailLayeredOptions
  ) => void | Promise<void>;
  projects: { id: string; name: string }[];
}

const MAX_FACES = 3;

const CreateThumbnail: React.FC<CreateThumbnailProps> = ({
  onClose,
  onCreate,
  projects,
}) => {
  const [prompt, setPrompt] = useState('');
  const [style, setStyle] = useState('bold');
  const [projectId, setProjectId] = useState(
    projects.length > 0 ? projects[0].id : ''
  );
  const [layered, setLayered] = useState(true);
  const [variants, setVariants] = useState<1 | 3>(3);
  const [tier, setTier] = useState<GenerationTierChoice>('standard');
  const [headline, setHeadline] = useState('');
  const [faces, setFaces] = useState<PreparedImageAsset[]>([]);
  const [savedFaces, setSavedFaces] = useState<SavedAssetSelection[]>([]);
  const [selectedAvatar, setSelectedAvatar] = useState<AvatarSelectionSummary | null>(null);
  const [availableAvatars, setAvailableAvatars] = useState<FaceAvatarRecord[]>([]);
  const [isAvatarModalOpen, setIsAvatarModalOpen] = useState(false);
  const [logo, setLogo] = useState<PreparedImageAsset | null>(null);
  const [savedLogo, setSavedLogo] = useState<SavedAssetSelection | null>(null);
  const [screenshot, setScreenshot] = useState<PreparedImageAsset | null>(null);
  const [savedScreenshot, setSavedScreenshot] = useState<SavedAssetSelection | null>(null);
  const [pickerRole, setPickerRole] = useState<SavedAssetPickerRole | null>(null);
  const [inspireImage, setInspireImage] = useState<PreparedImageAsset | null>(null);
  const [inspireUrl, setInspireUrl] = useState('');
  const [draftInspireUrl, setDraftInspireUrl] = useState('');
  const [showInspirePopover, setShowInspirePopover] = useState(false);
  const [assetError, setAssetError] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const inspireBtnRef = useRef<HTMLButtonElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const faceInputRef = useRef<HTMLInputElement | null>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const screenshotInputRef = useRef<HTMLInputElement | null>(null);
  const inspireInputRef = useRef<HTMLInputElement | null>(null);
  const facesCountRef = useRef(faces.length);
  const savedFacesCountRef = useRef(savedFaces.length);
  const hasAvatarRef = useRef(selectedAvatar !== null);
  const logoSelectionSeqRef = useRef(0);
  const screenshotSelectionSeqRef = useRef(0);

  useEffect(() => {
    facesCountRef.current = faces.length;
  }, [faces.length]);

  useEffect(() => {
    savedFacesCountRef.current = savedFaces.length;
  }, [savedFaces.length]);

  useEffect(() => {
    hasAvatarRef.current = selectedAvatar !== null;
  }, [selectedAvatar]);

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
      !prompt.includes('@') ||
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
          avatarsLoadedRef.current = true;
        }
      })
      .catch(() => {
        // Leave avatarsLoadedRef false so a later prompt edit can retry after transient errors
      })
      .finally(() => {
        avatarsFetchingRef.current = false;
      });
  }, [prompt]);

  const avatarChain = useAvatarPromptChain({
    prompt,
    setPrompt,
    avatars: availableAvatars,
    textareaRef: promptRef,
  });

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (promptRef.current ?? dialogRef.current)?.focus();
    return () => {
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, []);

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (pickerRole !== null || isAvatarModalOpen) return;
    if (e.key === 'Tab') {
      trapFocusKeyDown(e, dialogRef.current);
      return;
    }
    if (e.key !== 'Escape') return;
    if (e.defaultPrevented || isImeComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (showInspirePopover) {
      setShowInspirePopover(false);
      setDraftInspireUrl(inspireUrl);
      if (inspireBtnRef.current?.isConnected) {
        inspireBtnRef.current.focus();
      } else {
        dialogRef.current?.focus();
      }
    } else {
      onClose();
    }
  };

  const isDark = document.documentElement.classList.contains('dark');
  const theme = isDark ? 'dark' : 'light';

  const hasInspire = Boolean(inspireImage || inspireUrl.trim());
  const hasVisibleAssets =
    faces.length > 0 ||
    savedFaces.length > 0 ||
    selectedAvatar !== null ||
    (layered &&
      Boolean(logo || savedLogo || screenshot || savedScreenshot || hasInspire));
  const avatarSlots = selectedAvatar ? 1 : 0;
  const explicitFaceCount = faces.length + savedFaces.length;
  const totalFaceCount = explicitFaceCount + avatarSlots;
  const maxSavedFaces = Math.max(0, MAX_FACES - avatarSlots - faces.length);
  const isAvatarSelectDisabled = !selectedAvatar && explicitFaceCount >= MAX_FACES;

  const handlePromptChange = (val: string) => {
    setPrompt(val);
    // Auto-extract pasted YouTube link into the Inspire chip when empty in Editable Layers mode
    if (layered && !hasInspire) {
      const yt = extractFirstYouTubeUrl(val);
      if (yt) {
        setInspireUrl(yt);
      }
    }
  };

  const handleFilePick = async (
    e: React.ChangeEvent<HTMLInputElement>,
    role: ClientAssetRole
  ) => {
    const files = Array.from(e.target.files ?? []);
    // Reset so re-picking the same file triggers change again
    e.target.value = '';
    if (files.length === 0) return;

    setAssetError(null);
    let slotSeqRef: React.MutableRefObject<number> | null = null;
    let opSeq = 0;
    try {
      if (role === 'face') {
        const remaining = Math.max(
          0,
          MAX_FACES -
            (hasAvatarRef.current ? 1 : 0) -
            facesCountRef.current -
            savedFacesCountRef.current
        );
        if (remaining === 0) {
          setAssetError(
            'Maximum of 3 faces (including your avatar) reached.'
          );
          return;
        }
        const selected = files.slice(0, remaining);
        const prepared = await Promise.all(selected.map(f => prepareImageAsset(f, 'face')));
        const allowed = Math.max(
          0,
          MAX_FACES - (hasAvatarRef.current ? 1 : 0) - savedFacesCountRef.current
        );
        const remainingAfterPrep = Math.max(0, allowed - facesCountRef.current);
        const accepted = prepared.slice(0, remainingAfterPrep);
        if (accepted.length < prepared.length) {
          setAssetError(
            'Some face images could not be added because the maximum of 3 faces (including your avatar) was reached.'
          );
        }
        if (accepted.length === 0) return;
        facesCountRef.current = Math.min(
          allowed,
          facesCountRef.current + accepted.length
        );
        setFaces(prev => [...prev, ...accepted].slice(0, allowed));
      } else if (role === 'logo') {
        slotSeqRef = logoSelectionSeqRef;
        opSeq = ++logoSelectionSeqRef.current;
        const prepared = await prepareImageAsset(files[0], 'logo');
        if (opSeq !== logoSelectionSeqRef.current) return;
        setLogo(prepared);
        setSavedLogo(null);
      } else if (role === 'screenshot') {
        slotSeqRef = screenshotSelectionSeqRef;
        opSeq = ++screenshotSelectionSeqRef.current;
        const prepared = await prepareImageAsset(files[0], 'screenshot');
        if (opSeq !== screenshotSelectionSeqRef.current) return;
        setScreenshot(prepared);
        setSavedScreenshot(null);
      } else {
        const prepared = await prepareImageAsset(files[0], 'inspire');
        setInspireImage(prepared);
        setInspireUrl('');
        setDraftInspireUrl('');
        setShowInspirePopover(false);
      }
    } catch (err) {
      if (slotSeqRef && opSeq !== slotSeqRef.current) return;
      setAssetError(err instanceof Error ? err.message : 'Could not load image asset.');
    }
  };

  const handleApplyInspireUrl = () => {
    const trimmed = draftInspireUrl.trim();
    if (!trimmed) return;
    if (!isYouTubeUrl(trimmed)) {
      setAssetError('Enter a valid YouTube URL (youtube.com/watch, youtu.be, or shorts).');
      return;
    }
    setAssetError(null);
    setInspireImage(null);
    setInspireUrl(trimmed);
    setShowInspirePopover(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || !projectId) return;

    setAssetError(null);
    setIsGenerating(true);
    try {
      const assetsPayload: CreateThumbnailLayeredOptions['assets'] = {};
      if (faces.length > 0) assetsPayload.faces = faces.map(f => f.dataUri);
      const faceAssetIds = savedFaces
        .filter(sf => sf.source === 'user_asset')
        .map(sf => sf.id);
      const brandPhotoIds = savedFaces
        .filter(sf => sf.source === 'brand_photo')
        .map(sf => sf.id);
      if (faceAssetIds.length > 0) assetsPayload.faceAssetIds = faceAssetIds;
      if (brandPhotoIds.length > 0) assetsPayload.brandPhotoIds = brandPhotoIds;
      if (selectedAvatar) {
        assetsPayload.avatarId = selectedAvatar.id;
        if (selectedAvatar.photoId) {
          assetsPayload.avatarPhotoId = selectedAvatar.photoId;
        }
        const inlineOwnsParams =
          avatarChain.parsedChain?.avatarId === selectedAvatar.id &&
          avatarChain.parsedChain.rawToken.includes('(');
        if (inlineOwnsParams && avatarChain.parsedChain) {
          if (avatarChain.parsedChain.expression) {
            assetsPayload.expression = avatarChain.parsedChain.expression;
          }
          if (avatarChain.parsedChain.modifiers.length > 0) {
            assetsPayload.avatarModifiers = avatarChain.parsedChain.modifiers;
          }
        } else {
          if (selectedAvatar.expression) {
            assetsPayload.expression = selectedAvatar.expression;
          }
          if (selectedAvatar.modifiers && selectedAvatar.modifiers.length > 0) {
            assetsPayload.avatarModifiers = selectedAvatar.modifiers;
          }
        }
      } else if (avatarChain.parsedChain?.avatarId) {
        assetsPayload.avatarId = avatarChain.parsedChain.avatarId;
        if (avatarChain.parsedChain.expression) {
          assetsPayload.expression = avatarChain.parsedChain.expression;
        }
        if (avatarChain.parsedChain.modifiers.length > 0) {
          assetsPayload.avatarModifiers = avatarChain.parsedChain.modifiers;
        }
      }
      if (layered) {
        if (logo) {
          assetsPayload.logo = logo.dataUri;
        } else if (savedLogo) {
          assetsPayload.logoAssetId = savedLogo.id;
        }
        if (screenshot) {
          assetsPayload.screenshot = screenshot.dataUri;
        } else if (savedScreenshot) {
          assetsPayload.screenshotAssetId = savedScreenshot.id;
        }
        if (inspireImage) assetsPayload.inspire = inspireImage.dataUri;
        else if (inspireUrl.trim() && isYouTubeUrl(inspireUrl.trim())) {
          assetsPayload.inspire = inspireUrl.trim();
        }
      }

      await onCreate(prompt, style, projectId, {
        layered,
        variants,
        tier,
        ...(layered && headline.trim() ? { headline: headline.trim() } : {}),
        ...(Object.keys(assetsPayload).length > 0 ? { assets: assetsPayload } : {}),
      });
    } catch (error) {
      console.error('Error creating thumbnail:', error);
      setAssetError('Failed to create thumbnail. Please try again.');
    } finally {
      setIsGenerating(false);
    }
  };

  const chipClass =
    theme === 'dark'
      ? 'border-gray-600 bg-gray-700/80 text-gray-200 hover:bg-gray-600'
      : 'border-gray-300 bg-gray-100 text-gray-800 hover:bg-gray-200';

  const activePickerSelected: SavedAssetSelection[] =
    pickerRole === 'face'
      ? savedFaces
      : pickerRole === 'logo'
        ? savedLogo
          ? [savedLogo]
          : []
        : savedScreenshot
          ? [savedScreenshot]
          : [];

  const handlePickerSelect = (next: SavedAssetSelection[]) => {
    if (pickerRole === 'face') {
      const allowed = Math.max(
        0,
        MAX_FACES - (hasAvatarRef.current ? 1 : 0) - facesCountRef.current
      );
      const clamped = next.slice(0, allowed);
      savedFacesCountRef.current = clamped.length;
      setSavedFaces(clamped);
      return;
    }
    if (pickerRole === 'logo') {
      logoSelectionSeqRef.current += 1;
      const picked = next[0] ?? null;
      setSavedLogo(picked);
      if (picked) setLogo(null);
      return;
    }
    if (pickerRole === 'screenshot') {
      screenshotSelectionSeqRef.current += 1;
      const picked = next[0] ?? null;
      setSavedScreenshot(picked);
      if (picked) setScreenshot(null);
    }
  };

  const handleSelectAvatar = (next: AvatarSelectionSummary | null) => {
    if (next !== null && facesCountRef.current + savedFacesCountRef.current >= MAX_FACES) {
      setAssetError('Remove a face to attach an avatar (maximum 3 faces total).');
      return;
    }
    setAssetError(null);
    hasAvatarRef.current = next !== null;
    setSelectedAvatar(next);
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
          prompt,
          slug,
          nextMods,
          availableAvatars
        );
        setPrompt(patched.prompt);
      }
    } else if (avatarChain.parsedChain) {
      setPrompt(removeAvatarTokenFromPrompt(prompt, availableAvatars));
    }
  };

  return (
    <>
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4"
      role="presentation"
      onPointerDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onMouseDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget && !isGenerating) {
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
        className={`${
          theme === 'dark' ? 'bg-gray-800 border border-gray-700' : 'bg-white'
        } rounded-xl shadow-xl w-full max-w-lg overflow-hidden`}
      >
        <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex justify-between items-center">
          <h3
            id={titleId}
            className={`text-lg font-semibold ${
              theme === 'dark' ? 'text-white' : 'text-gray-900'
            }`}
          >
            Create New Thumbnail
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className={`p-1.5 rounded-md ${
              theme === 'dark'
                ? 'text-gray-300 hover:bg-gray-700'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="p-4 space-y-3.5 max-h-[75vh] overflow-y-auto">
            {/* Prompt Input */}
            <div>
              <label
                htmlFor="prompt"
                className={`block text-sm font-medium ${
                  theme === 'dark' ? 'text-gray-300' : 'text-gray-700'
                } mb-1`}
              >
                Thumbnail Prompt
              </label>
              <textarea
                ref={promptRef}
                id="prompt"
                value={prompt}
                onChange={e => {
                  handlePromptChange(e.target.value);
                  avatarChain.syncCaretFromTarget(e.target);
                }}
                onKeyDown={avatarChain.handleKeyDown}
                onSelect={avatarChain.handleSelectOrClick}
                onClick={avatarChain.handleSelectOrClick}
                onCompositionStart={avatarChain.handleCompositionStart}
                onCompositionEnd={avatarChain.handleCompositionEnd}
                {...avatarChain.textareaAriaProps}
                placeholder="Describe your video or type @avatar(clean-shaven, glasses)..."
                maxLength={1000}
                className={`w-full px-3 py-2 border ${
                  theme === 'dark'
                    ? 'border-gray-600 bg-gray-700 text-white placeholder-gray-400'
                    : 'border-gray-300 bg-white text-gray-900 placeholder-gray-400'
                } rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500`}
                rows={3}
                required
              />
              <AvatarPromptHelperBar
                listboxId={avatarChain.listboxId}
                isOpen={avatarChain.isOpen}
                options={avatarChain.options}
                activeIndex={avatarChain.activeIndex}
                parsedChain={avatarChain.parsedChain}
                defaultAvatarSlug={avatarChain.defaultAvatarSlug}
                theme={theme}
                onApplyOption={avatarChain.applyOption}
                onRemoveModifier={mod => {
                  avatarChain.removeModifier(mod);
                  setSelectedAvatar(prev => {
                    if (!prev) return null;
                    const nextMods = prev.modifiers?.filter(m => m !== mod);
                    return {
                      ...prev,
                      ...(nextMods && nextMods.length > 0
                        ? { modifiers: nextMods }
                        : { modifiers: undefined }),
                      ...(prev.expression === mod
                        ? { expression: undefined }
                        : {}),
                    };
                  });
                }}
                onClearChain={() => {
                  avatarChain.clearChain();
                  handleSelectAvatar(null);
                }}
                onApplyTypoFix={avatarChain.applyTypoFix}
                onHoverIndex={avatarChain.setActiveIndex}
              />
              <div
                className={`mt-1 flex justify-between text-xs ${
                  theme === 'dark' ? 'text-gray-300' : 'text-gray-600'
                }`}
              >
                <span>Paste a YouTube URL to auto-attach as Inspire</span>
                <span>{prompt.length}/1000</span>
              </div>
            </div>

            {/* Active Attachment Chips */}
            {hasVisibleAssets && (
              <div className="flex flex-wrap gap-2" aria-label="Attached assets">
                {faces.map((f, idx) => (
                  <span
                    key={`${f.name}-${idx}`}
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    <img
                      src={f.dataUri}
                      alt={`Face ${idx + 1}`}
                      className="w-5 h-5 rounded-full object-cover"
                    />
                    <span>Face {idx + 1}</span>
                    <button
                      type="button"
                      aria-label={`Remove Face ${idx + 1}`}
                      onClick={() => {
                        const next = faces.filter((_, i) => i !== idx);
                        facesCountRef.current = next.length;
                        setFaces(next);
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
                {savedFaces.map(sf => (
                  <span
                    key={`${sf.source}:${sf.id}`}
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    <img
                      src={sf.url}
                      alt={sf.name}
                      className="w-5 h-5 rounded-full object-cover"
                    />
                    <span className="max-w-[110px] truncate">{sf.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove saved face ${sf.name}`}
                      onClick={() => {
                        const next = savedFaces.filter(
                          item => !(item.source === sf.source && item.id === sf.id)
                        );
                        savedFacesCountRef.current = next.length;
                        setSavedFaces(next);
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
                {selectedAvatar && (
                  <span
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    {selectedAvatar.previewUrl &&
                    isSafeAssetUrl(selectedAvatar.previewUrl) ? (
                      <img
                        src={selectedAvatar.previewUrl}
                        alt={selectedAvatar.name}
                        className="w-5 h-5 rounded-full object-cover"
                      />
                    ) : (
                      <UserCircle className="w-4 h-4 text-indigo-400" aria-hidden="true" />
                    )}
                    <span className="max-w-[110px] truncate font-medium">
                      {selectedAvatar.name}
                    </span>
                    <select
                      aria-label="Avatar expression"
                      value={selectedAvatar.expression ?? ''}
                      onChange={e => {
                        const val = e.target.value as ExpressionTag | '';
                        setSelectedAvatar(prev =>
                          prev
                            ? {
                                ...prev,
                                ...(val ? { expression: val } : { expression: undefined }),
                              }
                            : null
                        );
                      }}
                      className={`text-[11px] rounded px-1 py-0.5 border ${
                        theme === 'dark'
                          ? 'bg-gray-800 border-gray-600 text-gray-200'
                          : 'bg-white border-gray-300 text-gray-800'
                      }`}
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
                      aria-label={`Remove avatar ${selectedAvatar.name}`}
                      onClick={() => handleSelectAvatar(null)}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
                {layered && logo && (
                  <span
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    <img
                      src={logo.dataUri}
                      alt="Logo"
                      className="w-5 h-5 rounded object-contain bg-gray-900/20"
                    />
                    <span>Logo</span>
                    <button
                      type="button"
                      aria-label="Remove Logo"
                      onClick={() => {
                        logoSelectionSeqRef.current += 1;
                        setLogo(null);
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
                {layered && savedLogo && (
                  <span
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    <img
                      src={savedLogo.url}
                      alt={savedLogo.name}
                      className="w-5 h-5 rounded object-contain bg-gray-900/20"
                    />
                    <span className="max-w-[110px] truncate">{savedLogo.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove saved logo ${savedLogo.name}`}
                      onClick={() => {
                        logoSelectionSeqRef.current += 1;
                        setSavedLogo(null);
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
                {layered && screenshot && (
                  <span
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    <img
                      src={screenshot.dataUri}
                      alt="Screenshot"
                      className="w-5 h-5 rounded object-cover"
                    />
                    <span>Screenshot</span>
                    <button
                      type="button"
                      aria-label="Remove Screenshot"
                      onClick={() => {
                        screenshotSelectionSeqRef.current += 1;
                        setScreenshot(null);
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
                {layered && savedScreenshot && (
                  <span
                    className={`inline-flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    <img
                      src={savedScreenshot.url}
                      alt={savedScreenshot.name}
                      className="w-5 h-5 rounded object-cover"
                    />
                    <span className="max-w-[110px] truncate">{savedScreenshot.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove saved screenshot ${savedScreenshot.name}`}
                      onClick={() => {
                        screenshotSelectionSeqRef.current += 1;
                        setSavedScreenshot(null);
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
                {layered && hasInspire && (
                  <span
                    className={`inline-flex items-center gap-1.5 pl-2 pr-2 py-1 rounded-full text-xs border ${chipClass}`}
                  >
                    {inspireImage ? (
                      <img
                        src={inspireImage.dataUri}
                        alt="Inspire"
                        className="w-5 h-5 rounded object-cover"
                      />
                    ) : (
                      <Link2 className="w-3.5 h-3.5" />
                    )}
                    <span>{inspireImage ? 'Inspire img' : 'Inspire YT'}</span>
                    <button
                      type="button"
                      aria-label="Remove Inspire"
                      onClick={() => {
                        setInspireImage(null);
                        setInspireUrl('');
                        setDraftInspireUrl('');
                      }}
                      className="hover:text-red-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
              </div>
            )}

            {/* Progressive-Disclosure Typed Asset Pill Row */}
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Visually hidden accessible file inputs (never display:none per MDN) */}
              <input
                ref={faceInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                className="sr-only"
                aria-label="Upload face reference images"
                onChange={e => void handleFilePick(e, 'face')}
              />
              <input
                ref={logoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                className="sr-only"
                aria-label="Upload brand logo"
                onChange={e => void handleFilePick(e, 'logo')}
              />
              <input
                ref={screenshotInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-label="Upload UI screenshot"
                onChange={e => void handleFilePick(e, 'screenshot')}
              />
              <input
                ref={inspireInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-label="Upload inspiration image"
                onChange={e => void handleFilePick(e, 'inspire')}
              />

              <button
                type="button"
                disabled={totalFaceCount >= MAX_FACES}
                onClick={() => faceInputRef.current?.click()}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 ${chipClass}`}
              >
                <User className="w-3.5 h-3.5" />
                Face ({totalFaceCount}/{MAX_FACES})
              </button>

              <button
                type="button"
                disabled={faces.length + avatarSlots >= MAX_FACES && savedFaces.length === 0}
                onClick={() => setPickerRole('face')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 ${chipClass}`}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                Saved Faces
              </button>

              <button
                type="button"
                disabled={isAvatarSelectDisabled}
                title={
                  isAvatarSelectDisabled
                    ? 'Remove a face to attach an avatar (max 3 faces total)'
                    : undefined
                }
                onClick={() => setIsAvatarModalOpen(true)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                  selectedAvatar
                    ? theme === 'dark'
                      ? 'border-indigo-400 bg-indigo-500/20 text-indigo-100'
                      : 'border-indigo-500 bg-indigo-50 text-indigo-700'
                    : chipClass
                }`}
              >
                <UserCircle className="w-3.5 h-3.5" />
                My Avatar
              </button>

              <button
                type="button"
                disabled={!layered}
                title={
                  layered
                    ? undefined
                    : 'Switch to Editable Layers to attach a logo'
                }
                onClick={() => logoInputRef.current?.click()}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${chipClass}`}
              >
                <ImagePlus className="w-3.5 h-3.5" />
                Logo
              </button>

              <button
                type="button"
                disabled={!layered}
                title={
                  layered
                    ? undefined
                    : 'Switch to Editable Layers to attach a saved logo'
                }
                onClick={() => setPickerRole('logo')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${chipClass}`}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                Saved Logo
              </button>

              <button
                type="button"
                disabled={!layered}
                title={
                  layered
                    ? undefined
                    : 'Switch to Editable Layers to attach a screenshot'
                }
                onClick={() => screenshotInputRef.current?.click()}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${chipClass}`}
              >
                <Monitor className="w-3.5 h-3.5" />
                Screenshot
              </button>

              <button
                type="button"
                disabled={!layered}
                title={
                  layered
                    ? undefined
                    : 'Switch to Editable Layers to attach a saved screenshot'
                }
                onClick={() => setPickerRole('screenshot')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${chipClass}`}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                Saved Screenshot
              </button>

              <button
                ref={inspireBtnRef}
                type="button"
                disabled={!layered}
                title={
                  layered
                    ? undefined
                    : 'Switch to Editable Layers to attach an inspiration reference'
                }
                aria-expanded={layered && showInspirePopover}
                onClick={() =>
                  setShowInspirePopover(prev => {
                    const next = !prev;
                    if (next) {
                      setDraftInspireUrl(inspireUrl);
                    }
                    return next;
                  })
                }
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${chipClass}`}
              >
                <Link2 className="w-3.5 h-3.5" />
                Inspire
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={layered}
                onClick={() =>
                  setLayered(prev => {
                    const next = !prev;
                    if (!next) {
                      setShowInspirePopover(false);
                      setPickerRole(curr => (curr === 'face' ? curr : null));
                    }
                    return next;
                  })
                }
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  layered
                    ? theme === 'dark'
                      ? 'border-indigo-400 bg-indigo-500/20 text-indigo-100'
                      : 'border-indigo-500 bg-indigo-50 text-indigo-700'
                    : chipClass
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                {layered ? 'Editable Layers' : 'Baked Flat'}
              </button>
            </div>

            {!layered && (
              <p
                className={`text-xs ${
                  theme === 'dark' ? 'text-gray-300' : 'text-gray-600'
                }`}
              >
                Logo, Screenshot, and Inspire are available in Editable Layers mode.
              </p>
            )}

            {/* Inline Inspire Popover */}
            {layered && showInspirePopover && (
              <div
                className={`p-3 rounded-lg border space-y-2 ${
                  theme === 'dark'
                    ? 'bg-gray-900/70 border-gray-600'
                    : 'bg-gray-50 border-gray-200'
                }`}
              >
                <div className="flex gap-2">
                  <input
                    type="url"
                    value={draftInspireUrl}
                    onChange={e => setDraftInspireUrl(e.target.value)}
                    placeholder="https://youtu.be/... (layout DNA only)"
                    aria-label="YouTube inspiration URL"
                    className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border ${
                      theme === 'dark'
                        ? 'bg-gray-800 border-gray-600 text-white'
                        : 'bg-white border-gray-300 text-gray-900'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={handleApplyInspireUrl}
                    className="px-2.5 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium"
                  >
                    Attach
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => inspireInputRef.current?.click()}
                  className={`text-xs hover:underline ${
                    theme === 'dark' ? 'text-indigo-300' : 'text-indigo-700'
                  }`}
                >
                  Or upload a reference image instead
                </button>
              </div>
            )}

            {assetError && (
              <p role="alert" className="text-xs text-red-500 font-medium">
                {assetError}
              </p>
            )}

            {/* Optional Headline Override when Editable Layers is ON */}
            {layered && (
              <div>
                <label
                  htmlFor="headline-override"
                  className={`block text-xs font-medium ${
                    theme === 'dark' ? 'text-gray-300' : 'text-gray-700'
                  } mb-1`}
                >
                  Headline text (optional — AI plans punchy 2–4 words if blank)
                </label>
                <input
                  id="headline-override"
                  type="text"
                  value={headline}
                  onChange={e => setHeadline(e.target.value)}
                  maxLength={80}
                  placeholder="e.g. STOP DOING THIS"
                  className={`w-full px-3 py-1.5 text-sm border rounded-md ${
                    theme === 'dark'
                      ? 'border-gray-600 bg-gray-700 text-white placeholder-gray-400'
                      : 'border-gray-300 bg-white text-gray-900 placeholder-gray-400'
                  }`}
                />
              </div>
            )}

            {/* Compact Style / Bets / Tier Row */}
            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label
                  htmlFor="style"
                  className={`block text-xs font-medium ${
                    theme === 'dark' ? 'text-gray-300' : 'text-gray-700'
                  } mb-1`}
                >
                  Style
                </label>
                <select
                  id="style"
                  value={style}
                  onChange={e => setStyle(e.target.value)}
                  className={`w-full px-2 py-1.5 text-xs border ${
                    theme === 'dark'
                      ? 'border-gray-600 bg-gray-700 text-white'
                      : 'border-gray-300 bg-white text-gray-900'
                  } rounded-md`}
                >
                  <option value="bold">Bold</option>
                  <option value="cinematic">Cinematic</option>
                  <option value="dramatic">Dramatic</option>
                  <option value="minimalist">Minimalist</option>
                  <option value="gaming">Gaming</option>
                  <option value="creative">Creative</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="variants-count"
                  className={`block text-xs font-medium ${
                    theme === 'dark' ? 'text-gray-300' : 'text-gray-700'
                  } mb-1`}
                >
                  Click Bets
                </label>
                <select
                  id="variants-count"
                  value={variants}
                  onChange={e => setVariants(Number(e.target.value) === 1 ? 1 : 3)}
                  className={`w-full px-2 py-1.5 text-xs border ${
                    theme === 'dark'
                      ? 'border-gray-600 bg-gray-700 text-white'
                      : 'border-gray-300 bg-white text-gray-900'
                  } rounded-md`}
                >
                  <option value={3}>3 distinct bets</option>
                  <option value={1}>1 single draft</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="tier"
                  className={`block text-xs font-medium ${
                    theme === 'dark' ? 'text-gray-300' : 'text-gray-700'
                  } mb-1`}
                >
                  Quality
                </label>
                <select
                  id="tier"
                  value={tier}
                  onChange={e =>
                    setTier(e.target.value as GenerationTierChoice)
                  }
                  className={`w-full px-2 py-1.5 text-xs border ${
                    theme === 'dark'
                      ? 'border-gray-600 bg-gray-700 text-white'
                      : 'border-gray-300 bg-white text-gray-900'
                  } rounded-md`}
                >
                  <option value="flash">Flash</option>
                  <option value="standard">Standard</option>
                  <option value="pro">Pro</option>
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor="project"
                className={`block text-xs font-medium ${
                  theme === 'dark' ? 'text-gray-300' : 'text-gray-700'
                } mb-1`}
              >
                Project
              </label>
              <select
                id="project"
                value={projectId}
                onChange={e => setProjectId(e.target.value)}
                className={`w-full px-2.5 py-1.5 text-xs border ${
                  theme === 'dark'
                    ? 'border-gray-600 bg-gray-700 text-white'
                    : 'border-gray-300 bg-white text-gray-900'
                } rounded-md`}
                required
              >
                {projects.map(project => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center gap-3">
            <span
              className={`text-xs ${
                theme === 'dark' ? 'text-gray-300' : 'text-gray-600'
              }`}
            >
              {layered ? 'Planner included (0 extra credits)' : 'Direct raw render'}
            </span>
            <div className="flex space-x-2">
              <button
                type="button"
                onClick={onClose}
                className={`px-3.5 py-2 border border-gray-300 dark:border-gray-600 text-sm font-medium rounded-md ${
                  theme === 'dark'
                    ? 'text-gray-300 bg-gray-700 hover:bg-gray-600'
                    : 'text-gray-700 bg-white hover:bg-gray-50'
                }`}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isGenerating || !prompt.trim() || !projectId}
                className={`inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-md text-white ${
                  isGenerating || !prompt.trim() || !projectId
                    ? 'bg-indigo-400 cursor-not-allowed'
                    : 'bg-indigo-600 hover:bg-indigo-700'
                }`}
              >
                <Sparkles className="w-4 h-4" />
                {isGenerating
                  ? 'Generating...'
                  : variants === 3
                    ? 'Generate 3 Bets'
                    : 'Generate'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
    <SavedAssetPickerDrawer
      isOpen={pickerRole !== null}
      role={pickerRole ?? 'face'}
      maxSelect={pickerRole === 'face' ? maxSavedFaces : 1}
      selected={activePickerSelected}
      onSelect={handlePickerSelect}
      onClose={() => setPickerRole(null)}
    />
    <AvatarSelectorModal
      isOpen={isAvatarModalOpen}
      selectedAvatar={selectedAvatar}
      onSelect={handleSelectAvatar}
      onClose={() => setIsAvatarModalOpen(false)}
    />
    </>
  );
};

export default CreateThumbnail;
