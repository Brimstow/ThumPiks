import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { isImeComposing } from '../../../utils/keyboardGuards';
import {
  applyModifierSuggestionFix,
  AVATAR_MODIFIER_CATALOG,
  buildAvatarSlugMap,
  detectActivePromptTrigger,
  parseAvatarChainInPrompt,
  patchPromptAvatarToken,
  removeAvatarTokenFromPrompt,
  type ParsedAvatarChain,
} from '../pure/avatarChain';
import type { AvatarModifierToken, FaceAvatarRecord } from '../types';

export interface SuggestionOption {
  id: string;
  label: string;
  subtitle?: string;
  insertText: string;
  replaceStart: number;
  replaceEnd: number;
  keepOpen?: boolean;
}

export interface UseAvatarPromptChainOptions {
  prompt: string;
  setPrompt: (next: string) => void;
  avatars: ReadonlyArray<FaceAvatarRecord>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}

/**
 * Connects a plain `<textarea>` to inline `@avatar(param1, param2)` autocomplete,
 * Safari IME-safe keyboard navigation, synchronous React 19 caret preservation,
 * and zero-loop bi-directional chip sync.
 *
 * WAI-ARIA note: intentionally omits `role="combobox"` and `aria-expanded` on
 * `<textarea>` to stay compliant with HTML-AAM and `@axe-core/playwright`.
 */
export function useAvatarPromptChain({
  prompt,
  setPrompt,
  avatars,
  textareaRef,
}: UseAvatarPromptChainOptions) {
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);

  const pendingCaretRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const lastCompEndRef = useRef(0);
  const listboxId = useId();

  useLayoutEffect(() => {
    const el = textareaRef.current;
    const pos = pendingCaretRef.current;
    if (!el || pos === null) return;
    pendingCaretRef.current = null;
    if (document.activeElement === el) {
      el.setSelectionRange(pos, pos);
    }
  }, [prompt, textareaRef]);

  const sluggedAvatars = useMemo(() => buildAvatarSlugMap(avatars), [avatars]);

  const parsedChain: ParsedAvatarChain | null = useMemo(
    () => parseAvatarChainInPrompt(prompt, avatars),
    [prompt, avatars]
  );

  const trigger = useMemo(() => {
    if (composingRef.current) return { kind: 'idle' as const };
    return detectActivePromptTrigger(prompt, caret);
  }, [prompt, caret]);

  const triggerKey =
    trigger.kind === 'idle'
      ? null
      : `${trigger.kind}:${trigger.replaceStart}:${trigger.kind === 'param' ? trigger.avatarSlug : ''}`;

  const options: SuggestionOption[] = useMemo(() => {
    if (trigger.kind === 'idle' || dismissedAt === triggerKey) return [];

    if (trigger.kind === 'avatar') {
      return sluggedAvatars
        .filter(
          a =>
            a.slug.includes(trigger.query) ||
            a.name.toLowerCase().includes(trigger.query)
        )
        .slice(0, 6)
        .map(a => ({
          id: `${listboxId}-av-${a.id}`,
          label: `@${a.slug}`,
          subtitle: a.name,
          insertText: `@${a.slug}(`,
          replaceStart: trigger.replaceStart,
          replaceEnd: trigger.replaceEnd,
          keepOpen: true,
        }));
    }

    const usedSet = new Set(trigger.usedModifiers);
    return AVATAR_MODIFIER_CATALOG.filter(
      entry =>
        !usedSet.has(entry.token) &&
        (entry.token.includes(trigger.query) ||
          entry.label.toLowerCase().includes(trigger.query))
    )
      .slice(0, 8)
      .map(entry => ({
        id: `${listboxId}-mod-${entry.token}`,
        label: entry.token,
        subtitle: entry.axisLabel,
        insertText: `${entry.token}, `,
        replaceStart: trigger.replaceStart,
        replaceEnd: trigger.replaceEnd,
        keepOpen: true,
      }));
  }, [trigger, dismissedAt, triggerKey, sluggedAvatars, listboxId]);

  const isOpen = options.length > 0;
  const clampedActiveIndex =
    options.length > 0 ? Math.min(activeIndex, options.length - 1) : 0;
  const activeOptionId = isOpen ? options[clampedActiveIndex]?.id : undefined;

  const syncCaretFromTarget = (el: HTMLTextAreaElement) => {
    setCaret(el.selectionStart ?? el.value.length);
  };

  const applyOption = (option: SuggestionOption) => {
    const before = prompt.slice(0, option.replaceStart);
    const after = prompt.slice(option.replaceEnd);
    const needsCloseParen =
      option.label !== option.insertText &&
      option.insertText.endsWith('(') &&
      !after.startsWith(')');
    const inserted = needsCloseParen
      ? `${option.insertText})`
      : option.insertText;
    const nextPrompt = `${before}${inserted}${after}`;
    const nextPos = option.replaceStart + option.insertText.length;
    pendingCaretRef.current = nextPos;
    setPrompt(nextPrompt);
    setCaret(nextPos);
    setActiveIndex(0);
    setDismissedAt(null);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      !isOpen ||
      isImeComposing(event) ||
      composingRef.current ||
      event.keyCode === 229 ||
      (event.key === 'Enter' &&
        typeof performance !== 'undefined' &&
        performance.now() - lastCompEndRef.current < 50)
    ) {
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(prev => (prev + 1) % options.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(prev => (prev - 1 + options.length) % options.length);
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      const picked = options[clampedActiveIndex];
      if (picked) {
        event.preventDefault();
        applyOption(picked);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setDismissedAt(triggerKey);
    }
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
  };

  const handleCompositionEnd = (
    event: React.CompositionEvent<HTMLTextAreaElement>
  ) => {
    composingRef.current = false;
    lastCompEndRef.current =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    syncCaretFromTarget(event.currentTarget);
  };

  const handleSelectOrClick = (
    event:
      | React.SyntheticEvent<HTMLTextAreaElement>
      | React.MouseEvent<HTMLTextAreaElement>
      | React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    const el = event.currentTarget;
    if (el && typeof el.selectionStart === 'number') {
      setCaret(el.selectionStart);
    }
  };

  const removeModifier = (token: AvatarModifierToken) => {
    if (!parsedChain) return;
    const nextMods = parsedChain.modifiers.filter(m => m !== token);
    const patched = patchPromptAvatarToken(
      prompt,
      parsedChain.avatarSlug,
      nextMods,
      avatars
    );
    setPrompt(patched.prompt);
  };

  const clearChain = () => {
    setPrompt(removeAvatarTokenFromPrompt(prompt, avatars));
  };

  const applyTypoFix = (idx: number) => {
    const unknown = parsedChain?.unknownTokens[idx];
    if (!unknown) return;
    const fixed = applyModifierSuggestionFix(prompt, unknown);
    if (!fixed) return;
    pendingCaretRef.current = fixed.nextCaret;
    setPrompt(fixed.prompt);
    setCaret(fixed.nextCaret);
  };

  const textareaAriaProps = {
    'aria-haspopup': 'listbox' as const,
    'aria-autocomplete': 'list' as const,
    'aria-controls': isOpen ? listboxId : undefined,
    'aria-activedescendant': activeOptionId,
  };

  return {
    listboxId,
    isOpen,
    options,
    activeIndex: clampedActiveIndex,
    parsedChain,
    defaultAvatarSlug: sluggedAvatars[0]?.slug ?? 'kells',
    textareaAriaProps,
    syncCaretFromTarget,
    handleKeyDown,
    handleCompositionStart,
    handleCompositionEnd,
    handleSelectOrClick,
    applyOption,
    removeModifier,
    clearChain,
    applyTypoFix,
    setActiveIndex,
  };
}

export interface AvatarPromptHelperBarProps {
  listboxId: string;
  isOpen: boolean;
  options: ReadonlyArray<SuggestionOption>;
  activeIndex: number;
  parsedChain: ParsedAvatarChain | null;
  defaultAvatarSlug: string;
  theme?: 'light' | 'dark';
  onApplyOption: (option: SuggestionOption) => void;
  onRemoveModifier: (token: AvatarModifierToken) => void;
  onClearChain: () => void;
  onApplyTypoFix: (index: number) => void;
  onHoverIndex: (index: number) => void;
}

export const AvatarPromptHelperBar: React.FC<AvatarPromptHelperBarProps> = ({
  listboxId,
  isOpen,
  options,
  activeIndex,
  parsedChain,
  defaultAvatarSlug,
  theme = 'dark',
  onApplyOption,
  onRemoveModifier,
  onClearChain,
  onApplyTypoFix,
  onHoverIndex,
}) => {
  const isDark = theme === 'dark';

  const liveAnnouncement = isOpen
    ? `${options.length} suggestion${options.length === 1 ? '' : 's'}. ${options[activeIndex]?.label ?? ''}, ${activeIndex + 1} of ${options.length}`
    : '';

  return (
    <div className="mt-1.5 space-y-1.5">
      {/* Screen-reader live region for accessible autocomplete announcements */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {liveAnnouncement}
      </div>

      {/* Autocomplete suggestion tray (anchored below textarea — safe on mobile IME) */}
      {isOpen && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Avatar and modifier suggestions"
          className={`flex flex-wrap gap-1.5 p-2 rounded-xl border ${
            isDark
              ? 'bg-gray-900 border-indigo-500/40'
              : 'bg-indigo-50/70 border-indigo-300'
          }`}
        >
          {options.map((opt, idx) => {
            const isActive = idx === activeIndex;
            return (
              <li
                key={opt.id}
                id={opt.id}
                role="option"
                aria-selected={isActive}
                onMouseEnter={() => onHoverIndex(idx)}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => onApplyOption(opt)}
                  className={`cursor-pointer inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                    isActive
                      ? 'bg-indigo-600 text-white border-indigo-500'
                      : isDark
                        ? 'bg-gray-800 text-gray-200 border-gray-700 hover:border-indigo-400'
                        : 'bg-white text-gray-800 border-gray-300 hover:border-indigo-500'
                  }`}
                >
                  <span>{opt.label}</span>
                  {opt.subtitle && (
                    <span
                      className={`text-[10px] ${
                        isActive
                          ? 'text-indigo-100'
                          : isDark
                            ? 'text-gray-400'
                            : 'text-gray-500'
                      }`}
                    >
                      {opt.subtitle}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {/* Parsed chain pills + conflict / typo hints */}
      {parsedChain && parsedChain.avatarId && (
        <div
          className="flex flex-wrap items-center gap-1.5 text-[11px]"
          aria-label="Parsed avatar chain"
        >
          <span
            className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full border font-medium ${
              isDark
                ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-100'
                : 'bg-indigo-50 border-indigo-400 text-indigo-800'
            }`}
          >
            <Sparkles className="w-3 h-3 text-indigo-400" aria-hidden="true" />
            @{parsedChain.avatarSlug}
            <button
              type="button"
              aria-label={`Remove @${parsedChain.avatarSlug} from prompt`}
              onClick={onClearChain}
              className="p-0.5 rounded-full hover:bg-white/10"
            >
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          </span>

          {parsedChain.modifiers.map(mod => (
            <span
              key={mod}
              className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full border ${
                isDark
                  ? 'bg-gray-800 border-gray-600 text-gray-200'
                  : 'bg-gray-100 border-gray-300 text-gray-700'
              }`}
            >
              {mod}
              <button
                type="button"
                aria-label={`Remove modifier ${mod}`}
                onClick={() => onRemoveModifier(mod)}
                className="p-0.5 rounded-full hover:text-red-400"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            </span>
          ))}

          {parsedChain.conflicts.map(conflict => (
            <span
              key={`${conflict.axis}-${conflict.overridden}-${conflict.by}`}
              className={
                isDark ? 'text-amber-300/90' : 'text-amber-700'
              }
            >
              {conflict.by} overrides {conflict.overridden}
            </span>
          ))}

          {parsedChain.unknownTokens.map((unk, idx) =>
            unk.suggestion ? (
              <button
                key={`${unk.raw}-${unk.start}`}
                type="button"
                onClick={() => onApplyTypoFix(idx)}
                className={`px-2 py-0.5 rounded-full border font-medium transition-colors ${
                  isDark
                    ? 'bg-amber-500/15 border-amber-400/50 text-amber-200 hover:bg-amber-500/25'
                    : 'bg-amber-50 border-amber-400 text-amber-800 hover:bg-amber-100'
                }`}
              >
                Did you mean &quot;{unk.suggestion}&quot;?
              </button>
            ) : (
              <span
                key={`${unk.raw}-${unk.start}`}
                className={isDark ? 'text-gray-400' : 'text-gray-500'}
              >
                Ignoring &quot;{unk.raw}&quot;
              </span>
            )
          )}
        </div>
      )}

      {/* Quiet discoverability hint when idle */}
      {!isOpen && !parsedChain && (
        <p
          className={`text-[11px] ${isDark ? 'text-gray-400' : 'text-gray-500'}`}
        >
          Tip: Type{' '}
          <code
            className={`px-1 py-0.5 rounded font-mono text-[10px] ${
              isDark ? 'bg-gray-800 text-indigo-300' : 'bg-gray-100 text-indigo-700'
            }`}
          >
            @{defaultAvatarSlug}(clean-shaven, glasses)
          </code>{' '}
          to chain avatar traits, or click Avatar.
        </p>
      )}
    </div>
  );
};
