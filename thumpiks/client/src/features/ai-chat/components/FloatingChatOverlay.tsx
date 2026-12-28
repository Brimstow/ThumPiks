import React, { useState, useRef, useEffect, useMemo } from 'react';
import { ChatPanel } from './ChatPanel';
import { useDraggableFloatingBar } from '../../../components/editor/hooks/useDraggableFloatingBar';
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
 * - Escape collapses the expanded card without clearing canvas layer selection.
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

  const { pos, isDragging, handleProps } = useDraggableFloatingBar({
    storageKey: 'thumpiks_floating_ai_chat_pos',
    containerRef: canvasContainerRef,
    toolbarRef: overlayRef,
    defaultAnchor: 'bottom-right',
    recomputeDeps: [isOpen],
    enabled: true,
  });

  // Escape collapses the expanded chat overlay without clearing canvas layer selection
  useEffect(() => {
    if (!isOpen || isDragging) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [isOpen, isDragging]);

  const unreadCount = useMemo(() => {
    if (isOpen) return 0;
    return messages.filter(m => m.role === 'assistant').length;
  }, [messages, isOpen]);

  const resolvedPos = pos ?? { x: 16, y: 16 };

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
        zIndex: 210,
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
            type="button"
            className="floating-chat-pill__btn"
            onClick={() => setIsOpen(true)}
            aria-expanded={false}
            aria-label="Open AI Chat"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
              <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
            </svg>
            <span>AI Chat</span>
            {unreadCount > 0 && (
              <span className="chat-section__badge">{unreadCount}</span>
            )}
          </button>
        </div>
      ) : (
        <div className="floating-chat-card" role="dialog" aria-label="AI Chat">
          <ChatPanel
            messages={messages}
            isStreaming={isStreaming}
            onSend={onSend}
            onStop={onStop}
            onClear={onClear}
            selectedLayers={selectedLayers}
            platformPreset={platformPreset}
            isCollapsed={false}
            onToggleCollapse={() => setIsOpen(false)}
            onUpload={onUpload}
            onConfirmActions={onConfirmActions}
            onDismissActions={onDismissActions}
            dockMode="floating"
            onToggleDockMode={onToggleDockMode}
            dragHandleProps={handleProps}
          />
        </div>
      )}
    </div>
  );
};

export default FloatingChatOverlay;
