import { getUiZoom } from '../services/ui-scale.js';
import { DEVICE_TV, detectDeviceClass } from '../lib/player-device.js';

let tvScrollPad = null;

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

// Silk on Fire TV moves a cursor with the remote and scrolls only the whole document, never
// the frames the WUI scrolls in, so TVs get buttons that move the frame in front.
export function installTvScrollPad(pageScroll) {
  if (tvScrollPad || detectDeviceClass() !== DEVICE_TV) return;
  const pad = document.createElement('div');
  pad.className = 'tv-scroll-pad';
  pad.setAttribute('role', 'group');
  pad.setAttribute('aria-label', '画面の移動');
  pad.innerHTML = `<button class="button" type="button" data-scroll-page="0,-1" aria-label="上へ移動">▲</button>
    <button class="button" type="button" data-scroll-page="-1,0" aria-label="左へ移動">◀</button>
    <button class="button" type="button" data-scroll-page="1,0" aria-label="右へ移動">▶</button>
    <button class="button" type="button" data-scroll-page="0,1" aria-label="下へ移動">▼</button>`;
  const pageTarget = {
    element: pageScroll,
    horizontal: false,
    step: (dx, dy) => ({ left: 0, top: dy * Math.max(1, Math.floor(pageScroll.clientHeight * 0.8)) })
  };
  let target = pageTarget;
  const apply = () => {
    pad.querySelectorAll('[data-scroll-page="-1,0"],[data-scroll-page="1,0"]').forEach(button => { button.hidden = !target.horizontal; });
    pad.classList.toggle('is-vertical', !target.horizontal);
  };
  pad.addEventListener('click', event => {
    const button = event.target.closest('[data-scroll-page]');
    if (!button) return;
    const [dx, dy] = button.dataset.scrollPage.split(',').map(Number);
    target.element.scrollBy({ ...target.step(dx, dy), behavior: 'smooth' });
  });
  tvScrollPad = {
    set(next) { target = next || pageTarget; apply(); },
    get current() { return target; }
  };
  apply();
  document.body.append(pad);
}

/**
 * Point the TV buttons at a frame of the page (such as the guide) instead of the page itself.
 * step(dx, dy) returns the { left, top } to scroll by for one press. Returns the undo.
 */
export function setTvScrollTarget(element, step) {
  if (!tvScrollPad) return () => {};
  const target = { element, horizontal: true, step };
  tvScrollPad.set(target);
  return () => { if (tvScrollPad.current === target) tvScrollPad.set(null); };
}
