import { getTabbableElements, trapFocusKeyDown } from '../focusTrap';

describe('focusTrap', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('filters out disabled, hidden, inert, fieldset:disabled, display:none, visibility:hidden, and tabindex=-1 elements', () => {
    const container = document.createElement('div');
    container.innerHTML = `
      <a href="#ok" id="link">Link</a>
      <button id="btn">Button</button>
      <button disabled id="disabled-btn">Disabled</button>
      <input type="text" id="text-input" />
      <input type="hidden" id="hidden-input" />
      <input type="text" tabindex="-1" id="neg-tabindex" />
      <select id="select"><option>A</option></select>
      <textarea id="textarea"></textarea>
      <div tabindex="0" id="custom">Custom</div>
      <div hidden><button id="hidden-ancestor">Hidden</button></div>
      <div inert><button id="inert-ancestor">Inert</button></div>
      <fieldset disabled><button id="disabled-fieldset-btn">Fieldset Disabled</button></fieldset>
      <div style="display: none"><button id="display-none-btn">Display None</button></div>
      <div style="visibility: hidden"><button id="vis-hidden-btn">Vis Hidden</button></div>
    `;
    document.body.appendChild(container);

    const ids = getTabbableElements(container).map((el) => el.id);
    expect(ids).toEqual(['link', 'btn', 'text-input', 'select', 'textarea', 'custom']);
  });

  it('includes position:fixed elements whose offsetParent is null', () => {
    const container = document.createElement('div');
    container.style.position = 'fixed';
    const btn = document.createElement('button');
    btn.id = 'fixed-btn';
    btn.style.position = 'fixed';
    Object.defineProperty(btn, 'offsetParent', { value: null, configurable: true });
    container.appendChild(btn);
    document.body.appendChild(container);

    expect(getTabbableElements(container).map((el) => el.id)).toEqual(['fixed-btn']);
  });

  it('wraps focus on Tab from last to first and Shift+Tab from first/container to last', () => {
    const container = document.createElement('div');
    container.tabIndex = -1;
    const first = document.createElement('button');
    first.textContent = 'First';
    const last = document.createElement('button');
    last.textContent = 'Last';
    container.append(first, last);
    document.body.appendChild(container);

    // Tab on last -> wraps to first
    last.focus();
    const tabLast = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
    trapFocusKeyDown(tabLast, container);
    expect(tabLast.defaultPrevented).toBe(true);
    expect(first).toHaveFocus();

    // Shift+Tab on first -> wraps to last
    const shiftTabFirst = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      cancelable: true,
    });
    trapFocusKeyDown(shiftTabFirst, container);
    expect(shiftTabFirst.defaultPrevented).toBe(true);
    expect(last).toHaveFocus();

    // Shift+Tab on container -> wraps to last
    container.focus();
    const shiftTabContainer = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      cancelable: true,
    });
    trapFocusKeyDown(shiftTabContainer, container);
    expect(shiftTabContainer.defaultPrevented).toBe(true);
    expect(last).toHaveFocus();
  });

  it('pulls focus inside when activeElement is outside container', () => {
    const outside = document.createElement('button');
    const container = document.createElement('div');
    const first = document.createElement('button');
    const last = document.createElement('button');
    container.append(first, last);
    document.body.append(outside, container);

    outside.focus();
    const tabOut = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
    trapFocusKeyDown(tabOut, container);
    expect(tabOut.defaultPrevented).toBe(true);
    expect(first).toHaveFocus();

    outside.focus();
    const shiftTabOut = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      cancelable: true,
    });
    trapFocusKeyDown(shiftTabOut, container);
    expect(shiftTabOut.defaultPrevented).toBe(true);
    expect(last).toHaveFocus();
  });

  it('focuses container and prevents default when there are no tabbable elements', () => {
    const container = document.createElement('div');
    container.tabIndex = -1;
    document.body.appendChild(container);

    const e = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
    trapFocusKeyDown(e, container);
    expect(e.defaultPrevented).toBe(true);
    expect(container).toHaveFocus();
  });

  it('skips elements with zero client rects when container has layout rects', () => {
    const container = document.createElement('div');
    const visible = document.createElement('button');
    visible.id = 'visible';
    const hidden = document.createElement('button');
    hidden.id = 'hidden';
    container.append(visible, hidden);
    document.body.appendChild(container);

    container.getClientRects = () => [{ width: 100, height: 100 }] as unknown as DOMRectList;
    visible.getClientRects = () => [{ width: 40, height: 20 }] as unknown as DOMRectList;
    hidden.getClientRects = () => [] as unknown as DOMRectList;

    expect(getTabbableElements(container).map((el) => el.id)).toEqual(['visible']);
  });
});
