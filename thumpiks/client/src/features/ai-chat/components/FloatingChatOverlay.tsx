import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { ChatPanel } from './ChatPanel';
import { useDraggableFloatingBar } from '../../../components/editor/hooks/useDraggableFloatingBar';
import { STUDIO_Z_INDEX } from '../../../components/editor/constants/zIndex';
import {
  isAnyModalOpen,
  isEditableElement,
  isImeComposing,
} from '../../../utils/keyboardGuards';
import type { ChatMessage as ChatMessageType, PlatformPresetContext } from '../types';
import type { Layer } from '../../../components/editor/types/editor.types';
import './ChatPanel.css';

interface FloatingChatOverlayProps {
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  messages: ChatMessageType[];
  isStreaming: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  onClear: () => void;
  selectedLayers?: Layer[];
  platformPreset?: PlatformPresetContext;
  onUpload?: (file: File) => void;
  onConfirmActions?: (messageId: string) => void;
  onDismissActions?: (messageId: string) => void;
  onToggleDockMode: () => void;
  defaultOpen?: boolean;
}

/**
 * Frosted 88%-opaque draggable floating AI Chat pill & overlay card.
 * - Collapsed by default so canvas stays unobstructed.
 * - Scoped Escape handling: yields to IME composition, defaultPrevented
 *   handlers, open modals/command bar, and editable inputs outside chat.
 * - Tracks seen assistant messages so unread badge clears after reading.
 * - Solid opaque fallback under `prefers-reduced-transparency: reduce`.
 */
export const FloatingChatOverlay: React.FC<FloatingChatOverlayProps> = ({
  canvasContainerRef,
  messages,
  isStreaming,
  onSend,
  onStop,
  onClear,
  selectedLayers,
  platformPreset,
  onUpload,
  onConfirmActions,
  onDismissActions,
  onToggleDockMode,
  defaultOpen = false,
}) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const overlayRef = useRef<HTMLDivElement>(null);
  const pillBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(defaultOpen);
  const restoreFocusOnCloseRef = useRef(false);

  const assistantCount = useMemo(
    () => messages.filter(m => m.role === 'assistant' && !m.isStreaming).length,
    [messages]
  );
  const [seenAssistantCount, setSeenAssistantCount] = useState(() =>
    defaultOpen ? assistantCount : 0
  );

  useEffect(() => {
    if (isOpen) {
      setSeenAssistantCount(assistantCount);
    } else if (assistantCount < seenAssistantCount) {
      setSeenAssistantCount(assistantCount);
    }
  }, [isOpen, assistantCount, seenAssistantCount]);

  const unreadCount = isOpen ? 0 : Math.max(0, assistantCount - seenAssistantCount);

  const { pos, isDragging, handleProps } = useDraggableFloatingBar({
    storageKey: 'thumpiks_floating_ai_chat_pos',
    containerRef: canvasContainerRef,
    toolbarRef: overlayRef,
    defaultAnchor: 'bottom-right',
    recomputeDeps: [isOpen],
    enabled: true,
  });

  const closeOverlay = useCallback((restoreFocus = false) => {
    restoreFocusOnCloseRef.current = restoreFocus;
    setIsOpen(false);
  }, []);

  // Synchronously focus chat input when opened and restore focus to pill on Escape close
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const target =
        overlayRef.current?.querySelector<HTMLElement>('.floating-chat-card textarea') ??
        overlayRef.current?.querySelector<HTMLElement>('.floating-chat-card input') ??
        overlayRef.current?.querySelector<HTMLElement>('.floating-chat-card');
      target?.focus();
    } else if (!isOpen && wasOpenRef.current && restoreFocusOnCloseRef.current) {
      restoreFocusOnCloseRef.current = false;
      pillBtnRef.current?.focus();
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  // Bubble-phase fallback Escape handler: yields to IME, defaultPrevented,
  // active modals/command bars, and editable fields outside the chat overlay.
  useEffect(() => {
    if (!isOpen || isDragging) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || isImeComposing(e)) return;
      if (isAnyModalOpen()) return;
      const active = document.activeElement;
      if (!overlayRef.current?.contains(active) && isEditableElement(active)) return;
      e.preventDefault();
      closeOverlay(overlayRef.current?.contains(active) ?? false);
    };
    window.addEventListener('keydown', onKeyDown, false);
    return () => window.removeEventListener('keydown', onKeyDown, false);
  }, [isOpen, isDragging, closeOverlay]);

  const handleCardKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || isImeComposing(e)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      closeOverlay(true);
    },
    [closeOverlay]
  );

  const resolvedPos = pos ?? { x: 16, y: 16 };
  const pillAriaLabel =
    unreadCount > 0
      ? `Open AI Chat (${unreadCount} unread ${unreadCount === 1 ? 'message' : 'messages'})`
      : 'Open AI Chat';

  return (
    <div
      ref={overlayRef}
      data-testid="floating-chat-overlay"
      className={`floating-chat-overlay${isOpen ? ' floating-chat-overlay--open' : ''}${isDragging ? ' floating-chat-overlay--dragging' : ''}`}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        transform: `translate3d(${resolvedPos.x}px, ${resolvedPos.y}px, 0)`,
        zIndex: STUDIO_Z_INDEX.FLOATING_CHAT,
      }}
    >
      {!isOpen ? (
        <div className="floating-chat-pill">
          <div
            className="floating-chat-pill__drag"
            role="button"
            tabIndex={0}
            aria-label="Drag AI Chat pill (double-click or press Home to reset position)"
            title="Drag to move • Double-click to reset"
            {...handleProps}
          >
            <svg viewBox="0 0 16 16" fill="currentColor" width="11" height="13" aria-hidden="true">
              <circle cx="5" cy="3.5" r="1.25" />
              <circle cx="11" cy="3.5" r="1.25" />
              <circle cx="5" cy="8" r="1.25" />
              <circle cx="11" cy="8" r="1.25" />
              <circle cx="5" cy="12.5" r="1.25" />
              <circle cx="11" cy="12.5" r="1.25" />
            </svg>
          </div>
          <button
            ref={pillBtnRef}
            type="button"
            className="floating-chat-pill__btn"
            onClick={() => setIsOpen(true)}
            aria-expanded={false}
            aria-label={pillAriaLabel}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14" aria-hidden="true">
              <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
            </svg>
            <span>AI Chat</span>
            {unreadCount > 0 && (
              <span
                className="chat-section__badge"
                data-testid="floating-chat-unread"
                aria-hidden="true"
              >
                {unreadCount}
              </span>
            )}
          </button>
        </div>
      ) : (
        <div role="presentation" onKeyDown={handleCardKeyDown} style={{ width: '100%', height: '100%' }}>
        <div
          className="floating-chat-card"
          role="dialog"
          aria-label="AI Chat"
          tabIndex={-1}
        >
          <ChatPanel
            messages={messages}
            isStreaming={isStreaming}
            onSend={onSend}
            onStop={onStop}
            onClear={onClear}
            selectedLayers={selectedLayers}
            platformPreset={platformPreset}
            isCollapsed={false}
            onToggleCollapse={() => closeOverlay(true)}
            onUpload={onUpload}
            onConfirmActions={onConfirmActions}
            onDismissActions={onDismissActions}
            dockMode="floating"
            onToggleDockMode={onToggleDockMode}
            dragHandleProps={handleProps}
          />
        </div>
        </div>
      )}
    </div>
  );
};

export default FloatingChatOverlay;
