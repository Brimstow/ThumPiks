import { renderHook } from '@testing-library/react';
import { useEditorKeyboardShortcuts } from '../hooks/useEditorKeyboardShortcuts';

function setup(overrides: Partial<Parameters<typeof useEditorKeyboardShortcuts>[0]> = {}) {
  const dispatch = jest.fn();
  const clearSelection = jest.fn();
  const handleSave = jest.fn();
  const handleExport = jest.fn();
  const handleClearCanvas = jest.fn();
  const setIsFullCanvas = jest.fn();
  const onToggleLayersStrip = jest.fn();

  renderHook(() =>
    useEditorKeyboardShortcuts({
      dispatch,
      canUndo: true,
      canRedo: true,
      clearSelection,
      selectionLayerIds: ['l1'],
      layers: [{ id: 'l1', type: 'text' }],
      layerOrder: ['l1'],
      handleSave,
      handleExport,
      handleClearCanvas,
      setIsFullCanvas,
      onToggleLayersStrip,
      ...overrides,
    })
  );

  return {
    dispatch,
    clearSelection,
    handleSave,
    handleExport,
    handleClearCanvas,
    setIsFullCanvas,
    onToggleLayersStrip,
  };
}

describe('useEditorKeyboardShortcuts', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('ignores shortcuts inside select and contenteditable elements', () => {
    const { dispatch } = setup();

    const select = document.createElement('select');
    document.body.appendChild(select);
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true }));
    expect(dispatch).not.toHaveBeenCalled();

    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    document.body.appendChild(editable);
    editable.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('ignores shortcuts when a modal is open or IME is composing', () => {
    const { dispatch } = setup();

    const bar = document.createElement('div');
    bar.className = 'ai-command-bar';
    document.body.appendChild(bar);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
    expect(dispatch).not.toHaveBeenCalled();

    bar.remove();
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 't', isComposing: true, bubbles: true, cancelable: true })
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('respects e.defaultPrevented before toolMap', () => {
    const { dispatch } = setup();

    const event = new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('still dispatches tool shortcuts and Shift+L when unguarded', () => {
    const { dispatch, onToggleLayersStrip } = setup();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }));
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_TOOL', tool: 'brush' });

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'L', shiftKey: true, bubbles: true, cancelable: true })
    );
    expect(onToggleLayersStrip).toHaveBeenCalledTimes(1);
  });

  it('blocks plain single-letter tool shortcuts when an interactive control is focused, while preserving Shift+L and Ctrl/Meta shortcuts', () => {
    const { dispatch, onToggleLayersStrip } = setup();

    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.focus();

    // Plain single-letter tool shortcut blocked
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }));
    expect(dispatch).not.toHaveBeenCalled();

    // Shift+L still works
    btn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'L', shiftKey: true, bubbles: true, cancelable: true })
    );
    expect(onToggleLayersStrip).toHaveBeenCalledTimes(1);

    // Ctrl+Z still works
    btn.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
    );
    expect(dispatch).toHaveBeenCalledWith({ type: 'UNDO' });
  });

  it('blocks Delete, Backspace, and F11 when an interactive control is focused', () => {
    const { dispatch, setIsFullCanvas } = setup();

    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.focus();

    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', bubbles: true, cancelable: true }));

    expect(dispatch).not.toHaveBeenCalled();
    expect(setIsFullCanvas).not.toHaveBeenCalled();
  });

  it('does not trigger tool shortcuts when Alt is held (Alt+F, Alt+H)', () => {
    const { dispatch } = setup();

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'f', altKey: true, bubbles: true, cancelable: true })
    );
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'h', altKey: true, bubbles: true, cancelable: true })
    );

    expect(dispatch).not.toHaveBeenCalled();
  });
});
