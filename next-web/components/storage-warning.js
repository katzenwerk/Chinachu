import { viewportCssPixels } from '../services/ui-scale.js';
let activeResultTooltip = null;
const storageTooltips = new WeakMap();

export function applyStorageWarning(element, notice) {
  element.hidden = notice === null;
  element.classList.toggle('is-strong', notice?.strong === true);
  const text = element.querySelector('.storage-warning-text');
  const tip = element.querySelector('.storage-warning-tip');
  text.textContent = notice?.label || '';
  tip.textContent = notice?.tooltip || '';
  element.setAttribute('aria-label', notice === null ? '' : `${notice.label}。${notice.tooltip}`);
  if (notice !== null && !storageTooltips.has(element)) {
    const panel = createTooltipPanel(element, tip);
    storageTooltips.set(element, panel);
    element.addEventListener('mouseenter', panel.position);
    element.addEventListener('mouseleave', panel.close);
    // Inside a link, keyboard focus is on the link and not on the warning.
    const focusable = element.closest('a') || element;
    focusable.addEventListener('focus', () => { if (focusable.matches(':focus-visible')) panel.position(); });
    focusable.addEventListener('blur', panel.close);
  }
  if (notice === null) storageTooltips.get(element)?.close();
  if (notice !== null && element.closest('a') === null) element.tabIndex = 0;
  else element.removeAttribute('tabindex');
}

// Use the top layer so result tooltips also escape clipped cards and dialogs. Browsers without the
// Popover API show the tooltip in place on hover and focus, by the .storage-warning-tip styles.
const popoverSupported = typeof HTMLElement.prototype.showPopover === 'function';
function createTooltipPanel(element, tip) {
  if (popoverSupported) tip.setAttribute('popover', 'manual');
  const position = () => {
    if (!popoverSupported || !tip.textContent || !element.offsetParent) return;
    if (activeResultTooltip !== tip && activeResultTooltip?.matches(':popover-open')) activeResultTooltip.hidePopover();
    if (!tip.matches(':popover-open')) tip.showPopover();
    activeResultTooltip = tip;
    const anchor = element.getBoundingClientRect(), panel = tip.getBoundingClientRect();
    const margin = 12, gap = 7;
    tip.style.left = viewportCssPixels(Math.max(margin, Math.min(anchor.right - panel.width, window.innerWidth - panel.width - margin)));
    const above = anchor.top - panel.height - gap;
    tip.style.top = viewportCssPixels(Math.max(margin, Math.min(above >= margin ? above : anchor.bottom + gap, window.innerHeight - panel.height - margin)));
  };
  const close = () => {
    if (popoverSupported && tip.matches(':popover-open')) tip.hidePopover();
    if (activeResultTooltip === tip) activeResultTooltip = null;
  };
  return { position, close };
}

export function applyResultWarningTooltip(element, description) {
  const label = element.textContent;
  const isLink = element.matches('a');
  element.classList.add('result-warning-label');
  if (!isLink) {
    element.classList.add('storage-warning');
    element.tabIndex = 0;
    element.setAttribute('role', 'button');
  }
  const tip = element.querySelector('.storage-warning-tip') || document.createElement('span');
  tip.className = 'storage-warning-tip'; tip.setAttribute('role', 'tooltip');
  element.append(tip);
  const { position, close } = createTooltipPanel(element, tip);
  const update = (value, accessibleLabel = label) => {
    tip.textContent = value;
    element.setAttribute('aria-label', [accessibleLabel, value].filter(Boolean).join('。'));
    if (!value) close();
  };
  update(description);
  element.addEventListener('mouseenter', position);
  element.addEventListener('focus', position);
  element.addEventListener('mouseleave', () => { if (!element.matches(':focus-within')) close(); });
  element.addEventListener('blur', close);
  if (isLink) element.addEventListener('click', close);
  else element.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); element.focus(); position(); });
  element.addEventListener('keydown', event => {
    if (!isLink && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); event.stopPropagation(); element.focus(); position(); }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  });
  return update;
}
