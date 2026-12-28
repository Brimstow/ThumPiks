import type React from 'react';

export const MODAL_OPEN_SELECTOR =
  '[role="dialog"][aria-modal="true"], dialog[open], .ai-command-bar, .editor-dialog-overlay' as const;

const INTERACTIVE_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role="slider"], [role="combobox"], [role="listbox"]';

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    target.isContentEditable ||
    target.getAttribute('contenteditable') === 'true'
  );
}

export function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(INTERACTIVE_CONTROL_SELECTOR));
}

export function isAnyModalOpen(doc: Document = document): boolean {
  return Boolean(doc.querySelector(MODAL_OPEN_SELECTOR));
}

export function isImeComposing(e: KeyboardEvent | React.KeyboardEvent): boolean {
  const native = 'nativeEvent' in e ? e.nativeEvent : e;
  return Boolean(native.isComposing || e.keyCode === 229 || native.keyCode === 229);
}

export function isReservedEditorShortcut(e: KeyboardEvent): boolean {
  return !e.ctrlKey && !e.metaKey && !e.altKey && e.shiftKey && e.key.toLowerCase() === 'l';
}
