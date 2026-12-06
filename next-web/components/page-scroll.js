import { getUiZoom } from '../services/ui-scale.js';

export function getPageScroll(element) {
  return element.closest('.page-scroll');
}

export function scrollPageBy(scroller, visualDelta) {
  if (visualDelta) scroller.scrollBy({ top: visualDelta / getUiZoom(), behavior: 'instant' });
}

export function createPageScrollHistory(scroller, outlet) {
  const offsets = new Map();
  const session = Date.now();
  let nextEntry = 0;
  let entry = null;
  let pendingTop = null;
  history.scrollRestoration = 'manual';

  function cancelRestore() {
    pendingTop = null;
    observer.disconnect();
  }

  function restore() {
    if (pendingTop === null) return;
    scroller.scrollTop = pendingTop;
    if (scroller.scrollTop >= pendingTop - 1) cancelRestore();
  }

  const observer = new ResizeObserver(restore);
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    scroller.addEventListener(type, cancelRestore, { passive: true });
  }

  return {
    save() {
      if (entry !== null) offsets.set(entry, pendingTop ?? scroller.scrollTop);
      cancelRestore();
    },
    enter() {
      entry = history.state?.chinachuScrollEntry;
      if (!entry) {
        entry = `${session}:${++nextEntry}`;
        history.replaceState({ ...history.state, chinachuScrollEntry: entry }, '');
      }
      scroller.scrollTo(0, 0);
      pendingTop = offsets.get(entry) || null;
      // Lists can be populated after the route mounts.
      if (pendingTop !== null) observer.observe(outlet);
    }
  };
}
