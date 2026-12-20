import { viewportCssPixels } from '../services/ui-scale.js';
import { PROGRAM_ACTION_GROUPS } from '../services/program-actions.js';

const PREFETCH_DELAY_MS = 150;
const PREFETCH_TTL_MS = 10000;
let nextSubmenuId = 0;
let nextMenuId = 0;

// Reads ahead while the mouse rests on an element of container, or at once when a finger or pen
// touches it (a long press opens the menu). resolve(event) returns a menu's prefetchTarget for
// what is under the pointer, or null. Returns a function that removes the listeners.
function bindPrefetch(container, resolve) {
  let timer = 0;
  let pendingKey = null;
  const cancel = () => { window.clearTimeout(timer); timer = 0; pendingKey = null; };
  const onOver = event => {
    if (event.pointerType !== 'mouse') return;
    const target = resolve(event);
    if (target && target.key === pendingKey) {
      // Still on the same item: renew a prefetch that has expired (a fresh one is kept).
      if (!timer) target.prefetch();
      return;
    }
    cancel();
    if (!target) return;
    pendingKey = target.key;
    timer = window.setTimeout(() => { timer = 0; target.prefetch(); }, PREFETCH_DELAY_MS);
  };
  const onDown = event => {
    if (event.pointerType === 'mouse') return;
    resolve(event)?.prefetch();
  };
  container.addEventListener('pointerover', onOver);
  container.addEventListener('pointerleave', cancel);
  container.addEventListener('pointerdown', onDown);
  return () => {
    cancel();
    container.removeEventListener('pointerover', onOver);
    container.removeEventListener('pointerleave', cancel);
    container.removeEventListener('pointerdown', onDown);
  };
}

const isMenuKey = event => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

// The one way a screen opens action menus. From anything in container: a right click (on phones a
// long press, or the … button, which sends one), the context menu key and Shift+F10.
// targetOf(event) returns { menu, item } for what is under the event, or null: the same target is
// opened, and read ahead while the pointer rests on it, so the menu usually opens filled in.
// beforeOpen(target, event) runs just before opening; returning false opens nothing.
// Text fields keep the browser's own menu. Returns a function that removes the listeners.
export function bindContextMenu(container, targetOf, { beforeOpen = null } = {}) {
  const onOpen = event => {
    if (event.type === 'keydown' && !isMenuKey(event)) return;
    if (event.target.closest?.('input,textarea,select,[contenteditable="true"]')) return;
    const target = targetOf(event);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    if (beforeOpen?.(target, event) === false) return;
    const rect = event.target.getBoundingClientRect();
    const point = event.type === 'contextmenu' && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY } : { x: rect.left + 16, y: rect.top + 16 };
    target.menu.open(target.item, point);
  };
  container.addEventListener('contextmenu', onOpen);
  container.addEventListener('keydown', onOpen);
  const unbindPrefetch = bindPrefetch(container, event => {
    const target = targetOf(event);
    return target ? target.menu.prefetchTarget(target.item) : null;
  });
  return () => {
    container.removeEventListener('contextmenu', onOpen);
    container.removeEventListener('keydown', onOpen);
    unbindPrefetch();
  };
}

// Only one action menu is open at a time, whichever screen part opened it.
let closeOpenMenu = null;

// A context menu drawn from an action list ({ action, label, group, disabled, danger, title,
// children }), grouped with separators in PROGRAM_ACTION_GROUPS order. An item with children
// opens them in a submenu. prepareItem may load what the list needs; the menu shows at once
// and fills in when it arrives. Focus stays on the page until an arrow key moves into the
// menu, so a right click never leaves Enter armed on the first item.
// With prefetchKey (what makes two items the same), the menu can run prepareItem before it opens
// (see bindContextMenu), so it usually opens already filled in. A prefetched result is used
// once and only for a short while, so the menu does not show an old state.
export function createActionContextMenu({ label = '操作', className = 'recorded-context-menu', prepareItem = item => item, itemsFor, onAction, prefetchKey = null }) {
  const menu = document.createElement('div');
  menu.className = className;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  menu.hidden = true;
  // Outside the main menu, so its scrolling area does not clip the submenu.
  const submenu = document.createElement('div');
  submenu.className = 'recorded-context-submenu';
  submenu.setAttribute('role', 'menu');
  submenu.id = `action-context-submenu-${++nextSubmenuId}`;
  submenu.hidden = true;
  document.body.append(menu, submenu);
  let selected = null;
  let point = null;
  let generation = 0;
  let destroyed = false;
  let parentButton = null;
  const menuId = ++nextMenuId;
  const prefetched = new Map();
  if (typeof prefetchKey !== 'function') prefetchKey = () => null;

  const buttonsOf = container => Array.from(container.querySelectorAll('button[data-action]'));
  const order = group => {
    const index = PROGRAM_ACTION_GROUPS.indexOf(group);
    return index < 0 ? PROGRAM_ACTION_GROUPS.length : index;
  };

  function position() {
    menu.style.left = '0px';
    menu.style.top = '0px';
    const rect = menu.getBoundingClientRect();
    menu.style.left = viewportCssPixels(Math.max(8, Math.min(point.x, window.innerWidth - rect.width - 8)));
    menu.style.top = viewportCssPixels(Math.max(8, Math.min(point.y, window.innerHeight - rect.height - 8)));
  }

  function positionSubmenu() {
    // Right of the menu first, then left, and on narrow screens below or above the item.
    const margin = 8;
    const gap = 4;
    const parent = menu.getBoundingClientRect();
    const trigger = parentButton.getBoundingClientRect();
    const rect = submenu.getBoundingClientRect();
    let x;
    let y = trigger.top;
    if (parent.right + gap + rect.width <= window.innerWidth - margin) x = parent.right + gap;
    else if (parent.left - gap - rect.width >= margin) x = parent.left - gap - rect.width;
    else {
      x = parent.left;
      y = trigger.bottom + gap;
      if (y + rect.height > window.innerHeight - margin) y = trigger.top - gap - rect.height;
    }
    submenu.style.left = viewportCssPixels(Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin)));
    submenu.style.top = viewportCssPixels(Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin)));
  }

  function itemButton(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.dataset.action = item.action;
    button.textContent = item.label;
    button.disabled = item.disabled === true;
    if (item.danger) button.classList.add('is-danger');
    if (item.title) button.title = item.title;
    return button;
  }

  function separator() {
    const node = document.createElement('div');
    node.className = 'recorded-context-separator';
    node.setAttribute('role', 'separator');
    return node;
  }

  function render(items) {
    const nodes = [];
    let lastGroup = null;
    parentButton = null;
    const touch = window.matchMedia?.('(hover: none)').matches === true;
    for (const item of [...items].sort((a, b) => order(a.group) - order(b.group))) {
      if (item.pcOnly && touch) continue;
      if (lastGroup !== null && item.group !== lastGroup) nodes.push(separator());
      lastGroup = item.group;
      const button = itemButton(item);
      if (item.children?.length) {
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', submenu.id);
        const arrow = document.createElement('span');
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '▸';
        button.append(' ', arrow);
        submenu.setAttribute('aria-label', item.label);
        submenu.replaceChildren(...item.children.map(child => child.separator ? separator() : itemButton(child)));
        parentButton = button;
      }
      nodes.push(button);
    }
    menu.replaceChildren(...nodes);
  }

  function toggleSubmenu(open, focusFirst = false) {
    if (!parentButton) return;
    submenu.hidden = !open;
    parentButton.setAttribute('aria-expanded', String(open));
    if (!open) return;
    positionSubmenu();
    if (focusFirst) buttonsOf(submenu).find(button => !button.disabled)?.focus({ preventScroll: true });
  }

  function prefetch(item) {
    const key = prefetchKey(item);
    if (destroyed || !key) return;
    const now = Date.now();
    for (const [name, entry] of prefetched) if (now - entry.at > PREFETCH_TTL_MS) prefetched.delete(name);
    if (prefetched.has(key)) return;
    const request = Promise.resolve().then(() => prepareItem(item));
    // A failed prefetch is forgotten; opening the menu then asks again and reports the error.
    request.catch(() => { if (prefetched.get(key)?.request === request) prefetched.delete(key); });
    prefetched.set(key, { at: now, request });
  }

  function takePrefetched(item) {
    const key = prefetchKey(item);
    const entry = key ? prefetched.get(key) : null;
    if (!entry) return null;
    prefetched.delete(key);
    return Date.now() - entry.at <= PREFETCH_TTL_MS ? entry.request : null;
  }

  // What bindPrefetch needs to read ahead for one item in this menu, or null if it reads nothing.
  function prefetchTarget(item) {
    const key = item ? prefetchKey(item) : null;
    return key ? { key: `${menuId}:${key}`, prefetch: () => prefetch(item) } : null;
  }

  function close() {
    generation++;
    if (closeOpenMenu === close) closeOpenMenu = null;
    if (menu.contains(document.activeElement) || submenu.contains(document.activeElement)) document.activeElement.blur();
    menu.hidden = true;
    submenu.hidden = true;
    selected = null;
  }

  function open(item, at) {
    if (destroyed) return;
    if (closeOpenMenu !== close) closeOpenMenu?.();
    close();
    closeOpenMenu = close;
    const current = generation;
    point = at;
    // A loaded prefetch resolves before the next paint, so the loading line is not seen.
    const ready = takePrefetched(item);
    const loading = document.createElement('div');
    loading.className = 'action-context-loading';
    loading.textContent = '読み込み中…';
    menu.replaceChildren(loading);
    parentButton = null;
    menu.hidden = false;
    position();
    return (ready || Promise.resolve().then(() => prepareItem(item))).then(ready => {
      if (destroyed || current !== generation) return;
      selected = ready;
      render(itemsFor(ready));
      position();
    }).catch(error => {
      if (destroyed || current !== generation) return;
      close();
      window.alert(`メニューを取得できませんでした: ${error?.message || error}`);
    });
  }

  function clickAction(event) {
    const button = event.target.closest?.('button[data-action]');
    if (!button || button.disabled || selected === null) return;
    if (button === parentButton) {
      toggleSubmenu(true, true);
      return;
    }
    const item = selected;
    close();
    onAction(button.dataset.action, item);
  }
  menu.addEventListener('click', clickAction);
  submenu.addEventListener('click', clickAction);
  menu.addEventListener('pointerover', event => {
    if (event.pointerType !== 'mouse' || menu.hidden || !parentButton) return;
    const button = event.target.closest?.('button[data-action]');
    if (!button) return;
    if (button === parentButton) toggleSubmenu(true);
    else if (!submenu.hidden) toggleSubmenu(false);
  });

  const onPointerDown = event => {
    if (!menu.hidden && !menu.contains(event.target) && !submenu.contains(event.target)) close();
  };
  const onKeyDown = event => {
    if (menu.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const inSubmenu = !submenu.hidden && submenu.contains(document.activeElement);
    // Enter or space on the row under the menu must not open it as well.
    if ((event.key === 'Enter' || event.key === ' ') && !menu.contains(document.activeElement) && !inSubmenu) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === 'ArrowLeft' && inSubmenu) {
      event.preventDefault();
      toggleSubmenu(false);
      parentButton.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'ArrowRight' && parentButton && document.activeElement === parentButton) {
      event.preventDefault();
      toggleSubmenu(true, true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const available = buttonsOf(inSubmenu ? submenu : menu).filter(button => !button.disabled);
    const index = available.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1 :
      index < 0 ? (event.key === 'ArrowUp' ? available.length - 1 : 0) :
      (index + (event.key === 'ArrowDown' ? 1 : -1) + available.length) % available.length;
    event.preventDefault();
    available[next]?.focus({ preventScroll: true });
  };
  const onScroll = event => { if (event.target !== menu && event.target !== submenu) close(); };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', close);

  const api = {
    element: menu,
    open,
    close,
    prefetchTarget,
    // bindContextMenu for this menu alone: itemOf(event) returns the item under the event, or null.
    bind(container, itemOf, options) {
      return bindContextMenu(container, event => {
        const item = itemOf(event);
        return item ? { menu: api, item } : null;
      }, options);
    },
    destroy() {
      destroyed = true;
      prefetched.clear();
      close();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      menu.remove();
      submenu.remove();
    }
  };
  return api;
}
