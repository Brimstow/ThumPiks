import type React from 'react';

const TABBABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isHiddenOrInert(el: HTMLElement, container: HTMLElement): boolean {
  if (!el.isConnected) return true;
  if (el.hasAttribute('hidden') || el.closest('[hidden]')) return true;
  if (el.closest('[inert]')) return true;
  if (el.closest('fieldset:disabled')) return true;
  if (el.tabIndex < 0) return true;

  let current: HTMLElement | null = el;
  while (current) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    if (current === container) break;
    current = current.parentElement;
  }

  // Only enforce client-rect visibility when container itself has layout rects
  // (avoids false negatives in jsdom where all elements return empty rects).
  if (container.getClientRects().length > 0 && el.getClientRects().length === 0) {
    return true;
  }

  return false;
}

export function getTabbableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR));
  return candidates.filter((el) => !isHiddenOrInert(el, container));
}

export function trapFocusKeyDown(
  e: KeyboardEvent | React.KeyboardEvent,
  container: HTMLElement | null
): void {
  if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey || !container) return;

  const tabbables = getTabbableElements(container);
  if (tabbables.length === 0) {
    e.preventDefault();
    container.focus();
    return;
  }

  const first = tabbables[0];
  const last = tabbables[tabbables.length - 1];
  const active = document.activeElement;

  if (!container.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }

  if (e.shiftKey && (active === first || active === container)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}
