import { useState, useCallback, useRef } from 'react';
import { reportLayoutSwitched } from '../../../utils/editorTelemetry';

export type RailMode = 'adaptive' | 'classic';
export type ChatDockMode = 'floating' | 'docked';

export const RAIL_MODE_STORAGE_KEY = 'thumpiks_editor_rail_mode';
export const CHAT_MODE_STORAGE_KEY = 'thumpiks_editor_chat_mode';
export const LAYERS_STRIP_STORAGE_KEY = 'thumpiks_editor_layers_strip_open';

function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage errors (private mode / quota exceeded)
  }
}

function readRailMode(): RailMode {
  return readStorage(RAIL_MODE_STORAGE_KEY) === 'classic' ? 'classic' : 'adaptive';
}

function readChatMode(): ChatDockMode {
  return readStorage(CHAT_MODE_STORAGE_KEY) === 'docked' ? 'docked' : 'floating';
}

function readLayersStripOpen(): boolean {
  return readStorage(LAYERS_STRIP_STORAGE_KEY) !== 'false';
}

export function useRailLayout() {
  const [railMode, setRailModeState] = useState<RailMode>(readRailMode);
  const [chatMode, setChatModeState] = useState<ChatDockMode>(readChatMode);
  const [isLayersStripOpen, setIsLayersStripOpenState] = useState<boolean>(readLayersStripOpen);

  const railModeRef = useRef<RailMode>(railMode);
  railModeRef.current = railMode;
  const chatModeRef = useRef<ChatDockMode>(chatMode);
  chatModeRef.current = chatMode;

  const setRailMode = useCallback((next: RailMode) => {
    const prev = railModeRef.current;
    if (prev === next) return;
    railModeRef.current = next;
    setRailModeState(next);
    writeStorage(RAIL_MODE_STORAGE_KEY, next);
    reportLayoutSwitched('rail', prev, next, { railMode: next });
  }, []);

  const setChatMode = useCallback((next: ChatDockMode) => {
    const prev = chatModeRef.current;
    if (prev === next) return;
    chatModeRef.current = next;
    setChatModeState(next);
    writeStorage(CHAT_MODE_STORAGE_KEY, next);
    reportLayoutSwitched('chat', prev, next, { chatMode: next });
  }, []);

  const setIsLayersStripOpen = useCallback((next: boolean) => {
    setIsLayersStripOpenState(next);
    writeStorage(LAYERS_STRIP_STORAGE_KEY, String(next));
  }, []);

  const toggleLayersStrip = useCallback(() => {
    setIsLayersStripOpenState(prev => {
      const next = !prev;
      writeStorage(LAYERS_STRIP_STORAGE_KEY, String(next));
      return next;
    });
  }, []);

  return {
    railMode,
    setRailMode,
    chatMode,
    setChatMode,
    isLayersStripOpen,
    setIsLayersStripOpen,
    toggleLayersStrip,
  };
}
