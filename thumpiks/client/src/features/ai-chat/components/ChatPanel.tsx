import React, { useRef, useEffect, useMemo, useState } from 'react';
import { ChatMessage } from './ChatMessage';
import { ChatInput } from './ChatInput';
import Tooltip from '../../../components/ui/Tooltip';
import type {
  ChatMessage as ChatMessageType,
  PlatformPresetContext,
  SuggestedPrompt,
} from '../types';
import type { Layer } from '../../../components/editor/types/editor.types';
import './ChatPanel.css';

// ============================================================================
// Chat Panel Component
// Main container: header, scrollable message list, input bar
// Lives inside the ThumbnailStudio side panel as a bottom split section
// ============================================================================

interface ChatPanelProps {
  messages: ChatMessageType[];
  isStreaming: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  onClear: () => void;
  /** Currently selected layers (for context-aware suggestions) */
  selectedLayers?: Layer[];
  platformPreset?: PlatformPresetContext;
  /** Whether the chat section is collapsed */
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  /** Handler for uploading an image from the chat input */
  onUpload?: (file: File) => void;
  /** Called when user confirms pending actions (preview mode) */
  onConfirmActions?: (messageId: string) => void;
  /** Called when user dismisses pending actions (preview mode) */
  onDismissActions?: (messageId: string) => void;
  /** Whether chat is rendered floating over the canvas or docked in sidebar */
  dockMode?: 'floating' | 'docked';
  /** Toggle between floating overlay pill and docked sidebar section */
  onToggleDockMode?: () => void;
  /** Optional drag handle props attached to the header when floating */
  dragHandleProps?: React.HTMLAttributes<HTMLElement>;
}

/** Generate context-aware suggestion chips based on selected layer type */
function getSuggestions(selectedLayers?: Layer[]): SuggestedPrompt[] {
  if (!selectedLayers || selectedLayers.length === 0) {
    return [
      { label: 'Add text', prompt: 'Add bold white text that says "EPIC"' },
      { label: 'Generate bg', prompt: 'Generate a vibrant gradient background' },
      { label: 'Analyze', prompt: 'Analyze this thumbnail and suggest improvements' },
    ];
  }

  const layer = selectedLayers[0];
  if (layer.type === 'image') {
    return [
      { label: 'Remove bg', prompt: 'Remove the background from this image' },
      { label: 'Enhance', prompt: 'Enhance this image quality' },
      { label: 'Upscale', prompt: 'Upscale this image 2x' },
    ];
  }

  if (layer.type === 'text') {
    return [
      { label: 'Bigger', prompt: 'Make this text bigger and bolder' },
      { label: 'Recolor', prompt: 'Change this text to a bright red color' },
      { label: 'Rewrite', prompt: 'Rewrite this text in a clickbait style' },
    ];
  }

  return [
    { label: 'Duplicate', prompt: 'Duplicate this layer' },
    { label: 'Move center', prompt: 'Move this to the center of the canvas' },
    { label: 'Delete', prompt: 'Delete this layer' },
  ];
}

export const ChatPanel: React.FC<ChatPanelProps> = ({
  messages,
  isStreaming,
  onSend,
  onStop,
  onClear,
  selectedLayers,
  isCollapsed,
  onToggleCollapse,
  onUpload,
  onConfirmActions,
  onDismissActions,
  dockMode = 'docked',
  onToggleDockMode,
  dragHandleProps,
}) => {
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const prevStreamingRef = useRef(isStreaming);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Announce streaming transitions once instead of per-token screen-reader spam
  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    if (!wasStreaming && isStreaming) {
      setLiveAnnouncement('Assistant is responding');
    } else if (wasStreaming && !isStreaming) {
      const latestAssistant = [...messages]
        .reverse()
        .find((m) => m.role === 'assistant' && !m.isStreaming);
      const text = latestAssistant?.content.trim() ?? '';
      setLiveAnnouncement(
        text ? `Assistant replied: ${text.slice(0, 300)}` : 'Response complete'
      );
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, messages]);

  const suggestions = useMemo(
    () => getSuggestions(selectedLayers),
    [selectedLayers],
  );

  const unreadCount = useMemo(() => {
    if (!isCollapsed) return 0;
    // Count messages since we don't have a "last read" marker, just show total assistant messages
    return messages.filter((m) => m.role === 'assistant').length;
  }, [messages, isCollapsed]);

  const pointerDragProps = useMemo(() => {
    if (!dragHandleProps) return undefined;
    const { onKeyDown: _ignored, ...rest } = dragHandleProps;
    return rest;
  }, [dragHandleProps]);

  const liveRegion = (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
    >
      {liveAnnouncement}
    </div>
  );

  if (isCollapsed) {
    return (
      <>
        {liveRegion}
        <div className="chat-section chat-section--collapsed">
          <Tooltip
            content="Multi-turn AI conversation — chat back and forth, ask follow-ups, and refine results with full context."
            side="top"
            sideOffset={8}
          >
            <button
              className="chat-section__toggle"
              onClick={onToggleCollapse}
              type="button"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
              </svg>
              <span>AI Chat</span>
              {unreadCount > 0 && (
                <span className="chat-section__badge">{unreadCount}</span>
              )}
            </button>
          </Tooltip>
        </div>
      </>
    );
  }

  return (
    <>
      {liveRegion}
      <div className={`chat-section${dockMode === 'floating' ? ' chat-section--floating' : ''}`}>
      <div className="chat-section__header">
        {dragHandleProps ? (
          <>
            <button
              type="button"
              className="chat-section__drag-handle"
              aria-label="Move AI Chat window (double-click or press Home to reset position)"
              title="Drag to move • Double-click or press Home to reset"
              {...dragHandleProps}
            >
              <svg
                viewBox="0 0 16 16"
                fill="currentColor"
                width="11"
                height="13"
                aria-hidden="true"
                className="chat-section__grip"
              >
                <circle cx="5" cy="3.5" r="1.25" />
                <circle cx="11" cy="3.5" r="1.25" />
                <circle cx="5" cy="8" r="1.25" />
                <circle cx="11" cy="8" r="1.25" />
                <circle cx="5" cy="12.5" r="1.25" />
                <circle cx="11" cy="12.5" r="1.25" />
              </svg>
            </button>
            <div className="chat-section__drag-zone" {...pointerDragProps}>
              <Tooltip
                content="Multi-turn AI conversation — chat back and forth, ask follow-ups, and refine results with full context."
                side="bottom"
                sideOffset={8}
              >
                <div className="chat-section__title">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14" aria-hidden="true">
                    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
                  </svg>
                  AI Chat
                  <span className="chat-section__subtitle">Multi-turn conversation</span>
                </div>
              </Tooltip>
            </div>
          </>
        ) : (
          <Tooltip
            content="Multi-turn AI conversation — chat back and forth, ask follow-ups, and refine results with full context."
            side="bottom"
            sideOffset={8}
          >
            <div className="chat-section__title">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14" aria-hidden="true">
                <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
              </svg>
              AI Chat
              <span className="chat-section__subtitle">Multi-turn conversation</span>
            </div>
          </Tooltip>
        )}
        <div
          className="chat-section__actions"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {onToggleDockMode && (
            <button
              className="chat-section__btn"
              onClick={onToggleDockMode}
              type="button"
              title={dockMode === 'floating' ? 'Dock AI Chat to sidebar' : 'Float AI Chat over canvas'}
              aria-label={dockMode === 'floating' ? 'Dock AI Chat to sidebar' : 'Float AI Chat over canvas'}
            >
              {dockMode === 'floating' ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <line x1="15" y1="3" x2="15" y2="21" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                  <polyline points="15 3 21 3 21 9" />
                  <line x1="10" y1="14" x2="21" y2="3" />
                  <rect x="3" y="9" width="12" height="12" rx="2" />
                </svg>
              )}
            </button>
          )}
          {messages.length > 0 && (
            <button
              className="chat-section__btn"
              onClick={onClear}
              type="button"
              title="Clear conversation"
              aria-label="Clear conversation"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
                <path d="M3 6h18" />
                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
              </svg>
            </button>
          )}
          <button
            className="chat-section__btn"
            onClick={onToggleCollapse}
            type="button"
            title="Collapse chat"
            aria-label="Collapse chat"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        </div>
      </div>

      <div
        className="chat-section__messages"
        role="log"
        aria-live="off"
        aria-busy={isStreaming}
        aria-label="AI Chat messages"
      >
        {messages.length === 0 && (
          <div className="chat-section__empty">
            <p>Ask the AI to help create your thumbnail.</p>
            <p className="chat-section__empty-hint">
              Try: &quot;Add bold text saying EPIC&quot;
            </p>
          </div>
        )}
        {messages.map((msg) => (
          <ChatMessage
            key={msg.id}
            message={msg}
            onConfirmActions={onConfirmActions}
            onDismissActions={onDismissActions}
          />
        ))}
        <div ref={messagesEndRef} />
      </div>

      <ChatInput
        onSend={onSend}
        onStop={onStop}
        isStreaming={isStreaming}
        suggestions={suggestions}
        onUpload={onUpload}
      />
      </div>
    </>
  );
};
