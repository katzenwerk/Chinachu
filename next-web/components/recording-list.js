import { createRecordingCard } from './recording-card.js';
import { closeActiveLiveOverlay, openRecordingLiveOverlay } from '../services/live-player-adapter.js';
import { buildRecordingViewModels } from '../services/recording-model.js';
import { retryRecordingData, subscribeRecordingData } from '../services/recording-store.js';
import { subscribeStorageData } from '../services/storage-store.js';
import { canonicalProgramKey } from '../services/program-title.js';
import { subscribeSeriesNotifications } from '../services/realtime-client.js';
import { loadSeriesProjection } from '../services/series-client.js';
import { buildSeriesIdentificationIndex } from '../services/series-event-model.js';

export function mountRecordingList(container, {
  onCountChange = () => {},
  showStorageWarnings = false,
  cardVariant = 'default',
  compactEmpty = false,
  onContextMenu = null
} = {}) {
  const cards = new Map();
  const grid = document.createElement('div');
  grid.className = 'recording-grid';
  let hasSnapshot = false;
  let latestPrograms = [];
  let disposed = false;
  let storageData = null;
  let seriesIdentificationIndex = new Map();
  let requestedSeriesKeys = null;
  let seriesRequest = null;
  const contextModels = new Map();

  function clearCards() {
    cards.forEach(card => card.dispose());
    cards.clear();
    contextModels.clear();
  }

  function renderPrograms(programs) {
    hasSnapshot = true;
    const models = buildRecordingViewModels(programs, Date.now(), { storageData, seriesIdentificationIndex });
    contextModels.clear();
    models.forEach(model => {
      const source = programs.find(program => program.id === model.id);
      contextModels.set(model.key, { model, program: source });
    });
    onCountChange(models.length, 'ready');
    const activeKeys = new Set(models.map(model => model.key));
    cards.forEach((card, key) => {
      if (activeKeys.has(key)) return;
      card.dispose();
      card.element.remove();
      cards.delete(key);
    });
    if (models.length === 0) {
      if (compactEmpty) { if (container.childNodes.length) container.replaceChildren(); }
      else if (container.firstElementChild?.textContent !== '現在録画中の番組はありません') container.innerHTML = '<p class="home-section-message">現在録画中の番組はありません</p>';
      return;
    }
    let cursor = grid.firstChild;
    models.forEach(model => {
      let card = cards.get(model.key);
      if (!card) {
        card = createRecordingCard(model, { onWatch: openRecordingLiveOverlay, variant: cardVariant, mobileContext: typeof onContextMenu === 'function' });
        cards.set(model.key, card);
      } else {
        card.update(model);
      }
      if (typeof onContextMenu === 'function') card.element.dataset.homeRecordingKey = model.key;
      if (card.element === cursor) cursor = cursor.nextSibling;
      else grid.insertBefore(card.element, cursor);
    });
    if (grid.parentElement !== container) container.replaceChildren(grid);
  }

  async function refreshSeries(force = false) {
    const eventKeys = [...new Set(latestPrograms.map(canonicalProgramKey).filter(Boolean))].sort();
    const requestKey = eventKeys.join('\n');
    if (!force && requestKey === requestedSeriesKeys) return;
    requestedSeriesKeys = requestKey;
    seriesRequest?.abort();
    seriesRequest = null;
    if (eventKeys.length === 0) {
      seriesIdentificationIndex = new Map();
      return;
    }

    const controller = new AbortController();
    seriesRequest = controller;
    try {
      const snapshot = await loadSeriesProjection({ eventKeys, signal: controller.signal });
      if (disposed || !container.isConnected || seriesRequest !== controller) return;
      seriesIdentificationIndex = buildSeriesIdentificationIndex(snapshot);
      renderPrograms(latestPrograms);
    } catch {
      if (seriesRequest === controller) requestedSeriesKeys = null;
    } finally {
      if (seriesRequest === controller) seriesRequest = null;
    }
  }

  function renderError(error) {
    if (hasSnapshot) {
      const notice = container.querySelector('[data-refresh-error]') || document.createElement('p');
      notice.dataset.refreshError = '';
      notice.setAttribute('role', 'status');
      notice.textContent = `録画情報を更新できませんでした（前回の表示を保持）: ${error.message || error}`;
      if (!notice.isConnected) container.append(notice);
      return;
    }
    latestPrograms = [];
    clearCards();
    onCountChange(null, 'error');
    const message = document.createElement('div');
    message.className = 'recording-list-error';
    message.innerHTML = '<p>録画情報を取得できませんでした</p><small></small><button class="button" type="button">再試行</button>';
    message.querySelector('small').textContent = String(error.message || error);
    message.querySelector('button').addEventListener('click', () => retryRecordingData(), { once: true });
    container.replaceChildren(message);
  }

  function renderState(nextState) {
    if (disposed || !container.isConnected) return;
    if (nextState.status === 'ready') {
      container.querySelector('[data-refresh-error]')?.remove();
      latestPrograms = nextState.programs;
      renderPrograms(latestPrograms);
      refreshSeries();
      return;
    }
    if (nextState.status === 'error') {
      renderError(nextState.error);
      return;
    }
    onCountChange(null, 'loading');
    if (hasSnapshot) return;
    container.innerHTML = '<p class="home-section-message">録画情報を取得しています</p>';
  }

  function updateDynamicValues() {
    if (disposed || !container.isConnected || latestPrograms.length === 0) return;
    buildRecordingViewModels(latestPrograms, Date.now(), { storageData }).forEach(model => {
      const card = cards.get(model.key);
      if (!card) return;
      card.updateDynamic(model);
      card.refreshPreview();
    });
  }

  function openContext(event) {
    if (typeof onContextMenu !== 'function') return;
    const card = event.target.closest?.('.recording-card[data-home-recording-key]');
    if (!card || !container.contains(card)) return;
    const item = contextModels.get(card.dataset.homeRecordingKey);
    if (!item?.model?.id) return;
    event.preventDefault();
    const rect = card.getBoundingClientRect();
    const point = event.type === 'contextmenu'
      ? { x: event.clientX, y: event.clientY }
      : { x: rect.left + 16, y: rect.top + 16 };
    onContextMenu(item, point);
  }
  const keyboardContext = event => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    openContext(event);
  };
  if (typeof onContextMenu === 'function') {
    container.addEventListener('contextmenu', openContext);
    container.addEventListener('keydown', keyboardContext);
  }

  const unsubscribe = subscribeRecordingData(renderState);
  const unsubscribeSeries = subscribeSeriesNotifications(update => {
    if (update?.generation) refreshSeries(true);
  });
  const timer = window.setInterval(updateDynamicValues, 30000);
  let unsubscribeStorage = null;
  if (showStorageWarnings) {
    unsubscribeStorage = subscribeStorageData(state => {
      if (disposed || state.data === null) return;
      storageData = state.data;
      if (latestPrograms.length !== 0) renderPrograms(latestPrograms);
    });
  }

  return () => {
    disposed = true;
    unsubscribe();
    unsubscribeSeries();
    seriesRequest?.abort();
    container.removeEventListener('contextmenu', openContext);
    container.removeEventListener('keydown', keyboardContext);
    unsubscribeStorage?.();
    window.clearInterval(timer);
    clearCards();
    closeActiveLiveOverlay();
  };
}
