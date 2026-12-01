import { applyResultWarningTooltip } from './storage-warning.js';
import { seriesEventHref } from '../services/series-event-model.js';

export function bindSeriesIdentificationTooltip(element) {
  element.classList.add('series-identification-trigger');
  const update = applyResultWarningTooltip(element, '');
  return series => update(series?.description || '', series?.label || '');
}

export function createSeriesIdentificationTag(tag) {
  const element = document.createElement('span');
  element.className = 'reservation-list-tag is-series';
  element.textContent = tag.label;
  const updateTooltip = bindSeriesIdentificationTooltip(element);
  updateTooltip(tag);
  return element;
}

export function createSeriesIdentificationIcon(tab = 'recordings') {
  const element = document.createElement('a');
  element.className = 'card-series-icon';
  element.hidden = true;
  element.innerHTML = `<svg class="icon card-action-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M15.3 8.4c-.6-.8-1.7-1.2-3.2-1.2-1.8 0-3 .9-3 2.2 0 3.1 6.1 1.5 6.1 5 0 1.4-1.3 2.4-3.3 2.4-1.5 0-2.7-.5-3.5-1.4"/></svg>`;
  const updateTooltip = bindSeriesIdentificationTooltip(element);
  return {
    element,
    update(series) {
      const href = series && seriesEventHref({ ...series, focusEpisode: true }, tab);
      element.hidden = !href;
      if (href) element.setAttribute('href', href);
      else element.removeAttribute('href');
      updateTooltip(series);
    }
  };
}
