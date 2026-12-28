import {
  MODAL_OPEN_SELECTOR,
  isEditableElement,
  isInteractiveControl,
  isAnyModalOpen,
  isImeComposing,
  isReservedEditorShortcut,
} from '../keyboardGuards';

describe('keyboardGuards', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  describe('MODAL_OPEN_SELECTOR', () => {
    it('matches dialog[aria-modal="true"], dialog[open], .ai-command-bar, and .editor-dialog-overlay', () => {
      expect(MODAL_OPEN_SELECTOR).toContain('[role="dialog"][aria-modal="true"]');
      expect(MODAL_OPEN_SELECTOR).toContain('dialog[open]');
      expect(MODAL_OPEN_SELECTOR).toContain('.ai-command-bar');
      expect(MODAL_OPEN_SELECTOR).not.toContain('.ai-command-bar-overlay');
      expect(MODAL_OPEN_SELECTOR).toContain('.editor-dialog-overlay');
    });
  });

  describe('isEditableElement', () => {
    it('returns true for input, textarea, select, and contenteditable="true"', () => {
      const input = document.createElement('input');
      const textarea = document.createElement('textarea');
      const select = document.createElement('select');
      const editable = document.createElement('div');
      editable.setAttribute('contenteditable', 'true');
      const button = document.createElement('button');
      const nonEditable = document.createElement('div');
      nonEditable.setAttribute('contenteditable', 'false');

      expect(isEditableElement(input)).toBe(true);
      expect(isEditableElement(textarea)).toBe(true);
      expect(isEditableElement(select)).toBe(true);
      expect(isEditableElement(editable)).toBe(true);
      expect(isEditableElement(button)).toBe(false);
      expect(isEditableElement(nonEditable)).toBe(false);
      expect(isEditableElement(null)).toBe(false);
      expect(isEditableElement(window)).toBe(false);
    });
  });

  describe('isInteractiveControl', () => {
    it('detects interactive controls and nested descendants', () => {
      const roles = [
        'button',
        'tab',
        'menuitem',
        'switch',
        'checkbox',
        'radio',
        'option',
        'slider',
        'combobox',
        'listbox',
      ];
      for (const role of roles) {
        const el = document.createElement('div');
        el.setAttribute('role', role);
        const child = document.createElement('span');
        el.appendChild(child);
        expect(isInteractiveControl(el)).toBe(true);
        expect(isInteractiveControl(child)).toBe(true);
      }

      const btn = document.createElement('button');
      const link = document.createElement('a');
      link.setAttribute('href', '#test');
      const summary = document.createElement('summary');
      const plainDiv = document.createElement('div');

      expect(isInteractiveControl(btn)).toBe(true);
      expect(isInteractiveControl(link)).toBe(true);
      expect(isInteractiveControl(summary)).toBe(true);
      expect(isInteractiveControl(plainDiv)).toBe(false);
      expect(isInteractiveControl(null)).toBe(false);
    });
  });

  describe('isAnyModalOpen', () => {
    it('returns false when no modal is open', () => {
      document.body.innerHTML = '<div role="dialog" aria-modal="false"></div>';
      expect(isAnyModalOpen()).toBe(false);
    });

    it('detects .ai-command-bar, .editor-dialog-overlay, modal dialog, and open dialog', () => {
      for (const html of [
        '<div role="dialog" aria-modal="true"></div>',
        '<dialog open></dialog>',
        '<div class="ai-command-bar"></div>',
        '<div class="editor-dialog-overlay"></div>',
      ]) {
        document.body.innerHTML = html;
        expect(isAnyModalOpen()).toBe(true);
      }
    });
  });

  describe('isImeComposing', () => {
    it('returns true when isComposing is true or keyCode is 229', () => {
      const normal = new KeyboardEvent('keydown', { key: 'a', isComposing: false });
      const composing = new KeyboardEvent('keydown', { key: 'a', isComposing: true });
      const keyCode229 = new KeyboardEvent('keydown', { key: 'Process', keyCode: 229 });

      expect(isImeComposing(normal)).toBe(false);
      expect(isImeComposing(composing)).toBe(true);
      expect(isImeComposing(keyCode229)).toBe(true);
    });
  });

  describe('isReservedEditorShortcut', () => {
    it('returns true for bare Shift+L and unmodified single-letter editor tool shortcut keys', () => {
      // Shift+L reserved for Layers mini-strip
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'L', shiftKey: true })
        )
      ).toBe(true);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'l', shiftKey: true })
        )
      ).toBe(true);

      // Unmodified tool shortcut keys yield to useEditorKeyboardShortcuts
      const toolKeys = ['v', 'w', 'm', 'b', 'e', 'p', 'k', 'j', 'r', 'o', 'g', 'l', 't', 'i', 'f', 'c', 'h', 'z'];
      for (const key of toolKeys) {
        expect(
          isReservedEditorShortcut(
            new KeyboardEvent('keydown', { key, shiftKey: false })
          )
        ).toBe(true);
      }

      // Uppercase Shift+<letter> (except Shift+L) allows typing capital letters to start text edit
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'H', shiftKey: true })
        )
      ).toBe(false);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'A', shiftKey: true })
        )
      ).toBe(false);

      // Non-tool single letters remain printable
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: false })
        )
      ).toBe(false);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'q', shiftKey: false })
        )
      ).toBe(false);

      // Modifiers are never reserved plain shortcuts
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'L', shiftKey: true, ctrlKey: true })
        )
      ).toBe(false);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'L', shiftKey: true, metaKey: true })
        )
      ).toBe(false);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'L', shiftKey: true, altKey: true })
        )
      ).toBe(false);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'b', ctrlKey: true })
        )
      ).toBe(false);
      expect(
        isReservedEditorShortcut(
          new KeyboardEvent('keydown', { key: 'b', altKey: true })
        )
      ).toBe(false);
    });
  });
});
