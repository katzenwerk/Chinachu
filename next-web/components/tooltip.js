import { viewportCssPixels } from '../services/ui-scale.js';

// Shows every element's title in the WUI's own rounded tooltip instead of the browser's square one.
// The title stays the single source of the text: while the tooltip is up it moves to data-tooltip
// so the browser does not show its own as well, and goes back when the tooltip closes.
const SHOW_DELAY = 450;
const MARGIN = 8, GAP = 6;

let tip = null, anchor = null, pending = null, timer = 0, lastHidden = 0;

function tipElement() {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.className = 'wui-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('popover', 'manual');
  document.body.append(tip);
  return tip;
}

function titled(target) {
  // data-tooltip: the element whose tooltip is up, its title moved aside.
  return target instanceof Element ? target.closest('[title],[data-tooltip]') : null;
}

function place() {
  const rect = anchor.getBoundingClientRect(), panel = tip.getBoundingClientRect();
  const left = Math.max(MARGIN, Math.min(rect.left + rect.width / 2 - panel.width / 2, window.innerWidth - panel.width - MARGIN));
  const below = rect.bottom + GAP;
  const top = below + panel.height <= window.innerHeight - MARGIN ? below : Math.max(MARGIN, rect.top - GAP - panel.height);
  tip.style.left = viewportCssPixels(left);
  tip.style.top = viewportCssPixels(top);
}

function show(element) {
  const text = element.getAttribute('title') ?? element.dataset.tooltip ?? '';
  if (!text.trim() || !element.isConnected) return;
  hide();
  anchor = element;
  if (element.hasAttribute('title')) {
    element.dataset.tooltip = text;
    element.removeAttribute('title');
  }
  const panel = tipElement();
  panel.textContent = text;
  // Reopening puts it back on top of a dialog that entered the top layer after it.
  if (panel.matches(':popover-open')) panel.hidePopover();
  panel.showPopover();
  place();
}

function hide() {
  clearTimeout(timer);
  pending = null;
  if (!anchor) return;
  // A title set while the tooltip was up is the newer text; keep it.
  if (!anchor.hasAttribute('title') && anchor.dataset.tooltip !== undefined) anchor.setAttribute('title', anchor.dataset.tooltip);
  delete anchor.dataset.tooltip;
  anchor = null;
  if (tip?.matches(':popover-open')) tip.hidePopover();
  lastHidden = Date.now();
}

function schedule(element) {
  clearTimeout(timer);
  pending = element;
  // Moving straight from one tooltip to the next shows it at once, as the browser does.
  const delay = Date.now() - lastHidden < 300 ? 0 : SHOW_DELAY;
  timer = setTimeout(() => { pending = null; show(element); }, delay);
}

export function installTooltips(root = document) {
  // Without the Popover API (older browsers) the browser's own title tooltips stay.
  if (typeof HTMLElement.prototype.showPopover !== 'function') return;
  root.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const element = titled(event.target);
    if (element === anchor || element && element === pending) return;
    if (anchor) hide();
    if (element) schedule(element); else hide();
  });
  root.addEventListener('pointerout', event => {
    if (event.pointerType === 'touch') return;
    const next = titled(event.relatedTarget);
    if (next === anchor && anchor) return;
    if (!next) hide();
  });
  root.addEventListener('focusin', event => {
    const element = titled(event.target);
    if (element && element === event.target && element.matches(':focus-visible')) schedule(element);
  });
  root.addEventListener('focusout', () => hide());
  root.addEventListener('pointerdown', () => hide(), true);
  root.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
  window.addEventListener('scroll', () => hide(), true);
  window.addEventListener('blur', () => hide());
}
