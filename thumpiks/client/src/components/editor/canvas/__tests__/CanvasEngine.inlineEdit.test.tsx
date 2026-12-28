import React from 'react';
import { render, fireEvent, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import CanvasEngine from '../CanvasEngine';
import type { EditorState, TextLayer } from '../../types/editor.types';

const makeTextLayer = (overrides: Partial<TextLayer> = {}): TextLayer => ({
  id: 'txt-1',
  name: 'Headline',
  type: 'text',
  visible: true,
  locked: false,
  opacity: 100,
  blendMode: 'normal',
  effects: [],
  transform: {
    x: 40,
    y: 40,
    width: 300,
    height: 100,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    skewX: 0,
    skewY: 0,
  },
  content: 'HELLO',
  fontFamily: 'Inter',
  fontSize: 48,
  fontWeight: 700,
  fontStyle: 'normal',
  textAlign: 'left',
  verticalAlign: 'middle',
  fill: '#ffffff',
  stroke: '#000000',
  strokeWidth: 0,
  letterSpacing: 0,
  lineHeight: 1.2,
  textDecoration: 'none',
  textTransform: 'none',
  ...overrides,
});

const makeState = (layer: TextLayer): EditorState => ({
  layers: [layer],
  layerOrder: [layer.id],
  selection: { layerIds: [layer.id] },
  activeTool: 'select',
  toolSettings: {
    brush: { size: 10, opacity: 100, hardness: 100, color: '#ffffff' },
    eraser: { size: 10, hardness: 100, opacity: 100 },
    clone: { size: 10, opacity: 100, hardness: 100, aligned: true },
    text: {
      fontFamily: 'Inter',
      fontSize: 48,
      fontWeight: 700,
      fontStyle: 'normal',
      color: '#ffffff',
      align: 'center',
    },
    shape: { fill: '#3b82f6', stroke: '#ffffff', strokeWidth: 2, cornerRadius: 0 },
    gradient: { type: 'linear', colorStart: '#000000', colorEnd: '#ffffff', opacity: 100 },
    eyedropper: { sampleSize: 1 },
    crop: { aspectRatio: null },
  },
  canvas: {
    width: 1280,
    height: 720,
    zoom: 0.5,
    panX: 0,
    panY: 0,
    backgroundColor: '#1a1a2e',
    showGrid: false,
    showGuides: true,
    snapToGrid: false,
    gridSize: 20,
  },
  history: [],
  historyIndex: 0,
  isModified: false,
  adjustments: {
    brightness: 100,
    contrast: 100,
    saturation: 100,
    hue: 0,
    blur: 0,
    vignette: 0,
    temperature: 0,
    exposure: 0,
    highlights: 0,
    shadows: 0,
    clarity: 0,
    sharpness: 0,
    noise: 0,
    filter: 'none',
    sharpenEnabled: false,
    sharpenStrength: 1,
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false,
  },
  smartSelection: {
    mode: 'auto',
    points: [],
    masks: [],
    selectedMaskIds: [],
    isProcessing: false,
  },
});

describe('CanvasEngine inline text edit keyboard guards', () => {
  it('yields unmodified single-letter tool shortcuts while entering text edit on non-tool keys and Shift+letter', () => {
    const onTextEditStart = jest.fn();
    const layer = makeTextLayer();

    const { container } = render(
      <CanvasEngine
        state={makeState(layer)}
        onZoomChange={jest.fn()}
        onPanChange={jest.fn()}
        onLayerSelect={jest.fn()}
        onTextEditStart={onTextEditStart}
      />
    );

    const workspace = container.querySelector('.canvas-container[role="application"]') as HTMLElement;
    workspace.focus();

    // Plain tool shortcut keys must NOT enter text edit
    for (const key of ['v', 'm', 'b', 'e', 'p', 'k', 'j', 'r', 'o', 'g', 'l', 't', 'i', 'f', 'c', 'h', 'z']) {
      fireEvent.keyDown(workspace, { key });
    }
    expect(onTextEditStart).not.toHaveBeenCalled();

    // Non-tool printable letter starts text edit
    fireEvent.keyDown(workspace, { key: 'a' });
    expect(onTextEditStart).toHaveBeenCalledTimes(1);
    expect(onTextEditStart).toHaveBeenLastCalledWith('txt-1');

    // Uppercase Shift+H starts text edit (e.g., typing capital H)
    fireEvent.keyDown(workspace, { key: 'H', shiftKey: true });
    expect(onTextEditStart).toHaveBeenCalledTimes(2);
  });

  it('guards flat inline textarea Escape with isImeComposing, preventDefault, and stopPropagation', () => {
    const onTextEditEnd = jest.fn();
    const windowEscapeListener = jest.fn();
    window.addEventListener('keydown', windowEscapeListener);

    try {
      const layer = makeTextLayer();
      const { container } = render(
        <CanvasEngine
          state={makeState(layer)}
          editingTextLayerId={layer.id}
          onZoomChange={jest.fn()}
          onPanChange={jest.fn()}
          onLayerSelect={jest.fn()}
          onTextEditEnd={onTextEditEnd}
        />
      );

      const textarea = container.querySelector('textarea.inline-edit-textarea') as HTMLTextAreaElement;
      expect(textarea).toBeInTheDocument();

      // IME composing Escape must NOT exit text editing
      const imeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      textarea.dispatchEvent(imeEvent);
      expect(onTextEditEnd).not.toHaveBeenCalled();

      windowEscapeListener.mockClear();

      // Normal Escape exits text editing and stops propagation + prevents default
      const escEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(escEvent);
      expect(onTextEditEnd).toHaveBeenCalledTimes(1);
      expect(escEvent.defaultPrevented).toBe(true);
      expect(windowEscapeListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', windowEscapeListener);
    }
  });

  it('guards curved inline textarea Escape with isImeComposing, preventDefault, and stopPropagation', () => {
    const onTextEditEnd = jest.fn();
    const windowEscapeListener = jest.fn();
    window.addEventListener('keydown', windowEscapeListener);

    try {
      const curvedLayer = makeTextLayer({ curve: 40 });
      render(
        <CanvasEngine
          state={makeState(curvedLayer)}
          editingTextLayerId={curvedLayer.id}
          onZoomChange={jest.fn()}
          onPanChange={jest.fn()}
          onLayerSelect={jest.fn()}
          onTextEditEnd={onTextEditEnd}
        />
      );

      const textarea = screen.getByLabelText(/Live curved text input/i);

      // IME composing Escape must NOT exit text editing
      const imeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      textarea.dispatchEvent(imeEvent);
      expect(onTextEditEnd).not.toHaveBeenCalled();

      windowEscapeListener.mockClear();

      // Normal Escape exits text editing and stops propagation + prevents default
      const escEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(escEvent);
      expect(onTextEditEnd).toHaveBeenCalledTimes(1);
      expect(escEvent.defaultPrevented).toBe(true);
      expect(windowEscapeListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', windowEscapeListener);
    }
  });
});
