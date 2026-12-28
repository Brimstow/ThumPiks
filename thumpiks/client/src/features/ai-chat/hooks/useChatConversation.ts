import { useState, useCallback, useRef } from 'react';
import { useChatStreaming } from './useChatStreaming';
import type {
  ActionsEventData,
  ChatMessage,
  ActionResult,
  PlatformPresetContext,
} from '../types';
import type { EditorAction } from '../../../components/editor/hooks/useCommandExecutor';

// ============================================================================
// Chat Conversation Hook
// Manages message history, triggers streaming, and integrates action results
// ============================================================================

let messageIdCounter = 0;
function nextMessageId(): string {
  return `chat-${Date.now()}-${++messageIdCounter}`;
}

interface CanvasContextGetter {
  (): {
    width: number;
    height: number;
    layers: Array<{
      id: string;
      type: string;
      name: string;
      visible: boolean;
      locked: boolean;
      selected: boolean;
      text?: string;
      font?: string;
      fontSize?: number;
      color?: string;
    }>;
  };
}

interface UseChatConversationOptions {
  getCanvasContext: CanvasContextGetter;
  getCanvasScreenshot?: () => string | null;
  platformPreset?: PlatformPresetContext;
  onActions?: (actions: EditorAction[], messageId: string) => void;
  onSuggestedPanels?: (
    panels: NonNullable<ActionsEventData['suggestedPanels']>,
    capturedSelectionKey?: string,
  ) => void;
}

export function useChatConversation({
  getCanvasContext,
  getCanvasScreenshot,
  platformPreset,
  onActions,
  onSuggestedPanels,
}: UseChatConversationOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    // Show initial system message if we have a platform preset
    if (platformPreset) {
      return [
        {
          id: nextMessageId(),
          role: 'system' as const,
          content: `Creating for ${platformPreset.name} (${platformPreset.width}x${platformPreset.height})`,
          timestamp: Date.now(),
        },
      ];
    }
    return [];
  });

  const [isStreaming, setIsStreaming] = useState(false);
  const streamingContentRef = useRef('');
  const streamingMessageIdRef = useRef<string | null>(null);

  const { streamChat, abortStream } = useChatStreaming();

  /** Send a user message and stream the AI response */
  const sendMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || isStreaming) return;

      const userMessage: ChatMessage = {
        id: nextMessageId(),
        role: 'user',
        content: text.trim(),
        timestamp: Date.now(),
      };

      // Create a placeholder for the assistant's streaming response
      const assistantId = nextMessageId();
      const assistantMessage: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        isStreaming: true,
      };

      setMessages((prev) => [...prev, userMessage, assistantMessage]);
      setIsStreaming(true);
      streamingContentRef.current = '';
      streamingMessageIdRef.current = assistantId;

      // Build conversation payload (only user/assistant messages, no system)
      const conversationPayload = [...messages, userMessage]
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

      const canvasContext = getCanvasContext();
      const capturedSelectionKey = canvasContext.layers
        .filter((l) => l.selected)
        .map((l) => l.id)
        .join(',');
      let sawActions = false;
      const canvasScreenshot = getCanvasScreenshot?.() ?? undefined;

      await streamChat(
        conversationPayload,
        canvasContext,
        canvasScreenshot,
        platformPreset,
        {
          onToken: (content) => {
            streamingContentRef.current += content;
            const currentContent = streamingContentRef.current;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, content: currentContent }
                  : m,
              ),
            );
          },

          onActions: (actions, summary, needsAutoTarget, autoTargetQuery, suggestedPanels) => {
            sawActions = true;
            onSuggestedPanels?.(suggestedPanels ?? [], capturedSelectionKey);
            const previewEnabled = localStorage.getItem('ai-chat-preview-actions') === 'true';
            const actionResults: ActionResult[] = actions.map((a) => ({
              action: a.action,
              description: a.description,
              status: 'pending' as const,
            }));

            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, actions, actionResults, awaitingConfirmation: previewEnabled }
                  : m,
              ),
            );

            // If preview mode is off, execute immediately
            if (!previewEnabled) {
              onActions?.(actions, assistantId);
            }
          },

          onDone: () => {
            if (!sawActions) {
              onSuggestedPanels?.([], capturedSelectionKey);
            }
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, isStreaming: false }
                  : m,
              ),
            );
            setIsStreaming(false);
            streamingMessageIdRef.current = null;
          },

          onError: (message) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      content: m.content || `Error: ${message}`,
                      isStreaming: false,
                    }
                  : m,
              ),
            );
            setIsStreaming(false);
            streamingMessageIdRef.current = null;
          },
        },
      );
    },
    [messages, isStreaming, getCanvasContext, getCanvasScreenshot, platformPreset, streamChat, onActions, onSuggestedPanels],
  );

  /** Update the status of an action result within a message */
  const updateActionResult = useCallback(
    (messageId: string, actionIndex: number, status: ActionResult['status'], error?: string, resultText?: string) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId || !m.actionResults) return m;
          const updated = [...m.actionResults];
          updated[actionIndex] = { ...updated[actionIndex], status, error, resultText };
          return { ...m, actionResults: updated };
        }),
      );
    },
    [],
  );

  /** Confirm and execute actions that were awaiting user approval */
  const confirmActions = useCallback(
    (messageId: string) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId ? { ...m, awaitingConfirmation: false } : m,
        ),
      );
      // Find the message to get its actions
      const msg = messages.find((m) => m.id === messageId);
      if (msg?.actions) {
        onActions?.(msg.actions, messageId);
      }
    },
    [messages, onActions],
  );

  /** Dismiss pending actions without executing */
  const dismissActions = useCallback(
    (messageId: string) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId) return m;
          // Mark all pending actions as dismissed (error state)
          const updatedResults = m.actionResults?.map((r) =>
            r.status === 'pending' ? { ...r, status: 'error' as const, error: 'Dismissed by user' } : r,
          );
          return { ...m, awaitingConfirmation: false, actionResults: updatedResults };
        }),
      );
    },
    [],
  );

  /** Stop the current streaming response */
  const stopStreaming = useCallback(() => {
    abortStream();
    if (streamingMessageIdRef.current) {
      const id = streamingMessageIdRef.current;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === id ? { ...m, isStreaming: false } : m,
        ),
      );
    }
    setIsStreaming(false);
    streamingMessageIdRef.current = null;
  }, [abortStream]);

  /** Clear all messages */
  const clearMessages = useCallback(() => {
    stopStreaming();
    setMessages(
      platformPreset
        ? [
            {
              id: nextMessageId(),
              role: 'system' as const,
              content: `Creating for ${platformPreset.name} (${platformPreset.width}x${platformPreset.height})`,
              timestamp: Date.now(),
            },
          ]
        : [],
    );
  }, [platformPreset, stopStreaming]);

  return {
    messages,
    isStreaming,
    sendMessage,
    stopStreaming,
    clearMessages,
    updateActionResult,
    confirmActions,
    dismissActions,
  };
}
