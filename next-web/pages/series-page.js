import { createMp4SeriesActions } from '../components/mp4-series-actions.js';
import { getPageScroll, scrollPageBy } from '../components/page-scroll.js';
import { createAutoLoader } from '../components/auto-load.js';
import { openOriginalSeriesDialog, createSeriesRegistryView, additionalSeason } from '../components/series-registry-dialog.js';
import { createChannelLogo } from '../components/channel-logo.js';
import { createProgramHover, programHoverInfo, setProgramHover } from '../components/program-hover.js';
import { headerCompactMedia, MOBILE_QUERY } from '../components/mobile-layout.js';
import { openProgramDetailDialog } from '../components/program-detail-dialog.js';
import { openSeriesBulkCorrectionDialog, openSeriesCorrectionDialog } from '../components/series-correction-dialog.js';
import { openSeriesGatherDialog } from '../components/series-gather-dialog.js';
import { openSeriesRenameDialog } from '../components/series-rename-dialog.js';
import { bindContextMenu, createActionContextMenu } from '../components/action-context-menu.js';
import { programMenuItems, runProgramAction } from '../components/program-action-runner.js';
import { createRecordedContextMenu } from '../components/recorded-context-menu.js';
import { createHomeProgramContextMenu } from '../components/home-program-context-menu.js';
import { invalidateResources } from '../services/api-client.js';
import { openRecordedPlaybackOverlay } from '../services/live-player-adapter.js';
import { playLibraryFile, downloadLibraryFile } from '../services/library-playback.js';
import { programActionItems } from '../services/program-actions.js';
import { buildMp4DetailModel } from '../services/program-detail-model.js';
import { STORAGE_AWAY_TEXT, recordingPostProcessingStates, seriesRecordingIndicator, seriesRecordingStatuses } from '../services/recorded-result-warnings.js';
import { getAutoTsStatus } from '../services/auto-ts-analysis-client.js';
import { loadSeriesCorrectionToken, loadSeriesProjection, loadSeriesRecordingJobs, loadSeriesStatus, removeSeriesOverride, setSeriesHidden } from '../services/series-client.js';
import { buildSeriesEventIndex, seriesEventHref } from '../services/series-event-model.js';
import { deleteRecordings } from '../services/recorded-delete-action.js';
import { duplicateEpisodes, episodeRanges, markMultiEpisodes } from '../services/series-multi-episode.js';
import { subscribeRecordedThumbnailReady } from '../services/recorded-thumbnail-client.js';
import {
  subscribeMatchNotifications, subscribeRecordedNotifications, subscribeReservationNotifications, subscribeSeriesNotifications
} from '../services/realtime-client.js';

const COLUMNS_KEY = 'chinachu.next.series.columns';
const MOBILE_COLUMNS_KEY = 'chinachu.next.series.mobileColumns';
const SKIPPED_KEY = 'chinachu.next.series.skipped';
const VIEW_KEY = 'chinachu.next.series.view';
const HEAD_GAPS_KEY = 'chinachu.next.series.headGaps';
const TABS = new Set(['all', 'gaps', 'duplicates', 'complete', 'attention']);
const dramaSourceLabels = { bangumi: 'Bangumi', 'bangumi-wikipedia': 'Bangumi / Wikipedia', wikipedia: 'Wikipedia' };

function dramaSeriesMeta(series) {
  const source = dramaSourceLabels[series.source];
  return source && [source, seriesYearMeta(series),
    additionalSeason(series.title, series.season)].filter(Boolean).join(' · ');
}

function seriesYearMeta(series) {
  const year = Number(series.firstYear);
  return Number.isInteger(year) && year > 0 ? `${year}年` : '';
}

function seriesSourceMeta(series) {
  if (series.tid != null) {
    return ['しょぼいカレンダー', seriesYearMeta(series), `TID ${series.tid}`].filter(Boolean).join(' · ');
  }
  return dramaSeriesMeta(series) || 'ローカルシリーズ';
}

const dateTimeFormatter = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function text(value, fallback = '') {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function dateTime(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? dateTimeFormatter.format(new Date(number)) : '日時未取得';
}

function createAvailabilityDialog(availability) {
  const dialog = document.createElement('dialog');
  dialog.className = 'series-data-dialog';
  const header = document.createElement('div');
  header.className = 'series-data-dialog-heading';
  const heading = document.createElement('h2');
  heading.textContent = '辞書・放送情報の取得状態';
  const beta = document.createElement('span');
  beta.className = 'badge series-beta-badge';
  beta.textContent = 'Beta';
  header.append(heading, beta);
  const purpose = document.createElement('p');
  purpose.className = 'series-data-description';
  purpose.textContent = 'しょぼいカレンダーの作品・話数・副題などを参照し、番組情報を補完します。取得済みの情報は、インターネットに接続できない場合も利用できます。';
  const message = document.createElement('p');
  message.className = `series-availability is-${availability?.status || 'unknown'}`;
  message.textContent = availability?.message || (availability?.dictionary === 'disabled' ? 'しょぼいカレンダーの利用は無効です。' : '放送情報は利用可能です。');
  const technical = availability?.technical;
  const coverage = Array.isArray(technical?.coverage) ? technical.coverage : [];
  const starts = coverage.map(item => Number(item.startMs)).filter(Number.isFinite);
  const ends = coverage.map(item => Number(item.endMs)).filter(Number.isFinite);
  const range = starts.length && ends.length
    ? `${dateTime(Math.min(...starts))} ～ ${dateTime(Math.max(...ends))}` : '未取得';
  const error = technical?.lastError;
  const list = document.createElement('dl');
  const dictionary = availability?.dictionaryStatus;
  for (const [label, value] of [
    ['作品辞書', dictionary?.message || (availability?.dictionary === 'disabled' ? '連携無効' : '状態未取得')],
    ['辞書取得件数', dictionary?.total !== null && dictionary?.total !== undefined
      ? `${dictionary.completed} / ${dictionary.total}作品` : '未取得'],
    ['辞書登録作品数', String(dictionary?.published?.counts?.titles ?? 0)],
    ['辞書最終成功', dictionary?.published?.lastSuccessAt ? dateTime(dictionary.published.lastSuccessAt) : 'なし'],
    ['辞書次回試行', dictionary?.nextAttemptAt ? dateTime(dictionary.nextAttemptAt) : '処理中または未定'],
    ['辞書最終失敗', dictionary?.lastError ? dictionary.lastError.message : 'なし'],
    ['状態', technical?.updating ? `取得中${technical.updateKind ? ` (${technical.updateKind})` : ''}` : '待機中'],
    ['最終成功', technical?.lastSuccessAt ? dateTime(technical.lastSuccessAt) : 'なし'],
    ['取得済み範囲', range],
    ['対象ChID', technical?.targetChIds?.length ? technical.targetChIds.join(', ') : 'なし'],
    ['保存番組数', String(technical?.programCount ?? 0)],
    ['直近更新件数', String(technical?.lastUpdateCount ?? 0)],
    ['次回差分取得', technical?.nextDeltaAt ? dateTime(technical.nextDeltaAt) : '未定'],
    ['次回完全取得', technical?.nextFullAt ? dateTime(technical.nextFullAt) : '未定'],
    ['最終失敗', error ? `${dateTime(error.at)} ${text(error.message, error.code || '原因不明')}` : 'なし']
  ]) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    list.append(term, description);
  }
  const actions = document.createElement('div');
  actions.className = 'series-data-dialog-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'button primary';
  close.textContent = '閉じる';
  close.addEventListener('click', () => dialog.close());
  actions.append(close);
  dialog.append(header, purpose, message);
  list.hidden = !technical && !dictionary;
  dialog.append(list, actions);
  dialog.updateAvailability = next => {
    const fresh = createAvailabilityDialog(next);
    const nextMessage = fresh.querySelector('.series-availability');
    message.className = nextMessage.className;
    message.textContent = nextMessage.textContent;
    const values = [...fresh.querySelectorAll('dd')];
    [...list.querySelectorAll('dd')].forEach((entry, index) => {
      if (entry.textContent !== values[index]?.textContent) entry.textContent = values[index]?.textContent || '';
    });
    list.hidden = fresh.querySelector('dl').hidden;
  };
  return dialog;
}

function readPreference(key, allowed, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return allowed.includes(value) ? value : fallback;
  } catch (_) {
    return fallback;
  }
}

function writePreference(key, value) {
  try { window.localStorage.setItem(key, value); } catch (_) {}
}

function link(href, label, className = '') {
  const element = document.createElement('a');
  element.href = href;
  element.className = className;
  element.textContent = label;
  return element;
}

function makeTabs(active) {
  const tabs = document.createElement('div');
  tabs.className = 'series-tabs';
  tabs.setAttribute('role', 'tablist');
  for (const [key, label] of [['all', '一覧'], ['gaps', '抜け'], ['duplicates', '重複'], ['complete', '全話そろい'], ['attention', '要確認']]) {
    const item = link(`#series?tab=${key}`, label);
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(active === key));
    tabs.append(item);
  }
  return tabs;
}

function makeViewSwitch(active, onChange) {
  const controls = document.createElement('div');
  controls.className = 'recorded-view-switch series-view-switch';
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', '表示形式');
  for (const [value, label, icon] of [
    ['list', 'リスト表示', '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'],
    ['card', 'カード表示', '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>']
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(active === value));
    button.dataset.seriesView = value;
    button.innerHTML = `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24">${icon}</svg>`;
    button.addEventListener('click', () => onChange(value));
    controls.append(button);
  }
  return controls;
}

function makeDataButton(dialog, availability) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `button series-data-button series-availability-button is-${availability?.status || 'unknown'}`;
  button.textContent = 'データ取得状態';
  button.addEventListener('click', () => dialog.showModal());
  return button;
}

function createHiddenSeriesDialog(items, onRestore) {
  const dialog = document.createElement('dialog');
  dialog.className = 'series-data-dialog series-hidden-dialog';
  const heading = document.createElement('h2');
  heading.textContent = '非表示シリーズ';
  const list = document.createElement('div');
  list.className = 'series-hidden-list';
  const rows = new Map();
  const pendingRemovals = new Map();
  dialog.updateItems = (nextItems, manualGeneration = 0) => {
    const wanted = new Set();
    for (const item of nextItems) {
      const tid = Number(item.tid);
      if (pendingRemovals.has(tid)) {
        if (manualGeneration < pendingRemovals.get(tid)) continue;
        pendingRemovals.delete(tid);
      }
      wanted.add(tid);
      let entry = rows.get(tid);
      if (!entry) {
        const row = document.createElement('div');
        row.className = 'series-hidden-row';
        const label = document.createElement('div');
        const title = document.createElement('strong');
        const id = document.createElement('span');
        id.textContent = `TID ${tid}`;
        label.append(title, id);
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'button';
        restore.textContent = '再表示';
        restore.addEventListener('click', async () => {
          restore.disabled = true;
          try {
            const result = await onRestore(tid);
            pendingRemovals.set(tid, result.manualGeneration);
            rows.get(tid)?.row.remove();
            row.remove(); rows.delete(tid);
            if (!list.childElementCount) dialog.close();
          } catch (error) {
            restore.disabled = false;
            window.alert(`シリーズを再表示できませんでした: ${error.message}`);
          }
        });
        row.append(label, restore);
        entry = { row, title };
        rows.set(tid, entry);
        list.append(row);
      }
      entry.title.textContent = text(item.title, '作品名未取得');
    }
    for (const [tid, entry] of rows) {
      if (!wanted.has(tid)) { entry.row.remove(); rows.delete(tid); }
    }
  };
  dialog.updateItems(items);
  const actions = document.createElement('div');
  actions.className = 'series-data-dialog-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'button primary';
  close.textContent = '閉じる';
  close.addEventListener('click', () => dialog.close());
  actions.append(close);
  dialog.append(heading, list, actions);
  return dialog;
}

function makeHiddenSeriesButton(dialog, count) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button series-data-button series-hidden-button';
  button.textContent = `非表示（${count}）`;
  button.addEventListener('click', () => dialog.showModal());
  return button;
}

function makeHeaderActions({
  tab, viewMode, availability, dialog, hiddenDialog, hiddenSeries = [], searchControl = null,
  onViewChange, detailControls = [], selectionControl = null
}) {
  const actions = document.createElement('div');
  actions.className = 'series-header-toolbar';
  if (tab) {
    const primary = document.createElement('div');
    primary.className = 'series-header-primary';
    primary.append(makeTabs(tab));
    if (tab === 'attention' && selectionControl) primary.append(selectionControl);
    if (tab !== 'attention') primary.append(makeViewSwitch(viewMode, onViewChange));

    const secondary = document.createElement('div');
    secondary.className = 'series-header-secondary';
    if (hiddenSeries.length) secondary.append(makeHiddenSeriesButton(hiddenDialog, hiddenSeries.length));
    secondary.append(makeDataButton(dialog, availability));
    if (searchControl) secondary.append(searchControl);

    actions.append(primary, secondary);
  } else if (detailControls.length) {
    const detail = document.createElement('div');
    detail.className = 'series-header-detail';
    for (const control of detailControls) detail.append(control);
    actions.append(detail);
  }
  return actions;
}

function seriesRows(data, tab) {
  return tab === 'attention' ? data.attention : data.series;
}

function seriesHref(data, item, tab) {
  const seriesId = item.id && data.series.some(series => series.id === item.id) ? item.id : item.seriesId || null;
  const eventKey = item.firstEventKey || item.events?.[0]?.key;
  return seriesId ? `#series?tab=${tab}&id=${encodeURIComponent(seriesId)}` :
    eventKey ? `#series?tab=attention&event=${encodeURIComponent(eventKey)}` : `#series?tab=${tab}`;
}

function knownEpisodeCount(item) {
  if (Number.isInteger(item.counts?.knownEpisodes)) return item.counts.knownEpisodes;
  return new Set((item.episodes || []).filter(episode => episode.confirmed && episode.number !== null)
    .map(episode => episode.number)).size;
}

function seriesEpisodeSummary(item) {
  const latest = Number.isFinite(item.latestAvailableEpisode) ? `${item.latestAvailableEpisode}話` : '—';
  // Counted over the range chosen on the missing-episodes tab.
  const gaps = item.gapCounts?.[readPreference(HEAD_GAPS_KEY, ['ignore', 'include'], 'ignore') === 'include' ? 'all' : 'inner'];
  return `EP${knownEpisodeCount(item)}話　最新${latest}${gaps ? `　抜け${gaps}話` : ''}`;
}

// Keep the entry itself stable; handlers always read the latest series object.
const seriesListStates = new WeakMap();

function setContent(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function appendSeriesMenuButton(host, state) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'series-item-menu-button';
  button.textContent = '⋯';
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const item = state.item;
    const rect = button.getBoundingClientRect();
    state.context.seriesMenu.open(seriesMenuItem(item), { x: rect.right, y: rect.bottom });
  });
  host.append(button);
  state.menuButton = button;
}

const seriesMenuItem = item => ({ kind: 'series', tid: item.tid, hidden: item.hidden === true, series: item });

function attachSeriesOperations(target, state) {
  bindContextMenu(target, () => state.item.libraryOnly ? null
    : { menu: state.context.seriesMenu, item: seriesMenuItem(state.item) });
}

// MP4s whose file is gone are counted apart, as recordings are.
function mp4CountLabel(counts, before = '') {
  const labels = [counts.mp4 && `MP4 ${counts.mp4}ファイル`, counts.missingMp4 && `MP4 行方不明 ${counts.missingMp4}ファイル`].filter(Boolean);
  return labels.length ? before + labels.join(before || '、') : '';
}

function seriesListMeta(item, tab) {
  if (tab === 'attention') return `${item.label} · ${item.eventCount ?? item.events.length}件${item.progLookupLabel ? ` · ${item.progLookupLabel}` : ''}${item.candidateTids?.length ? ` · TID候補 ${item.candidateTids.join(', ')}` : ''}`;
  const recordings = item.counts.currentRecordings;
  const missing = item.counts.missingRecordings ? ` · 行方不明 ${item.counts.missingRecordings}件` : '';
  const mp4 = mp4CountLabel(item.counts, ' · ');
  return `${seriesTabSummary(item, tab)} · 録画 ${recordings}件${missing} · 予約 ${item.counts.reservations}件${mp4}`;
}

function seriesGapSummary(item) {
  return `抜け ${item.gapEpisodes.length}話（${episodeRanges(item.gapEpisodes)}）`;
}

function fileSizeLabel(bytes) {
  const gigabytes = bytes / 1e9;
  return gigabytes >= 1000 ? `${(gigabytes / 1000).toFixed(1)}TB` : `${gigabytes.toFixed(gigabytes < 10 ? 1 : 0)}GB`;
}

function seriesTabSummary(item, tab) {
  if (tab === 'gaps') return seriesGapSummary(item);
  if (tab === 'duplicates') return `重複 ${item.duplicates.episodes}話`;
  return seriesEpisodeSummary(item);
}

// Which of them to keep is left to the user.
function syncAttentionSelection(state) {
  const selection = state.selection;
  if (!selection) return;
  const selected = state.context.selectedAttentionEvents;
  const count = selection.keys.filter(key => selected.has(key)).length;
  selection.checkbox.checked = selection.keys.length > 0 && count === selection.keys.length;
  selection.checkbox.indeterminate = count > 0 && count < selection.keys.length;
  for (const [key, input] of selection.individual) input.checked = selected.has(key);
}

function appendAttentionSelection(entry, state) {
  const host = document.createElement('div');
  host.className = 'series-attention-selection';
  const label = document.createElement('label');
  label.className = 'series-attention-select-all';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  const labelText = document.createElement('span');
  label.append(checkbox, labelText);
  host.append(label);
  checkbox.addEventListener('change', () => {
    state.context.changeAttentionSelection(state.selection.keys, checkbox.checked);
  });
  state.selection = { host, checkbox, labelText, keys: [], signature: null, details: null, individual: [] };
  entry.prepend(host);
}

function updateAttentionSelection(state, item) {
  const selection = state.selection;
  if (!selection) return;
  const events = (item.selectionEvents || []).filter(event => event?.key);
  const signature = JSON.stringify(events);
  if (signature !== selection.signature) {
    selection.signature = signature;
    selection.keys = events.map(event => event.key);
    selection.host.hidden = events.length === 0;
    setContent(selection.labelText, `選択 (${events.length}件)`);
    selection.individual = [];
    if (events.length > 1) {
      if (!selection.details) {
        selection.details = document.createElement('details');
        selection.details.className = 'series-attention-select-details';
        const summary = document.createElement('summary');
        summary.textContent = '個別に選択';
        selection.details.append(summary);
        selection.host.append(selection.details);
      }
      const details = selection.details;
      const summary = details.querySelector('summary');
      const labels = events.map(event => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        const description = document.createElement('span');
        description.textContent = `${text(event.fullTitle, text(event.title, '番組名未取得'))} · ${dateTime(event.start)}${event.channelName ? ` · ${event.channelName}` : ''}`;
        label.append(input, description);
        input.addEventListener('change', () => state.context.changeAttentionSelection([event.key], input.checked));
        selection.individual.push([event.key, input]);
        return label;
      });
      const options = document.createElement('div');
      options.className = 'series-attention-select-options';
      options.append(...labels);
      details.replaceChildren(summary, options);
    } else if (selection.details) {
      selection.details.remove();
      selection.details = null;
    }
  }
  syncAttentionSelection(state);
}

function createSeriesListEntry(cardMode, tab) {
  const entry = document.createElement(cardMode ? 'article' : 'div');
  entry.className = cardMode ? 'series-list-card-entry' : 'series-list-entry';
  if (tab === 'attention') entry.classList.add('is-attention');
  const link = document.createElement('a');
  link.className = cardMode ? 'series-list-card' : 'series-list-row';
  const state = { item: null, context: null, link, title: null, summary: null, menuButton: null, media: null, thumbnailUrl: undefined, selection: null };
  seriesListStates.set(entry, state);
  if (cardMode) {
    attachSeriesOperations(link, state);
    const media = document.createElement('div');
    media.className = 'series-list-card-media';
    const body = document.createElement('div');
    body.className = 'series-list-card-body';
    const primary = document.createElement('div');
    primary.className = 'series-list-card-primary';
    state.title = document.createElement('strong');
    state.summary = document.createElement('div');
    state.summary.className = 'series-list-card-summary';
    state.episodeSummary = document.createElement('span');
    const separator = document.createElement('span');
    separator.className = 'series-list-card-summary-separator';
    separator.textContent = ' · ';
    state.countSummary = document.createElement('span');
    state.summary.append(state.episodeSummary, separator, state.countSummary);
    primary.append(state.title);
    body.append(primary, state.summary);
    link.append(media, body);
    entry.append(link);
    state.media = media;
  } else {
    if (tab !== 'attention') attachSeriesOperations(link, state);
    const body = document.createElement('div');
    body.className = 'series-list-main';
    state.title = document.createElement('strong');
    state.summary = document.createElement('span');
    body.append(state.title, state.summary);
    link.append(body);
    entry.append(link);
  }
  if (tab === 'attention') appendAttentionSelection(entry, state);
  else appendSeriesMenuButton(entry, state);
  return entry;
}

function updateSeriesListEntry(entry, item, data, tab, context) {
  const state = seriesListStates.get(entry);
  state.item = item;
  state.context = context;
  const href = seriesHref(data, item, tab);
  if (state.link.getAttribute('href') !== href) state.link.setAttribute('href', href);
  const title = text(item.title, '作品名未取得');
  setContent(state.title, title);
  const year = tab === 'attention' ? '' : seriesYearMeta(item);
  if (state.media) {
    setContent(state.episodeSummary, [year, seriesTabSummary(item, tab)].filter(Boolean).join(' · '));
    const mp4 = mp4CountLabel(item.counts, ' · ');
    setContent(state.countSummary, `録画 ${item.counts.currentRecordings}件${item.counts.missingRecordings ? ` · 行方不明 ${item.counts.missingRecordings}件` : ''} · 予約 ${item.counts.reservations}件${mp4}`);
  } else setContent(state.summary, [year, seriesListMeta(item, tab)].filter(Boolean).join(' · '));
  if (state.menuButton) {
    state.menuButton.hidden = item.libraryOnly === true;
    const label = `${title}の操作`;
    state.menuButton.title = label;
    state.menuButton.setAttribute('aria-label', label);
  }
  if (tab === 'attention') updateAttentionSelection(state, item);
  if (!state.media) return;
  state.title.title = title;
  const thumbnail = item.representativeThumbnailUrl || null;
  if (thumbnail === state.thumbnailUrl) return;
  state.thumbnailUrl = thumbnail;
  if (!thumbnail) {
    state.media.classList.add('is-empty');
    state.media.textContent = '画像なし';
    return;
  }
  state.media.classList.remove('is-empty');
  const image = state.media.querySelector('img') || seriesThumbnail();
  image.loading = 'lazy';
  if (image.getAttribute('src') !== thumbnail) image.src = thumbnail;
  if (image.parentNode !== state.media) state.media.replaceChildren(image);
}

function seriesListKey(item, tab, index) {
  const id = tab === 'attention'
    ? item.id ?? item.firstEventKey ?? item.events?.[0]?.key
    : item.id ?? item.tid;
  return `${tab}:${id ?? `row-${index}`}`;
}

// Preserve the visible item when rows are inserted or removed above it.
function seriesScrollAnchor(host) {
  if (!host.isConnected) return null;
  const bounds = getPageScroll(host).getBoundingClientRect();
  const element = Array.from(host.children).find(row => {
    if (!row.dataset.seriesKey) return false;
    const rect = row.getBoundingClientRect();
    return rect.bottom > bounds.top && rect.top < bounds.bottom;
  });
  return element ? { host, element, key: element.dataset.seriesKey, top: element.getBoundingClientRect().top } : null;
}

function reconcileSeriesChildren(host, desired) {
  const wanted = new Set(desired);
  for (const child of Array.from(host.children)) if (!wanted.has(child)) child.remove();
  let cursor = host.firstChild;
  for (const child of desired) {
    if (child === cursor) cursor = cursor.nextSibling;
    else host.insertBefore(child, cursor);
  }
}

function keepSeriesAnchor(anchor) {
  if (!anchor) return;
  const element = anchor.element.isConnected ? anchor.element
    : Array.from(anchor.host.children).find(child => child.dataset.seriesKey === anchor.key);
  if (!element?.isConnected) return;
  scrollPageBy(getPageScroll(element), element.getBoundingClientRect().top - anchor.top);
}

function renderSeriesList(host, data, tab, search, viewMode = 'list', context = {}) {
  const rows = seriesRows(data, tab);
  const cardMode = viewMode === 'card' && tab !== 'attention';
  const mode = `${tab}:${cardMode ? 'card' : 'list'}`;
  if (host.dataset.seriesMode !== mode) {
    host.dataset.seriesMode = mode;
    host.replaceChildren();
  }
  host.className = cardMode ? 'series-card-grid' : 'series-list';
  if (!rows.length) {
    const dictionary = data.availability?.dictionaryStatus;
    const message = dictionary?.enabled && !dictionary.usable ? dictionary.message
      : search ? '検索条件に一致する項目はありません。'
        : tab === 'duplicates' ? '重複している録画はありません。' : '表示できる項目はありません。';
    let empty = host.querySelector('.series-empty');
    if (!empty) { empty = document.createElement('p'); empty.className = 'series-empty'; host.replaceChildren(empty); }
    setContent(empty, message);
    return;
  }
  const anchor = seriesScrollAnchor(host);
  const existing = new Map(Array.from(host.children).filter(entry => entry.dataset.seriesKey)
    .map(entry => [entry.dataset.seriesKey, entry]));
  const keysSeen = new Map();
  const entries = rows.map((item, index) => {
    const identity = seriesListKey(item, tab, index);
    const occurrence = keysSeen.get(identity) || 0;
    keysSeen.set(identity, occurrence + 1);
    const key = occurrence ? `${identity}:${occurrence}` : identity;
    const entry = existing.get(key) || createSeriesListEntry(cardMode, tab);
    entry.dataset.seriesKey = key;
    updateSeriesListEntry(entry, item, data, tab, context);
    return entry;
  });
  reconcileSeriesChildren(host, entries);
  keepSeriesAnchor(anchor);
}

const eventLogoUpdates = new WeakMap();

function seriesEventContext(event, context) {
  return context.eventIndex.get(event.key) || {
    eventKey: event.key, event, seriesId: context.seriesId || null,
    candidates: context.candidates || [], manual: event.resolution?.manual?.active === true
  };
}

// Episode boundaries are schedule-based estimates, not scene/chapter markers.
function episodePlaybackStart(context, recording) {
  const episodes = context?.episodes;
  const selected = context?.selectedEpisode;
  if (!context?.multipleEpisodeConfirmed || !context.episodeConfirmed ||
      !Array.isArray(episodes) || episodes.length < 2 || !episodes.includes(selected) ||
      !episodes.every((number, index) => Number.isSafeInteger(number) && number > 0 &&
        (index === 0 || number === episodes[index - 1] + 1)) ||
      recording.detailSource !== 'recorded' || Number(recording.operatorInterruptionCount) > 0) return 0;
  const start = Number(context.event?.start);
  const end = Number(context.event?.end);
  if (!(start > 0) || !Number.isFinite(end) || end <= start) return 0;
  const minutes = Math.floor((end - start) / 60000 / episodes.length);
  if (minutes < 1) return 0;
  const recordingStart = Number(recording.operatorRecordingStart);
  // Operator stamps the output setup, before piping TS. This corrects the
  // wall-clock offset approximately; it does not claim an exact first-PTS time.
  const offset = Number.isFinite(recordingStart) && recordingStart > 0 ? (start - recordingStart) / 1000 : 0;
  const seconds = (selected - episodes[0]) * minutes * 60 + offset;
  const recordingEnd = Number(recording.operatorRecordingEnd);
  const actual = Number(recording.operatorActualSeconds) ||
    (recordingStart > 0 && recordingEnd > recordingStart ? (recordingEnd - recordingStart) / 1000 : 0);
  const limits = [Number(recording.recordedDurationSeconds), actual].filter(value => Number.isFinite(value) && value > 0);
  return Number.isFinite(seconds) && seconds > 0 && limits.every(limit => seconds < limit) ? seconds : 0;
}

function eventRecordingStatuses(event, jobs) {
  const unique = new Map();
  const recordings = event.recordings || [];
  for (const recording of recordings) {
    const id = String(recording.recordedId);
    const auto = jobs?.autoTsEnabled ? { ...getAutoTsStatus(), enabled: true } : null;
    for (const status of seriesRecordingStatuses(recording, jobs?.tasks.get(id), auto, jobs?.sourceMissing.has(id))) {
      if (recordings.length > 1 && recording.recordedId) {
        unique.set(`${id}:${status.key}`, { ...status, label: `${status.label} (#${id})` });
      } else unique.set(status.key, status);
    }
  }
  return Array.from(unique.values());
}

function eventStates(event, seriesContext) {
  const states = [];
  if (event.reservation) states.push(event.reservation.status === 'skipped' ? 'スキップ' : '予約');
  for (const label of new Set((event.recordings || []).map(recording => recording.storageAway ? '行方不明' : text(recording.statusLabel)).filter(Boolean))) {
    states.push(label);
  }
  if (seriesContext.manual) states.push('手動補正');
  return states.length ? states : ['履歴'];
}

function eventTooltip(event, seriesContext, statuses) {
  return [
    text(event.channel?.name, '放送局名未取得'),
    dateTime(event.start),
    eventStates(event, seriesContext).join(' · '),
    ...statuses.map(status => status.description === status.label ? status.label : `${status.label}: ${status.description}`)
  ].join('\n');
}

// Missing by the ledger, or on a disk that is unplugged.
const fileAway = file => Boolean(file.fileMissing || file.storageAway);

// 0: a file to watch, 1: missing (行方不明), 2: deleted. Watchable ones come first in a row.
function eventFileRank(event) {
  const recordings = event.recordings || [];
  if (!recordings.length || recordings.some(recording => !recording.deleted && !fileAway(recording))) return 0;
  return recordings.some(recording => !recording.deleted) ? 1 : 2;
}

function logoIndicator(icon) {
  const indicator = document.createElement('span');
  indicator.className = 'series-recording-warning';
  indicator.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#icon-${icon}"></use></svg>`;
  return indicator;
}

// A logo opens its detail on a click, and its menu (targetOf() gives { menu, item }) on a right
// click. On phones a tap opens the menu, as the … button of a list row does.
function bindLogoActions(button, openDetail, targetOf) {
  bindContextMenu(button, () => targetOf());
  button.addEventListener('click', () => {
    if (!window.matchMedia(MOBILE_QUERY).matches) return openDetail();
    const rect = button.getBoundingClientRect();
    button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom }));
  });
}

function appendEventLogo(host, event, context, options = {}) {
  const seriesContext = seriesEventContext(event, context);
  const wrapper = document.createElement('span');
  wrapper.className = 'series-event-logo-entry';
  wrapper.dataset.seriesEventKey = event.key;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'series-recording-logo';
  const mobile = window.matchMedia(MOBILE_QUERY).matches;
  if (mobile) button.setAttribute('aria-haspopup', 'menu');
  const logo = createChannelLogo({
    name: event.channel?.name,
    fallbackText: event.channel?.name,
    url: event.channel?.logoUrl
  }, { variant: 'thumbnail' });
  logo.element.removeAttribute('title');
  const showsRecording = options.kind === 'recording' || !options.kind && !event.reservation;
  const fileRank = showsRecording ? eventFileRank(event) : 0;
  const missing = fileRank === 1;
  const indicator = logoIndicator(missing ? 'help' : 'alert');
  button.append(logo.element, indicator);
  // Listed at every episode it holds, so it says that it is more than this one.
  const multiEpisodes = options.kind === 'recording' ? multiEpisodeLabel(event, options.episode) : '';
  if (multiEpisodes) {
    const mark = document.createElement('span');
    mark.className = 'series-multi-mark';
    mark.textContent = '複数話';
    button.append(mark);
  }
  let previousTooltip;
  const update = () => {
    const statuses = eventRecordingStatuses(event, context.getRecordingJobs?.());
    const tooltip = [eventTooltip(event, seriesContext, statuses), multiEpisodes].filter(Boolean).join('\n');
    if (tooltip === previousTooltip) return;
    previousTooltip = tooltip;
    if (!missing) {
      // Beside a recording to watch, a missing one leaves the mark to it.
      const watchable = fileRank === 0 && event.recordings?.some(fileAway)
        ? eventRecordingStatuses({ ...event, recordings: event.recordings.filter(recording => !recording.deleted && !fileAway(recording)) },
          context.getRecordingJobs?.()) : statuses;
      const tone = seriesRecordingIndicator(watchable);
      indicator.hidden = tone === null;
      indicator.classList.toggle('is-muted', tone === 'muted' || tone === 'pending');
      indicator.querySelector('use').setAttribute('href', `#icon-${tone === 'pending' ? 'clock' : 'alert'}`);
    }
    button.setAttribute('aria-label', `${tooltip.replaceAll('\n', '、')}。${mobile ? '操作メニュー' : '詳細を表示'}`);
    setProgramHover(button, programHoverInfo(event, {
      channelLogoUrl: event.channel?.logoUrl,
      statuses: [...eventStates(event, seriesContext), ...(multiEpisodes ? [multiEpisodes] : []), ...statuses],
      statusTones: true
    }), { refresh: true });
  };
  eventLogoUpdates.set(button, update);
  update();
  if (options.kind === 'skipped') button.classList.add('is-skipped');
  if (fileRank) button.classList.add(missing ? 'is-missing' : 'is-deleted');
  const menuContext = () => ({ ...(context.eventIndex?.get(event.key) || seriesEventContext(event, context)),
    selectedEpisode: options.selectedEpisode ?? null });
  bindLogoActions(button, () => context.openDetail(context.eventIndex?.get(event.key) || seriesEventContext(event, context)),
    () => context.eventMenuTarget(menuContext(), options.kind));
  wrapper.append(button);
  if (context.selectedEventKey === event.key) wrapper.classList.add('is-selected');
  host.append(wrapper);
  return wrapper;
}

// "複数話（第1〜12話）" for a broadcast whose recording holds more episodes than the one shown.
function multiEpisodeLabel(event, episode) {
  const ranges = new Set((event.recordings || []).map(recording => episode?.multiEpisodes?.[recording.recordedId]).filter(Boolean));
  return [...ranges].map(range => `複数話（第${range}話）`).join('、');
}

function eventTimeLabel(event) {
  return `${dateTime(event.start)} · ${text(event.channel?.name, '局名未取得')}`;
}

function appendOverflowEvent(host, event, context, kind, selectedEpisode, episode) {
  const row = document.createElement('div');
  row.className = 'series-event-overflow-row';
  appendEventLogo(row, event, context, { kind, selectedEpisode, episode });
  const label = document.createElement('span');
  label.textContent = eventTimeLabel(event);
  row.append(label);
  host.append(row);
}

// One row of logos: the first three in line, the rest behind "+N" so the row never wraps.
function appendLogoRow(host, { className, label, count, items, appendLogo, appendOverflow }) {
  if (!items.length) return;
  const row = document.createElement('div');
  row.className = className;
  const heading = document.createElement('span');
  heading.className = 'series-event-row-label';
  heading.textContent = `${label} ${count}件`;
  const logos = document.createElement('div');
  logos.className = 'series-recording-logos';
  const limit = 3;
  items.slice(0, limit).forEach(item => appendLogo(logos, item));
  const omitted = items.slice(limit);
  if (omitted.length) {
    const overflow = document.createElement('details');
    overflow.className = 'series-event-overflow';
    const summary = document.createElement('summary');
    summary.className = 'series-recording-more';
    summary.textContent = `+${omitted.length}`;
    summary.setAttribute('aria-label', `${label}の残り${omitted.length}件を表示`);
    const panel = document.createElement('div');
    panel.className = 'series-event-overflow-panel';
    omitted.forEach(item => appendOverflow(panel, item));
    overflow.append(summary, panel);
    logos.append(overflow);
  }
  row.append(heading, logos);
  host.append(row);
}

const recordingSize = recording => Number(recording.savedTsAnalysis?.file?.size) || 0;

// Every recording of an episode in full, to select the ones to delete. The logo keeps its usual menu.
function appendSelectableRows(host, events, context, episode) {
  for (const event of events) {
    const recordings = event.recordings.filter(recording => recording.current && !recording.deleted && !recording.fileMissing);
    for (const recording of recordings) {
      const row = document.createElement('div');
      row.className = 'series-duplicate-row';
      appendEventLogo(row, event, context, { kind: 'recording', selectedEpisode: episode.number, episode });
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.dataset.duplicateRecording = recording.recordedId;
      check.checked = context.recordingSelection.has(recording.recordedId);
      // The file cannot be reached to delete it.
      check.disabled = recording.storageAway === true;
      if (check.disabled) label.title = STORAGE_AWAY_TEXT;
      check.addEventListener('change', () => context.selectRecording(recording.recordedId, check.checked));
      const description = document.createElement('span');
      const size = recordingSize(recording);
      description.textContent = [eventTimeLabel(event), recordings.length > 1 ? `#${recording.recordedId}` : '',
        size ? fileSizeLabel(size) : ''].filter(Boolean).join(' · ');
      const range = episode.multiEpisodes?.[recording.recordedId];
      if (range) {
        const note = document.createElement('strong');
        note.className = 'series-duplicate-note';
        note.textContent = `複数話（第${range}話）`;
        description.append(note);
      }
      label.append(check, description);
      row.append(label);
      host.append(row);
    }
  }
}

function appendEventRow(host, label, count, events, context, kind, selectedEpisode = null, episode = null) {
  appendLogoRow(host, {
    className: `series-event-row is-${kind}`, label, count, items: events,
    appendLogo: (logos, event) => appendEventLogo(logos, event, context, { kind, selectedEpisode, episode }),
    appendOverflow: (panel, event) => appendOverflowEvent(panel, event, context, kind, selectedEpisode, episode)
  });
}

function recordingEventOrder(left, right) {
  return eventFileRank(left) - eventFileRank(right) || Number(right.start || 0) - Number(left.start || 0);
}

function seriesThumbnail() {
  const image = document.createElement('img');
  image.alt = '';
  image.decoding = 'async';
  image.addEventListener('error', () => {
    const host = image.parentElement;
    if (!host) return;
    host.classList.add('is-empty');
    host.textContent = '画像なし';
  });
  return image;
}

function createEpisodeCard(episode, context) {
  const card = document.createElement('article');
  card.className = 'series-episode-card';
  if (context.focusEpisode && episode.confirmed && episode.events.some(event => event.key === context.selectedEventKey)) {
    card.classList.add('is-targeted');
  }
  const media = document.createElement('div');
  media.className = 'series-episode-media';
  if (episode.thumbnailUrl) {
    const image = seriesThumbnail();
    image.loading = 'lazy';
    image.src = episode.thumbnailUrl;
    media.append(image);
  } else {
    media.textContent = '画像なし';
    media.classList.add('is-empty');
  }
  const body = document.createElement('div');
  body.className = 'series-episode-body';
  const heading = document.createElement('strong');
  heading.textContent = episode.label;
  if (episode.multiOnly) {
    const only = document.createElement('span');
    only.className = 'badge series-multi-only';
    only.textContent = '複数話の録画のみ';
    only.title = 'この話だけの録画はありません。複数話の録画を消すと、この話も失われます。';
    heading.append(only);
  }
  const subtitle = document.createElement('span');
  subtitle.className = 'series-episode-subtitle';
  const displaySubtitle = text(episode.displaySubtitle, text(episode.dictionaryDetails?.subtitleCandidate?.value));
  if (episode.virtual) {
    const subtitleText = document.createElement('span');
    subtitleText.className = 'series-episode-subtitle-text';
    subtitleText.textContent = displaySubtitle;
    const absence = document.createElement('span');
    absence.className = 'series-episode-absence';
    absence.textContent = episode.splitMp4 ? 'MP4あり（分割・話数未確定）' : '録画・予約の記録なし';
    subtitle.append(subtitleText);
    if (!episode.libraryFiles?.length) subtitle.append(absence);
  } else {
    subtitle.textContent = displaySubtitle || (episode.confirmed ? '副題未取得' : episode.status || '判定保留');
  }
  body.append(heading, subtitle);
  const skippedEvents = (episode.skippedEvents || []).slice().sort((left, right) => Number(left.start || 0) - Number(right.start || 0));
  if (!episode.virtual || skippedEvents.length) {
    const eventRows = document.createElement('div');
    eventRows.className = 'series-event-rows';
    const recordingEvents = episode.events.filter(event => event.recordings?.length)
      .sort(recordingEventOrder);
    const reservationEvents = episode.events.filter(event => event.reservation !== null)
      .sort((left, right) => Number(left.start || 0) - Number(right.start || 0));
    // Counted like the series heading: recordings whose file still exists. Deleted ones keep their faded logos.
    const currentRecordings = episode.recordings.filter(recording => !recording.deleted && !recording.fileMissing).length;
    if (context.selecting) appendSelectableRows(eventRows, recordingEvents, context, episode);
    else appendEventRow(eventRows, '録画', currentRecordings, recordingEvents, context, 'recording', episode.confirmed ? episode.number : null, episode);
    appendEventRow(eventRows, '予約', episode.reservations.length, reservationEvents, context, 'reservation');
    // Shown only with the header's "skipped" option; the menu offers to cancel the skip.
    appendEventRow(eventRows, 'スキップ', skippedEvents.length, skippedEvents, context, 'skipped');
    if (eventRows.childElementCount) body.append(eventRows);
  }
  // TS actions already live on the recording history logos.
  const mp4Files = (episode.libraryFiles?.filter(file => file.kind === 'mp4') || [])
    .sort((left, right) => fileAway(left) - fileAway(right));
  if (mp4Files.length) {
    const title = [context.seriesTitle, episode.label].filter(Boolean).join(' ');
    const appendMp4Logo = (logos, file) => {
      const entry = document.createElement('span');
      entry.className = 'series-event-logo-entry';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'series-recording-logo';
      const mobile = window.matchMedia(MOBILE_QUERY).matches;
      if (mobile) button.setAttribute('aria-haspopup', 'menu');
      button.title = file.name;
      button.setAttribute('aria-label', `${title} MP4 ${file.name}。${mobile ? '操作メニュー' : '詳細を表示'}`);
      const logo = createChannelLogo({ name: 'MP4', fallbackText: 'MP4', badge: true }, { variant: 'thumbnail' });
      logo.element.removeAttribute('title');
      button.append(logo.element);
      if (fileAway(file)) {
        button.classList.add('is-missing');
        button.append(logoIndicator('help'));
        button.title = `${file.name}\n行方不明: ${file.storageAway ? STORAGE_AWAY_TEXT : 'ファイルが見つかりません。'}`;
        button.setAttribute('aria-label', `${title} MP4 ${file.name}、行方不明。${mobile ? '操作メニュー' : '詳細を表示'}`);
      }
      const item = () => ({ file, title, series: context.candidates[0], episode: episode.number,
        subtitle: episode.displaySubtitle, manualGeneration: context.manualGeneration, card });
      bindLogoActions(button, () => context.openMp4Detail(item()), () => ({ menu: context.mp4Menu, item: item() }));
      if (file.id === context.selectedMp4) {
        card.classList.add('is-targeted');
        entry.classList.add('is-selected');
      }
      entry.append(button);
      logos.append(entry);
    };
    appendLogoRow(body, {
      className: 'series-event-row is-mp4', label: 'MP4', count: mp4Files.filter(file => !file.fileMissing).length, items: mp4Files,
      appendLogo: appendMp4Logo,
      appendOverflow: (panel, file) => {
        const row = document.createElement('div');
        row.className = 'series-event-overflow-row';
        appendMp4Logo(row, file);
        const name = document.createElement('span');
        name.textContent = file.name;
        row.append(name);
        panel.append(row);
      }
    });
  }
  if (episode.virtual && !episode.libraryFiles?.length) card.classList.add('is-virtual');
  card.append(media, body);
  return card;
}

function episodeKey(episode, index) {
  return String(episode.id ?? episode.key ?? episode.number ?? episode.label ?? `row-${index}`);
}

function seriesContentSignature(item) {
  // Server generation changes are not themselves visible changes. Event actions
  // resolve their fresh context at click time instead of retaining old tokens.
  return JSON.stringify(item, (key, value) => key === 'generation' ? undefined : value);
}

// Skipped reservations join their episode's card by number. An episode whose every broadcast
// is skipped has no card of its own, so it gets one; so do skips without a known episode.
function seriesEpisodesWithSkipped(series) {
  const skipped = series.skippedReservations || [];
  if (!skipped.length) return series.episodes;
  const byNumber = new Map();
  for (const { episodes, event } of skipped) {
    for (const number of episodes.length ? episodes : [null]) byNumber.set(number, [...(byNumber.get(number) || []), event]);
  }
  const result = series.episodes.map(episode => {
    const events = episode.confirmed && byNumber.get(episode.number);
    if (!events) return episode;
    byNumber.delete(episode.number);
    return { ...episode, skippedEvents: events };
  });
  for (const [number, events] of byNumber) {
    result.push({ key: 'skipped:' + (number ?? 'unknown'), number, confirmed: number !== null, virtual: true,
      label: number === null ? '話数未判定' : `第${number}話`, displaySubtitle: '', events: [], recordings: [], reservations: [],
      libraryFiles: [], skippedEvents: events });
  }
  return result.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));
}

function renderSeriesDetail(host, series, tab, context) {
  let columns = readPreference(COLUMNS_KEY, ['auto', '3', '4', '5', '6'], 'auto');
  let mobileColumns = readPreference(MOBILE_COLUMNS_KEY, ['1', '2'], '2');
  let currentSeries = series;
  const eventContext = { ...context, seriesId: series.id, seriesTitle: series.title, candidates: [{ id: series.id, tid: series.tid, title: series.title }] };
  const episodeCards = new Map();
  // Episodes listed as duplicates stay until the page is left, to check the recording that remains.
  const listedDuplicates = new Set();
  // The duplicates can always be selected; elsewhere the button turns the logos into rows to select.
  let selecting = false;
  const recordingSelection = new Set();
  let deletingSelection = false;
  let selectionFailures = 0;
  const removedRecordings = new Set();
  const selectionBar = document.createElement('div');
  selectionBar.className = 'series-duplicate-bar';
  const selectionStatus = document.createElement('span');
  selectionStatus.setAttribute('role', 'status');
  const clearSelection = document.createElement('button');
  clearSelection.type = 'button';
  clearSelection.className = 'button';
  clearSelection.textContent = '選択を解除';
  const deleteSelection = document.createElement('button');
  deleteSelection.type = 'button';
  deleteSelection.className = 'button is-danger';
  deleteSelection.textContent = '選択した録画を削除…';
  selectionBar.append(selectionStatus, clearSelection, deleteSelection);
  // The selected recordings still there, each once though it may be listed at several episodes.
  function selectedRecordings() {
    const found = new Map();
    for (const episode of currentSeries.episodes) for (const event of episode.events || []) for (const recording of event.recordings || []) {
      if (!recordingSelection.has(recording.recordedId) || !recording.current || recording.deleted || fileAway(recording) || removedRecordings.has(recording.recordedId)) continue;
      const known = found.get(recording.recordedId);
      if (known) known.episodes.push(episode.number);
      else found.set(recording.recordedId, { event, recording, episodes: [episode.number], label: episode.label });
    }
    return [...found.values()];
  }
  function updateSelectionBar() {
    const selected = selectedRecordings();
    selectionBar.hidden = !deletingSelection && (!eventContext.selecting || !selected.length);
    for (const check of grid.querySelectorAll('[data-duplicate-recording]')) {
      const id = check.dataset.duplicateRecording;
      check.checked = recordingSelection.has(id);
      if (removedRecordings.has(id)) check.disabled = true;
      check.closest('.series-duplicate-row').classList.toggle('is-removed', removedRecordings.has(id));
    }
    clearSelection.disabled = deleteSelection.disabled = deletingSelection;
    if (deletingSelection) return;
    const size = selected.reduce((total, { recording }) => total + recordingSize(recording), 0);
    selectionStatus.textContent = [`${selected.length}件を選択中`, size ? fileSizeLabel(size) : '',
      selectionFailures ? `${selectionFailures}件は削除できませんでした` : ''].filter(Boolean).join(' · ');
  }
  clearSelection.addEventListener('click', () => { recordingSelection.clear(); updateSelectionBar(); });
  deleteSelection.addEventListener('click', async () => {
    const targets = selectedRecordings().map(({ event, recording, episodes, label }) => ({ recordedId: recording.recordedId,
      title: text(event.fullTitle, event.title), label: `${episodes.every(Number.isFinite) ? `第${episodeRanges(episodes)}話` : label} ${eventTimeLabel(event)}` }));
    if (!targets.length || deletingSelection) return;
    deletingSelection = true;
    selectionFailures = 0;
    try {
      const removed = await deleteRecordings(currentSeries, targets, job => {
        job.removed.forEach(id => removedRecordings.add(id));
        selectionStatus.textContent = `${job.waiting ? 'ほかの処理が終わるのを待っています…' : '削除しています…'} ${job.removed.length + job.failed.length} / ${job.total}件`;
        updateSelectionBar();
      });
      // Those that failed stay selected.
      removed?.forEach(id => recordingSelection.delete(id));
      if (removed) selectionFailures = targets.length - removed.size;
    } finally {
      deletingSelection = false;
      updateSelectionBar();
    }
  });
  host.replaceChildren();
  const back = link(`#series?tab=${tab}`, '← 一覧へ戻る', 'series-back-link');
  const header = document.createElement('section');
  header.className = 'panel series-detail-header';
  const image = document.createElement('div');
  image.className = 'series-representative-image';
  const info = document.createElement('div');
  info.className = 'series-detail-info';
  const titleLine = document.createElement('div');
  titleLine.className = 'series-detail-title';
  const heading = document.createElement('h2');
  const hiddenBadge = document.createElement('span');
  hiddenBadge.className = 'badge series-hidden-badge';
  hiddenBadge.textContent = '非表示中';
  titleLine.append(heading);
  const tid = document.createElement('p');
  tid.className = 'series-detail-tid';
  const counts = document.createElement('div');
  counts.className = 'series-detail-counts';
  const meta = document.createElement('div');
  meta.className = 'series-detail-meta';
  meta.append(tid, counts);
  const description = document.createElement('p');
  description.className = 'series-detail-description';
  info.append(titleLine, meta);
  header.append(image, info);

  const columnSelect = document.createElement('select');
  columnSelect.className = 'series-header-desktop-setting';
  columnSelect.setAttribute('aria-label', '列数');
  for (const value of ['auto', '3', '4', '5', '6']) columnSelect.add(new Option(value === 'auto' ? '列数: 自動' : `列数: ${value}列`, value));
  columnSelect.value = columns;
  const mobileColumnSelect = document.createElement('select');
  mobileColumnSelect.className = 'series-header-mobile-columns';
  mobileColumnSelect.setAttribute('aria-label', 'スマホのエピソード表示');
  mobileColumnSelect.add(new Option('表示: 2列', '2'));
  mobileColumnSelect.add(new Option('表示: 1列', '1'));
  mobileColumnSelect.value = mobileColumns;
  const skippedSelect = document.createElement('select');
  skippedSelect.className = 'series-header-desktop-setting';
  skippedSelect.setAttribute('aria-label', 'スキップした予約');
  skippedSelect.add(new Option('スキップ: 非表示', 'hide'));
  skippedSelect.add(new Option('スキップ: 表示', 'show'));
  skippedSelect.value = readPreference(SKIPPED_KEY, ['hide', 'show'], 'hide');
  skippedSelect.addEventListener('change', () => {
    writePreference(SKIPPED_KEY, skippedSelect.value);
    eventContext.reloadSkipped?.();
  });
  const renameButton = document.createElement('button');
  renameButton.type = 'button';
  renameButton.className = 'button series-data-button button-with-spinner';
  renameButton.textContent = 'ファイル名整理';
  renameButton.addEventListener('click', () => openSeriesRenameDialog(currentSeries, renameButton));
  const gatherButton = document.createElement('button');
  gatherButton.type = 'button';
  gatherButton.className = 'button series-data-button';
  gatherButton.textContent = 'フォルダをまとめる';
  gatherButton.addEventListener('click', () => openSeriesGatherDialog(currentSeries, gatherButton));
  const hiddenButton = document.createElement('button');
  hiddenButton.type = 'button';
  hiddenButton.className = 'button series-data-button';
  hiddenButton.addEventListener('click', () => eventContext.setHidden(currentSeries.tid, !currentSeries.hidden));
  const selectButton = document.createElement('button');
  selectButton.type = 'button';
  selectButton.className = 'button series-data-button';
  selectButton.addEventListener('click', () => {
    selecting = !selecting;
    recordingSelection.clear();
    selectionFailures = 0;
    updateHeader();
    const anchor = seriesScrollAnchor(grid);
    episodeCards.clear();
    renderGrid(false, anchor);
  });
  const grid = document.createElement('section');
  grid.className = 'panel series-episode-grid';

  function updateHeader() {
    setContent(heading, currentSeries.title);
    if (currentSeries.hidden === true) {
      if (!hiddenBadge.isConnected) titleLine.append(hiddenBadge);
    } else hiddenBadge.remove();
    setContent(tid, seriesSourceMeta(currentSeries));
    const labels = [
      `録画 ${currentSeries.counts.currentRecordings}件`,
      `予約 ${currentSeries.counts.reservations}件`
    ];
    const mp4 = mp4CountLabel(currentSeries.counts);
    if (mp4) labels.push(mp4);
    if (counts.dataset.values !== JSON.stringify(labels)) {
      counts.dataset.values = JSON.stringify(labels);
      counts.replaceChildren(...labels.map(label => {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = label;
        return badge;
      }));
    }
    if (currentSeries.description) {
      setContent(description, currentSeries.description);
      if (!description.isConnected) info.append(description);
    } else description.remove();
    const thumbnail = currentSeries.representativeThumbnailUrl || null;
    if (image.dataset.thumbnail !== (thumbnail || '')) {
      image.dataset.thumbnail = thumbnail || '';
      if (thumbnail) {
        const preview = seriesThumbnail();
        preview.src = thumbnail;
        image.classList.remove('is-empty');
        image.replaceChildren(preview);
      } else image.textContent = '画像なし';
    }
    hiddenButton.textContent = currentSeries.hidden ? 'シリーズを再表示' : 'シリーズを非表示';
    hiddenButton.hidden = currentSeries.libraryOnly || !Number.isInteger(Number(currentSeries.tid)) || Number(currentSeries.tid) <= 0;
    renameButton.hidden = gatherButton.hidden = currentSeries.counts.currentRecordings === 0;
    selectButton.textContent = selecting ? '選択を終わる' : '録画を選択';
    selectButton.setAttribute('aria-pressed', String(selecting));
    selectButton.hidden = !selecting && currentSeries.counts.currentRecordings === 0;
  }

  function renderGrid(firstRender = false, previousAnchor = null) {
    eventContext.selecting = eventContext.duplicatesOnly || selecting;
    // Rows spell out every recording, so their cards keep their own width.
    grid.classList.toggle('is-duplicates', eventContext.selecting);
    Object.assign(eventContext, { recordingSelection, selectRecording(id, selected) {
      selectionFailures = 0;
      if (selected) recordingSelection.add(id);
      else recordingSelection.delete(id);
      updateSelectionBar();
    } });
    if (!eventContext.selecting) {
      grid.dataset.columns = columns;
      grid.dataset.mobileColumns = mobileColumns;
    } else {
      delete grid.dataset.columns;
      delete grid.dataset.mobileColumns;
    }
    const anchor = firstRender ? null : previousAnchor || seriesScrollAnchor(grid);
    const nextCards = new Map();
    const keysSeen = new Map();
    const marked = { ...currentSeries, episodes: markMultiEpisodes(currentSeries) };
    let episodes = seriesEpisodesWithSkipped(marked);
    let noDuplicates = false;
    if (eventContext.duplicatesOnly) {
      duplicateEpisodes(marked.episodes).forEach(episode => listedDuplicates.add(episode.key));
      // A work without duplicates shows its episodes as usual, below a note.
      noDuplicates = !listedDuplicates.size;
      if (!noDuplicates) episodes = marked.episodes.filter(episode => listedDuplicates.has(episode.key));
    }
    const cards = episodes.map((episode, index) => {
      const identity = episodeKey(episode, index);
      const occurrence = keysSeen.get(identity) || 0;
      keysSeen.set(identity, occurrence + 1);
      const key = occurrence ? `${identity}:${occurrence}` : identity;
      const signature = seriesContentSignature(episode);
      const old = episodeCards.get(key);
      let card;
      if (old && old.signature === signature) card = old.card;
      else {
        card = createEpisodeCard(episode, eventContext);
        if (old) {
          eventContext.closeHover?.();
          const prior = old.card.querySelectorAll('details.series-event-overflow');
          const next = card.querySelectorAll('details.series-event-overflow');
          prior.forEach((detail, i) => { if (next[i]) next[i].open = detail.open; });
        }
      }
      card.dataset.seriesKey = key;
      nextCards.set(key, { card, signature });
      return card;
    });
    if (noDuplicates) {
      const empty = document.createElement('p');
      empty.className = 'series-no-duplicates';
      empty.textContent = '重複している録画はありません。';
      cards.unshift(empty);
    }
    reconcileSeriesChildren(grid, cards);
    episodeCards.clear();
    nextCards.forEach((value, key) => episodeCards.set(key, value));
    updateSelectionBar();
    keepSeriesAnchor(anchor);
    if (firstRender) {
      const targetEpisode = grid.querySelector('.series-episode-card.is-targeted');
      const selectedEvent = grid.querySelector('.series-event-logo-entry.is-selected');
      if (targetEpisode) window.requestAnimationFrame(() => targetEpisode.scrollIntoView({ block: 'center' }));
      else if (selectedEvent) window.requestAnimationFrame(() => selectedEvent.scrollIntoView({ block: 'nearest' }));
    }
  }

  columnSelect.addEventListener('change', () => {
    columns = columnSelect.value;
    writePreference(COLUMNS_KEY, columns);
    if (!eventContext.selecting) grid.dataset.columns = columns;
  });
  mobileColumnSelect.addEventListener('change', () => {
    mobileColumns = mobileColumnSelect.value;
    writePreference(MOBILE_COLUMNS_KEY, mobileColumns);
    if (!eventContext.selecting) grid.dataset.mobileColumns = mobileColumns;
  });
  updateHeader();
  renderGrid(true);
  host.append(back, header, grid, selectionBar);
  return {
    root: grid, seriesId: series.id, columnSelect, mobileColumnSelect, skippedSelect, selectButton, renameButton, gatherButton, hiddenButton,
    update(nextSeries, nextContext) {
      const anchor = seriesScrollAnchor(grid);
      currentSeries = nextSeries;
      Object.assign(eventContext, nextContext, {
        seriesId: nextSeries.id, seriesTitle: nextSeries.title, candidates: [{ id: nextSeries.id, tid: nextSeries.tid, title: nextSeries.title }]
      });
      updateHeader();
      renderGrid(false, anchor);
    }
  };
}

function renderAttentionDetail(host, group, context) {
  let currentGroup = group;
  const eventContext = { ...context, candidates: group.candidates || [] };
  const eventCards = new Map();
  host.replaceChildren();
  const back = link('#series?tab=attention', '← 要確認一覧へ戻る', 'series-back-link');
  const header = document.createElement('section');
  header.className = 'panel series-attention-detail';
  const heading = document.createElement('h2');
  const description = document.createElement('p');
  const candidates = document.createElement('p');
  candidates.className = 'series-attention-candidates';
  const actions = document.createElement('div');
  actions.className = 'series-attention-actions';
  const bulk = document.createElement('button');
  bulk.type = 'button';
  bulk.className = 'button primary';
  bulk.textContent = 'まとめて紐づけ';
  bulk.addEventListener('click', () => eventContext.openBulk(currentGroup));
  actions.append(bulk);
  header.append(heading, description, candidates, actions);
  const list = document.createElement('section');
  list.className = 'series-attention-events';
  host.append(back, header, list);

  function update(nextGroup, nextContext) {
    const anchor = seriesScrollAnchor(list);
    currentGroup = nextGroup;
    Object.assign(eventContext, nextContext, { candidates: nextGroup.candidates || [] });
    setContent(heading, nextGroup.title);
    setContent(description, `${nextGroup.label} · ${nextGroup.events.length}件${nextGroup.progLookupLabel ? ` · ${nextGroup.progLookupLabel}` : ''}`);
    setContent(candidates, nextGroup.candidates?.length
      ? `紐づけ候補: ${nextGroup.candidates.map(item => `${item.title} (${dramaSeriesMeta(item) || 'TID ' + item.tid})`).join(' / ')}`
      : '既存候補なし。作品辞書検索から指定できます。');
    const nextCards = new Map();
    const cards = nextGroup.events.map((event, index) => {
      const key = String(event.key ?? `row-${index}`);
      const signature = seriesContentSignature(event);
      const old = eventCards.get(key);
      let card;
      if (old && old.signature === signature) card = old.card;
      else {
        if (old) eventContext.closeHover?.();
        card = document.createElement('article');
        card.className = 'panel series-attention-event';
        const title = document.createElement('strong');
        title.textContent = text(event.fullTitle, event.title || 'タイトル未取得');
        const meta = document.createElement('span');
        meta.textContent = `${dateTime(event.start)} · ${text(event.channel?.name, '局名未取得')}`;
        const subtitle = document.createElement('span');
        subtitle.textContent = event.subTitle ? `副題: ${event.subTitle}` : '副題なし';
        card.append(title, meta, subtitle);
        const logoHost = document.createElement('div');
        logoHost.className = 'series-recording-logos';
        appendEventLogo(logoHost, event, eventContext,
          { kind: event.recordings?.length ? 'recording' : event.reservation ? 'reservation' : undefined });
        card.append(logoHost);
      }
      card.dataset.seriesKey = key;
      nextCards.set(key, { card, signature });
      return card;
    });
    reconcileSeriesChildren(list, cards);
    eventCards.clear();
    nextCards.forEach((value, key) => eventCards.set(key, value));
    keepSeriesAnchor(anchor);
  }
  update(group, context);
  return { root: list, groupId: group.id, update };
}

export function renderSeriesPage(rootContainer, query = new URLSearchParams(), options = {}) {
  const scroller = getPageScroll(rootContainer);
  const container = document.createElement('div');
  rootContainer.replaceChildren(container);
  let registryView = null, registryVisible = false, seriesScroll = 0, registryScroll = 0;
  const controller = new AbortController();
  const setHeaderActions = typeof options.setHeaderActions === 'function' ? options.setHeaderActions : () => {};
  let tab = TABS.has(query.get('tab')) ? query.get('tab') : 'all';
  let viewMode = window.matchMedia(MOBILE_QUERY).matches ? 'card' : readPreference(VIEW_KEY, ['list', 'card'], 'list');
  let searchValue = query.get('search') || '';
  const selectedId = query.get('id');
  const eventKey = query.get('event');
  const focusEpisode = eventKey !== null && query.get('focus') === 'episode';
  let sequence = 0;
  let refreshTimer = null;
  let recordingJobs = null;
  let recordingJobsRead = null;
  let dataDialog = null;
  let hiddenDialog = null;
  let headerActions = null;
  let headerControls = null;
  const compactHeader = headerCompactMedia(1440);
  const syncCompactHeader = () => { if (headerControls) headerControls.open = !compactHeader.matches; };
  compactHeader.addEventListener('change', syncCompactHeader);
  let availabilityKey = null;
  let renderedGeneration = null;
  let renderedResults;
  let thumbnailRefreshPending = false;
  let loading = false;
  let refreshQueued = false;
  let listData = null;
  let renderedQuery = null;
  let searchTimer = null;
  let overviewView = null;
  let detailView = null;
  let attentionView = null;
  let autoLoader = null;
  let loadError = '';
  let visibleCount = 25;
  const selectedAttentionEvents = new Set();
  let headGaps = readPreference(HEAD_GAPS_KEY, ['ignore', 'include'], 'ignore');
  let completeFilter = 'complete';
  const listFilter = () => tab === 'gaps' && headGaps === 'ignore' ? 'gaps-inner' : tab === 'complete' ? completeFilter : tab;
  const listKey = () => JSON.stringify([listFilter(), viewMode, searchValue]);
  function reloadList(delay = 0) {
    renderedQuery = null;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => scheduleRefresh(0), delay);
  }
  container.className = 'series-page';
  container.innerHTML = '<section class="panel series-loading"><p>シリーズ情報を生成しています…</p></section>';
  const programHover = createProgramHover(container);

  function afterCorrection(key) {
    const nextHash = `#series?tab=${tab}&event=${encodeURIComponent(key)}`;
    if (window.location.hash === nextHash) scheduleRefresh(0);
    else window.location.hash = nextHash;
  }

  function openDetail(context) {
    detailRequest++;
    openProgramDetailDialog({ key: context.eventKey, onChanged: () => scheduleRefresh(0) });
  }

  function openCorrection(context, focusEpisode = false) {
    openSeriesCorrectionDialog({
      event: context.event,
      candidates: context.candidates,
      seriesContext: context,
      focusEpisode,
      onChanged: afterCorrection
    });
  }

  function openBulk(group) {
    openSeriesBulkCorrectionDialog({
      group,
      onChanged(result) {
        if (!result?.responseUnknown) selectedAttentionEvents.clear();
        const nextHash = '#series?tab=attention';
        if (window.location.hash === nextHash) scheduleRefresh(0);
        else window.location.hash = nextHash;
      }
    });
  }

  function handleSeriesAction(action, context) {
      if (action === 'detail') return openDetail(context);
      if (action === 'series-view') {
        const href = seriesEventHref(context, 'all');
        if (href) window.location.hash = href;
        return;
      }
      if (action === 'series-change') return openCorrection(context, false);
      if (action === 'series-episode') return openCorrection(context, true);
      if (action === 'series-remove' && context.manual &&
          window.confirm('このイベントの手動指定を解除し、自動判定へ戻しますか？')) {
        loadSeriesCorrectionToken(context.event)
          .then(contextToken => removeSeriesOverride(context.eventKey, { generation: context.event?.generation, contextToken }))
          .then(() => afterCorrection(context.eventKey))
          .catch(error => window.alert(`手動指定を解除できませんでした: ${error.message}`));
      }
      if (action === 'series-hidden' && context.kind === 'series') {
        updateHidden(context.tid, !context.hidden);
      }
  }
  const eventTitleModel = context => ({ title: context?.event?.fullTitle || context?.event?.title || '' });
  // Events without a single recording, and whole series: the series items of the shared list.
  const contextMenu = createActionContextMenu({
    label: 'シリーズの操作',
    itemsFor(context) {
      if (context?.kind === 'series') {
        const tid = Number(context.tid);
        return Number.isInteger(tid) && tid > 0
          ? [{ action: 'series-hidden', label: context.hidden ? 'シリーズを再表示' : 'シリーズを非表示', group: 'series' }] : [];
      }
      return [{ action: 'detail', label: '詳細', group: 'manage', disabled: !context?.event?.key },
        ...programActionItems({ model: eventTitleModel(context), seriesContext: context })];
    },
    onAction(action, context) {
      if (action !== 'copy-title' && action !== 'search-google') return handleSeriesAction(action, context);
      runProgramAction(action, { model: eventTitleModel(context), seriesContext: context }, { onError: showMenuError });
    }
  });
  const showMenuError = error => window.alert(String(error?.message || error));
  let detailRequest = 0;
  async function openMp4Detail(item) {
    const { file } = item;
    const request = ++detailRequest;
    const signal = controller.signal;
    try {
      const params = new URLSearchParams({ kind: 'mp4', id: file.id });
      const response = await fetch('/api/library/files.json?' + params, { cache: 'no-store', signal });
      if (!response.ok) throw new Error('MP4の詳細を取得できませんでした。');
      const data = await response.json();
      if (request !== detailRequest || signal.aborted) return;
      const libraryFile = data.files.find(item => item.kind === 'mp4' && item.id === file.id);
      if (!libraryFile) throw new Error('ライブラリにこのMP4が見つかりません。');
      openProgramDetailDialog({ libraryFile, mp4Context: item, onMp4SeriesAction: mp4Actions.handle,
        onChanged: () => scheduleRefresh(0) });
    } catch (error) {
      if (!signal.aborted && request === detailRequest) showMenuError(error);
    }
  }
  const mp4Actions = createMp4SeriesActions({
    onChanged(selection, file) {
      if (selection.remove) window.location.hash = '#series?tab=all';
      else mp4Actions.show(selection.seriesId, file.id);
    },
    refresh: () => scheduleRefresh(0), onError: showMenuError
  });
  // MP4 files: the same items as the library and the MP4 detail dialog.
  const mp4Menu = createActionContextMenu({
    label: 'ファイルの操作',
    prepareItem: item => ({ file: item.file, mp4: item, model: buildMp4DetailModel(item.file, item) }),
    itemsFor: item => programMenuItems(item),
    onAction(action, item) {
      const { file, mp4 } = item;
      if (action === 'detail') return void openMp4Detail(mp4);
      if (action === 'play') return void playLibraryFile(file, mp4.title).catch(showMenuError);
      if (action === 'download') return downloadLibraryFile(file);
      runProgramAction(action, item, { onChanged: () => scheduleRefresh(0), onMp4SeriesAction: mp4Actions.handle, onError: showMenuError });
    }
  });
  // A recorded event: what its detail dialog offers. Series corrections use this page's own flow.
  const recordedContextMenu = createRecordedContextMenu({
    onAction(action, item) {
      if (action === 'detail') {
        openProgramDetailDialog({ key: item.key, id: item.recordedId, onChanged: () => scheduleRefresh(0) });
      } else if (action === 'play') {
        void openRecordedPlaybackOverlay({ playable: true, recordedId: item.recordedId,
          title: item.fullTitle || item.title || 'タイトル未取得',
          startSeconds: episodePlaybackStart(item.seriesContext, item) }).catch(showMenuError);
      } else {
        runProgramAction(action, item, { onChanged: () => scheduleRefresh(0), onError: showMenuError,
          onSeriesAction: (seriesAction, context) => handleSeriesAction(seriesAction, context) });
      }
    }
  });
  const programContextMenu = createHomeProgramContextMenu({
    onAction(action, item) {
      if (action === 'rule') openProgramDetailDialog({ id: item.id, initialAction: 'rule',
        onChanged: () => scheduleRefresh(0) });
    }
  });
  const refreshFromMenu = () => scheduleRefresh(0);
  // Which menu an event opens, and with what. Opening and reading ahead both use it.
  function eventMenuTarget(context, kind) {
    const event = context?.event;
    const recordings = event?.recordings || [];
    if (kind === 'recording' && recordings.length === 1 &&
        recordings[0].recordedId) {
      return { menu: recordedContextMenu, item: { ...recordings[0], key: event.key,
        recordedId: recordings[0].recordedId, title: event.title, fullTitle: event.fullTitle,
        channel: event.channel, seriesContext: context, hideFilter: true } };
    }
    if ((kind === 'reservation' || kind === 'skipped') && event?.reservation && event.ids?.length === 1) {
      return { menu: programContextMenu, item: { id: event.ids[0], title: event.fullTitle || event.title,
        program: { channel: { id: event.channel?.id } },
        // A skipped broadcast is not part of the series' episodes; offer no series corrections for it.
        seriesContext: kind === 'skipped' ? null : context, refresh: refreshFromMenu } };
    }
    return { menu: contextMenu, item: context };
  }

  async function updateHidden(tid, hidden) {
    if (hidden && !window.confirm('このシリーズを録画・予約の一覧から非表示にしますか？')) return;
    try {
      await setSeriesHidden(tid, hidden);
      scheduleRefresh(0);
    } catch (error) {
      window.alert(`シリーズの表示設定を変更できませんでした: ${error.message}`);
    }
  }

  function updateState(data) {
    const key = JSON.stringify(data.availability);
    if (key === availabilityKey) return;
    availabilityKey = key;
    dataDialog?.updateAvailability(data.availability);
    const button = headerActions?.querySelector('.series-availability-button');
    if (button) button.className = `button series-data-button series-availability-button is-${data.availability?.status || 'unknown'}`;
  }

  function syncHeaderData(data) {
    if (!dataDialog || !hiddenDialog) return;
    const hiddenSeries = Array.isArray(data.hiddenSeries) ? data.hiddenSeries : [];
    hiddenDialog.updateItems(hiddenSeries, data.manualGeneration || 0);
    updateState(data);
    const secondary = headerActions?.querySelector('.series-header-secondary');
    if (!secondary) return;
    let hiddenButton = secondary.querySelector('.series-hidden-button');
    if (!hiddenSeries.length) hiddenButton?.remove();
    else if (hiddenButton) setContent(hiddenButton, `非表示（${hiddenSeries.length}）`);
    else {
      hiddenButton = makeHiddenSeriesButton(hiddenDialog, hiddenSeries.length);
      secondary.insertBefore(hiddenButton, secondary.querySelector('.series-availability-button'));
    }
  }

  function registryChanged() {
    registryView?.refreshLocal();
    renderedGeneration = null; scheduleRefresh(0);
  }
  function showRegistry(visible) {
    if (visible === registryVisible) return;
    if (visible) {
      seriesScroll = scroller.scrollTop;
      if (!registryView) {
        registryView = createSeriesRegistryView({ signal: controller.signal, onChanged: () => { renderedGeneration = null; scheduleRefresh(0); }, onBack: () => showRegistry(false) });
        rootContainer.append(registryView.root);
      }
    } else registryScroll = scroller.scrollTop;
    registryVisible = visible;
    container.hidden = visible; registryView.root.hidden = !visible;
    headerActions?.querySelector('.series-registry-button')?.setAttribute('aria-pressed', String(visible));
    scroller.scrollTop = visible ? registryScroll : seriesScroll;
  }

  function installHeader(data, config = {}) {
    if (!dataDialog) {
      dataDialog = createAvailabilityDialog(data.availability);
      hiddenDialog = createHiddenSeriesDialog([], async tid => {
        const result = await setSeriesHidden(tid, false);
        scheduleRefresh(0);
        return result;
      });
      document.body.append(dataDialog, hiddenDialog);
    }
    const hiddenSeries = Array.isArray(data.hiddenSeries) ? data.hiddenSeries : [];
    const actions = makeHeaderActions({
      tab: config.showTabs === false ? null : tab,
      viewMode,
      availability: data.availability,
      dialog: dataDialog,
      hiddenDialog,
      hiddenSeries,
      searchControl: config.searchControl || null,
      selectionControl: config.selectionControl || null,
      onViewChange(nextView) {
        if (nextView === viewMode) return;
        viewMode = nextView;
        writePreference(VIEW_KEY, viewMode);
        headerActions?.querySelectorAll('[data-series-view]').forEach(button => {
          button.setAttribute('aria-pressed', String(button.dataset.seriesView === viewMode));
        });
        config.onViewChange?.();
      },
      detailControls: config.detailControls || []
    });
    const registryButton = document.createElement('button'); registryButton.type = 'button';
    registryButton.className = 'button series-data-button series-registry-button'; registryButton.textContent = '登録一覧';
    registryButton.setAttribute('aria-pressed', String(registryVisible));
    registryButton.addEventListener('click', () => showRegistry(!registryVisible));
    const addButton = document.createElement('button'); addButton.type = 'button'; addButton.className = 'button series-data-button'; addButton.textContent = 'オリジナル追加';
    addButton.addEventListener('click', () => openOriginalSeriesDialog({ signal: controller.signal, onChanged: registryChanged }));
    (actions.querySelector('.series-header-secondary') || actions).append(registryButton, addButton);
    actions.addEventListener('click', event => {
      const anchor = event.target.closest('a');
      if (registryVisible && anchor?.getAttribute('href') === `#series?tab=${tab}`) { event.preventDefault(); showRegistry(false); }
    });
    headerActions = actions;
    headerControls = document.createElement('details');
    headerControls.className = 'series-header-controls';
    const summary = document.createElement('summary');
    summary.textContent = '表示・操作';
    headerControls.append(summary, actions);
    syncCompactHeader();
    setHeaderActions(actions.childElementCount ? headerControls : null);
    syncHeaderData(data);
  }

  function updateOverviewPagination() {
    if (!overviewView || !listData) return;
    const pagination = listData.pagination;
    overviewView.footer.hidden = !pagination && !loadError;
    if (pagination) {
      const displayed = Math.min(visibleCount, seriesRows(listData, tab).length);
      setContent(overviewView.count, `${pagination.total}件中 ${displayed}件表示 · ${Math.max(1, Math.ceil(displayed / 25))}/${Math.max(1, Math.ceil(pagination.total / 25))}ページ`);
      overviewView.more.hidden = displayed >= seriesRows(listData, tab).length && !pagination.hasMore;
      overviewView.more.disabled = loading;
      setContent(overviewView.more, loading ? '読み込み中…' : 'もっと見る');
    }
    overviewView.error.hidden = !loadError;
    if (loadError) setContent(overviewView.error, loadError);
  }

  function showNextSeriesBatch() {
    if (controller.signal.aborted || loading || !listData || renderedQuery !== listKey()) return;
    const available = seriesRows(listData, tab).length;
    if (visibleCount < available) {
      visibleCount = Math.min(visibleCount + 25, available);
      renderOverview(listData);
      autoLoader?.check();
    } else if (listData.pagination?.hasMore) void load(true);
  }

  function canAutoLoad() {
    if (registryVisible || controller.signal.aborted || loading || !overviewView || !listData ||
        renderedQuery !== listKey() || renderedGeneration !== listData.generation) return false;
    return visibleCount < seriesRows(listData, tab).length || Boolean(listData.pagination?.hasMore);
  }

  function updateAttentionSelectionCount() {
    const controls = overviewView?.selectionControls;
    if (!controls) return;
    const count = selectedAttentionEvents.size;
    setContent(controls.count, `${count}件選択中`);
    controls.bulk.disabled = count === 0;
    controls.clear.disabled = count === 0;
  }

  function changeAttentionSelection(keys, checked) {
    for (const key of keys) {
      if (checked) selectedAttentionEvents.add(key);
      else selectedAttentionEvents.delete(key);
    }
    for (const entry of overviewView?.list.children || []) {
      const state = seriesListStates.get(entry);
      if (state?.selection) syncAttentionSelection(state);
    }
    updateAttentionSelectionCount();
  }

  async function openSelectedBulk() {
    const eventKeys = Array.from(selectedAttentionEvents);
    if (!eventKeys.length) return;
    try {
      const data = await loadSeriesProjection({ eventKeys, signal: controller.signal });
      if (controller.signal.aborted) return;
      const events = new Map(data.attention.flatMap(group => (group.events || []).map(event => [event.key, event])));
      if (eventKeys.some(key => !events.has(key))) {
        throw new Error('選択中に要確認の対象が変更されました。最新の一覧で選び直してください。');
      }
      const candidates = new Map();
      for (const group of data.attention) {
        for (const candidate of group.candidates || []) candidates.set(candidate.id || candidate.tid, candidate);
      }
      openBulk({
        id: null, title: '選択した番組', events: eventKeys.map(key => events.get(key)),
        candidates: Array.from(candidates.values()), generation: data.generation,
        dictionaryGeneration: data.attention[0]?.dictionaryGeneration
      });
    } catch (error) {
      if (!controller.signal.aborted) window.alert(`一括補正の対象を取得できませんでした: ${error.message}`);
    }
  }

  function renderOverview(data) {
    if (!overviewView) {
      container.replaceChildren();
      const searchLabel = document.createElement('label');
      searchLabel.className = 'series-header-search';
      const search = document.createElement('input');
      search.type = 'search';
      search.value = searchValue;
      search.placeholder = tab === 'attention' ? '作品名・番組名で絞り込み' : '作品名・副題・出演者などで絞り込み';
      search.setAttribute('aria-label', search.placeholder);
      search.autocomplete = 'off';
      searchLabel.append(search);
      const list = document.createElement('section');
      const footer = document.createElement('div');
      footer.className = 'series-pagination';
      const count = document.createElement('p');
      const error = document.createElement('p');
      error.className = 'series-pagination-error';
      error.setAttribute('role', 'status');
      error.hidden = true;
      const more = document.createElement('button');
      more.className = 'button';
      more.type = 'button';
      more.textContent = 'もっと見る';
      more.addEventListener('click', () => {
        if (loading) return;
        autoLoader?.resume();
        showNextSeriesBatch();
      });
      footer.append(count, error, more);
      let selectionControls = null;
      if (tab === 'attention') {
        const bar = document.createElement('div');
        bar.className = 'series-selection-controls';
        bar.setAttribute('role', 'group');
        bar.setAttribute('aria-label', '要確認番組の選択操作');
        const selectedCount = document.createElement('span');
        selectedCount.setAttribute('role', 'status');
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'button';
        clear.textContent = '選択解除';
        clear.addEventListener('click', () => changeAttentionSelection(Array.from(selectedAttentionEvents), false));
        const bulk = document.createElement('button');
        bulk.type = 'button';
        bulk.className = 'button primary';
        bulk.textContent = 'まとめて紐づけ';
        bulk.addEventListener('click', openSelectedBulk);
        bar.append(selectedCount, clear, bulk);
        selectionControls = { root: bar, count: selectedCount, clear, bulk };
      }
      // One white panel around the list or cards, as on the recorded results.
      const listPanel = document.createElement('div');
      listPanel.className = 'panel series-list-panel';
      listPanel.append(list, footer);
      const gapSelect = (label, choices, value, onChange) => {
        const select = document.createElement('select');
        select.setAttribute('aria-label', label);
        select.title = label;
        for (const [key, name] of choices) select.add(new Option(name, key));
        select.value = value;
        select.addEventListener('change', () => { onChange(select.value); reloadList(); });
        return select;
      };
      if (['gaps', 'complete'].includes(tab)) {
        const gapOptions = document.createElement('div');
        gapOptions.className = 'series-gap-options';
        if (tab === 'gaps') gapOptions.append(
          gapSelect('抜けを数える範囲', [['ignore', 'EPの中間抜けのみ'], ['include', '1話からの抜けすべて']], headGaps, value => {
            headGaps = value;
            writePreference(HEAD_GAPS_KEY, value);
          })
        );
        else gapOptions.append(
          gapSelect('最終話が分かっているか', [['complete', '全話そろい'], ['complete-open', '最終話は未確認']], completeFilter, value => {
            completeFilter = value;
          })
        );
        listPanel.prepend(gapOptions);
      }
      container.append(listPanel);
      let searchComposing = false;
      const applySearch = () => {
        searchValue = search.value;
        reloadList(200);
      };
      search.addEventListener('compositionstart', () => { searchComposing = true; });
      search.addEventListener('compositionend', () => { searchComposing = false; applySearch(); });
      search.addEventListener('input', event => {
        if (searchComposing || event.isComposing) return;
        applySearch();
      });
      overviewView = { list, footer, count, error, more, selectionControls };
      updateAttentionSelectionCount();
      installHeader(data, { searchControl: searchLabel, selectionControl: selectionControls?.root, onViewChange: () => reloadList() });
      autoLoader = createAutoLoader({ scroller, target: footer, canLoad: canAutoLoad, load: showNextSeriesBatch, distance: 500 });
    } else syncHeaderData(data);
    renderSeriesList(overviewView.list, {
      ...data, series: data.series.slice(0, visibleCount), attention: data.attention.slice(0, visibleCount)
    }, tab, searchValue, viewMode, {
      seriesMenu: contextMenu, selectedAttentionEvents, changeAttentionSelection
    });
    updateAttentionSelectionCount();
    updateOverviewPagination();
  }

  async function load(append = false) {
    if (controller.signal.aborted) return;
    if (loading) { if (!append) refreshQueued = true; return; }
    if (append && (!listData?.pagination?.hasMore || renderedQuery !== listKey())) return;
    loading = true;
    updateOverviewPagination();
    const current = ++sequence;
    const requestedQuery = listKey();
    const isList = !selectedId && !eventKey;
    const refreshThumbnails = (!isList || viewMode === 'card') &&
      (thumbnailRefreshPending || renderedGeneration === null);
    if (!append) thumbnailRefreshPending = false;
    if (!isList && !append) refreshRecordingJobs();
    const previousPages = isList && renderedQuery === requestedQuery ? Math.max(1, listData?.pagination?.page || 1) : 1;
    const page = append ? listData.pagination.page + 1 : 1;
    try {
      let data = await loadSeriesProjection({ signal: controller.signal, id: selectedId || undefined, event: eventKey || undefined,
        filter: listFilter(), view: viewMode, q: searchValue, page, refreshThumbnails, generation: append ? renderedGeneration : undefined,
        skipped: Boolean(selectedId) && readPreference(SKIPPED_KEY, ['hide', 'show'], 'hide') === 'show' });
      if (controller.signal.aborted || current !== sequence) return;
      if (isList && requestedQuery !== listKey()) { refreshQueued = true; return; }
      if (!append && !refreshThumbnails && renderedGeneration === data.generation && renderedResults === data.resultsRevision && (!isList || renderedQuery === requestedQuery)) {
        syncHeaderData(data);
        return;
      }
      if (append) {
        if (!listData || listData.generation !== data.generation || renderedQuery !== requestedQuery) {
          refreshQueued = true;
          return;
        }
        data = { ...data, series: [...listData.series, ...data.series], attention: [...listData.attention, ...data.attention] };
      } else if (isList && previousPages > 1) {
        // Rebuild the *data* for all pages already opened, without replacing their DOM.
        // Pin generation so that pages from different snapshots are never mixed.
        let lastPage = data;
        const series = data.series.slice();
        const attention = data.attention.slice();
        for (let number = 2; number <= previousPages && lastPage.pagination?.hasMore; number += 1) {
          lastPage = await loadSeriesProjection({ signal: controller.signal, filter: listFilter(), view: viewMode,
            q: searchValue, page: number, refreshThumbnails, generation: data.generation });
          if (controller.signal.aborted || current !== sequence) return;
          if (requestedQuery !== listKey()) { refreshQueued = true; return; }
          series.push(...lastPage.series);
          attention.push(...lastPage.attention);
        }
        data = { ...lastPage, series, attention };
      }
      if (isList && !append && renderedQuery !== requestedQuery) visibleCount = 25;
      if (isList && append) visibleCount += 25;
      renderedGeneration = data.generation;
      renderedResults = data.resultsRevision;
      renderedQuery = requestedQuery;
      if (isList) listData = data;
      loadError = '';
      const eventIndex = buildSeriesEventIndex(data);
      const eventContext = {
        closeHover: programHover.close,
        eventIndex,
        getRecordingJobs: () => recordingJobs,
        selectedEventKey: eventKey, selectedMp4: query.get('mp4'), manualGeneration: data.manualGeneration,
        focusEpisode,
        duplicatesOnly: tab === 'duplicates',
        openDetail,
        openMenu: contextMenu.open,
        eventMenuTarget, openMp4Detail, mp4Menu,
        openBulk,
        setHidden: updateHidden,
        // The skipped reservations come with the detail; read it again without the same-generation shortcut.
        reloadSkipped: () => { renderedGeneration = null; scheduleRefresh(0); }
      };
      let selected = selectedId ? data.series.find(item => item.id === selectedId) : null;
      if (!selected && eventKey) {
        selected = data.series.find(item => (item.episodes || []).some(episode =>
          episode.events.some(event => event.key === eventKey))) || null;
        if (!selected) tab = 'attention';
      }
      if (selected) {
        attentionView = null;
        if (detailView && detailView.seriesId === selected.id && detailView.root.isConnected) {
          detailView.update(selected, eventContext);
          syncHeaderData(data);
        } else {
          detailView = renderSeriesDetail(container, selected, tab, eventContext);
          installHeader(data, {
            showTabs: false,
            detailControls: [...(eventContext.duplicatesOnly ? [] : [detailView.columnSelect, detailView.mobileColumnSelect, detailView.skippedSelect, detailView.selectButton]), detailView.renameButton, detailView.gatherButton, detailView.hiddenButton]
          });
        }
        return;
      }
      const attentionTarget = eventKey
        ? data.attention.find(item => (item.events || []).some(event => event.key === eventKey)) : null;
      if (attentionTarget) {
        detailView = null;
        if (attentionView && attentionView.groupId === attentionTarget.id && attentionView.root.isConnected) {
          attentionView.update(attentionTarget, eventContext);
          syncHeaderData(data);
        } else {
          attentionView = renderAttentionDetail(container, attentionTarget, eventContext);
          installHeader(data, { showTabs: false });
        }
        return;
      }
      if (selectedId || eventKey) {
        detailView = null;
        attentionView = null;
        const message = document.createElement('section');
        message.className = 'panel series-empty';
        const label = document.createElement('p');
        label.textContent = '対象のシリーズ・イベントは現在の一覧にありません。';
        message.append(label, link(`#series?tab=${tab}`, '一覧へ戻る'));
        container.replaceChildren(message);
        installHeader(data, { showTabs: false });
        return;
      }
      renderOverview(data);
    } catch (error) {
      if (controller.signal.aborted || current !== sequence) return;
      if (error.status === 409) { renderedGeneration = null; refreshQueued = true; return; }
      if (append) autoLoader?.block();
      loadError = `${append ? '続きを読み込めませんでした' : '更新できませんでした'}: ${error?.message || String(error)}`;
      if (overviewView) updateOverviewPagination();
      else if (detailView || attentionView) {
        updateState({ availability: { status: 'stale', message: loadError } });
      }
      else {
        container.innerHTML = '<section class="panel series-loading is-error"><h2>シリーズ情報を表示できません</h2><p></p></section>';
        container.querySelector('p').textContent = error?.message || String(error);
        setHeaderActions();
      }
    } finally {
      loading = false;
      updateOverviewPagination();
      if (refreshQueued && !controller.signal.aborted) { refreshQueued = false; scheduleRefresh(0); }
      else if (isList && overviewView) autoLoader?.check();
    }
  }

  function scheduleRefresh(delay = 200) {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => load(), delay);
  }

  function refreshRecordingJobs() {
    if ((!selectedId && !eventKey) || recordingJobsRead || controller.signal.aborted) return;
    recordingJobsRead = loadSeriesRecordingJobs(controller.signal).catch(() => null).then(snapshot => {
      if (controller.signal.aborted) return;
      recordingJobs = snapshot && { tasks: recordingPostProcessingStates(snapshot), autoTsEnabled: snapshot.autoTsEnabled === true,
        sourceMissing: new Set(snapshot.sourceMissing) };
      container.querySelectorAll('.series-recording-logo').forEach(button => eventLogoUpdates.get(button)?.());
    }).finally(() => { recordingJobsRead = null; });
  }

  async function checkStatus() {
    if (loading) { refreshQueued = true; return; }
    refreshRecordingJobs();
    try {
      const state = await loadSeriesStatus({ signal: controller.signal });
      if (controller.signal.aborted) return;
      if (state.generation === renderedGeneration) updateState(state);
      else scheduleRefresh(0);
    } catch (error) {
      if (controller.signal.aborted) return;
      updateState({ availability: { status: 'stale', message: `取得状態を確認できませんでした: ${error.message}` } });
    }
  }

  const unsubscribers = [
    subscribeRecordedThumbnailReady(() => {
      if (!selectedId && !eventKey && viewMode !== 'card') return;
      thumbnailRefreshPending = true;
      scheduleRefresh(0);
    }),
    subscribeSeriesNotifications(update => update?.statusOnly ? checkStatus() : scheduleRefresh()),
    // The reservation menu reads the cached list; drop it when reservations change.
    subscribeReservationNotifications(() => { invalidateResources(['reserves']); scheduleRefresh(); }),
    subscribeRecordedNotifications(() => scheduleRefresh()),
    subscribeMatchNotifications(() => scheduleRefresh())
  ];
  const pollTimer = window.setInterval(() => {
    if (!document.hidden && (selectedId || eventKey || viewMode === 'card')) {
      thumbnailRefreshPending = true;
      scheduleRefresh(0);
    } else checkStatus();
  }, 60000);
  load();

  return () => {
    compactHeader.removeEventListener('change', syncCompactHeader);
    programHover.dispose();
    registryView?.dispose();
    controller.abort();
    window.clearTimeout(refreshTimer);
    window.clearTimeout(searchTimer);
    window.clearInterval(pollTimer);
    autoLoader?.dispose();
    unsubscribers.forEach(unsubscribe => unsubscribe());
    contextMenu.destroy();
    mp4Actions.dispose();
    mp4Menu.destroy();
    recordedContextMenu.destroy();
    programContextMenu.destroy();
    dataDialog?.remove();
    hiddenDialog?.remove();
    setHeaderActions();
  };
}
