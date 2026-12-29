import { createMp4SeriesActions } from '../components/mp4-series-actions.js';
import { openProgramDetailDialog } from '../components/program-detail-dialog.js';
import { createActionContextMenu } from '../components/action-context-menu.js';
import { createAutoLoader } from '../components/auto-load.js';
import { getPageScroll } from '../components/page-scroll.js';
import { programMenuItems, runProgramAction } from '../components/program-action-runner.js';
import { createRecordedCard } from '../components/recorded-card.js';
import { createReservationListRow } from '../components/reservation-list-row.js';
import { playLibraryFile, downloadLibraryFile } from '../services/library-playback.js';
import { loadProgramActionContext, programActionLabel } from '../services/program-actions.js';
import { buildMp4DetailModel } from '../services/program-detail-model.js';
import { formatRecordedCardDateTime, formatRecordedCardDuration, formatRecordedListDateTime, formatRecordedListDuration,
  recordedChannelLogoUrl } from '../services/recorded-display.js';
import { currentThumbnailUrl } from '../services/recorded-thumbnail-client.js';
import { subscribeMatchNotifications, subscribeRecordedNotifications, subscribeScheduleNotifications, subscribeSeriesNotifications } from '../services/realtime-client.js';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const KIND_LABELS = { ts: 'TS', mp4: 'MP4' };

function libraryHref({ view, storage, folder, q, kind }) {
  const params = new URLSearchParams();
  if (KIND_LABELS[kind]) params.set('kind', kind);
  if (view === 'folders') {
    params.set('view', view);
    if (storage) params.set('storage', storage);
    if (folder) params.set('folder', folder);
  }
  if (q) params.set('q', q);
  return '#library' + (params.size ? '?' + params : '');
}

function link(label, href, className) {
  const node = element('a', className, label);
  node.href = href;
  return node;
}

function icon(name) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('class', 'icon');
  node.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(node.namespaceURI, 'use');
  use.setAttribute('href', '#icon-' + name);
  node.append(use);
  return node;
}

async function playFile(file, feedback) {
  feedback.textContent = '';
  try {
    await playLibraryFile(file);
    return true;
  } catch (error) {
    feedback.textContent = error.message;
    return false;
  }
}

function fileModel(file) {
  const ts = file.kind === 'ts';
  const stamp = ts ? file.start : file.recordedAt ?? file.start ?? file.createdAt ?? file.modifiedAt;
  const timing = { withEnd: ts };
  // MP4 carries the MP4 badge, not a broadcaster logo, so it is not mistaken for a recording.
  const fallback = ts ? file.channel || '放送局未取得' : 'MP4';
  const channelLogoUrl = ts ? recordedChannelLogoUrl({ id: file.channelId, hasLogoData: file.hasLogoData }) || file.channelLogoUrl || null : null;
  const channelName = channelLogoUrl ? file.channel || fallback : fallback;
  return {
    key: `${file.kind}:${file.id}`, recordedId: ts ? file.id : null,
    title: file.title, displayTitle: file.title, file,
    // Still playable: that looks for the file, and one that is back is no longer marked missing.
    fileState: 'normal', stateLabel: file.fileMissing ? '行方不明' : null, playable: true, detailUrl: null,
    channelName, compactChannelName: ts || channelLogoUrl ? channelName : '', channelFallbackText: fallback,
    channelTooltip: channelName, channelLogoUrl, channelBadge: !ts,
    thumbnailUrl: currentThumbnailUrl(file.id, file.thumbnailUrl) || null,
    ...formatRecordedListDateTime(stamp, file.end, timing),
    broadcastText: formatRecordedCardDateTime(stamp, file.end, timing),
    durationText: formatRecordedCardDuration(file.duration), durationLabel: ts ? '実録画時間' : '再生時間',
    // Where the file sits is shown by the folder view and the detail dialog, not in the list.
    category: [file.category, formatRecordedListDuration(file.duration, ts ? '実録画' : '再生')].filter(Boolean).join(' · '),
    recordingWarnings: file.fileMissing ? [{ key: 'file-missing', label: '行方不明', tone: 'danger',
      description: 'ファイルが見つかりません。元の場所に戻して再生するか、もう一度取り込むと解除されます。' }] : [],
    tags: [], storageTag: null, storageNotice: null
  };
}

function folderItem(folder, state, layout) {
  const href = libraryHref({ ...state, ...folder });
  const item = link('', href, layout === 'card' ? 'recorded-card library-folder-card' : 'library-row library-folder-row');
  const picture = element('span', 'library-folder-icon');
  picture.append(icon(folder.folder ? 'folder' : 'storage'));
  item.append(picture, element('strong', 'library-folder-name', folder.name),
    element('span', 'library-row-secondary', folder.count + 'ファイル'));
  return item;
}

function readLayout(view) {
  const fallback = view === 'folders' ? 'card' : 'list';
  try {
    const saved = localStorage.getItem('chinachu.next.library.' + view);
    return ['list', 'card'].includes(saved) ? saved : fallback;
  } catch { return fallback; }
}

function layoutControls(current, onChange) {
  const controls = element('div', 'recorded-view-switch');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', '表示形式');
  for (const [value, label, symbol] of [['list', 'リスト表示', 'view-list'], ['card', 'カード表示', 'view-card']]) {
    const button = element('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(current === value));
    button.append(icon(symbol));
    button.addEventListener('click', () => {
      for (const child of controls.children) child.setAttribute('aria-pressed', String(child === button));
      onChange(value);
    });
    controls.append(button);
  }
  return controls;
}

export function renderLibraryPage(container, query = new URLSearchParams(), { setHeaderActions = () => {} } = {}) {
  const oldWork = query.get('id');
  if (oldWork && oldWork !== 'library:unclassified') {
    window.location.replace('#series?id=' + encodeURIComponent(oldWork.replace(/^tid:/u, 'syobocal:')));
    return () => {};
  }
  const view = query.get('view') === 'folders' ? 'folders' : 'files';
  // kind narrows the list to TS or MP4; the menu's counts open the list this way.
  const state = { view, storage: query.get('storage') || '', folder: query.get('folder') || '',
    q: query.get('q') || '', kind: KIND_LABELS[query.get('kind')] ? query.get('kind') : 'all' };
  let layout = readLayout(view);
  let request;
  let searchTimer;
  let refreshTimer;
  let page = 1;
  let loading = false;
  let data = null;
  let loadedFiles = [];
  // The entries shown, by file. One whose file did not change is kept, as its picture would blink if made again.
  let shown = new Map();

  container.className = 'library-page';
  const toolbar = element('div', 'series-header-toolbar library-header-toolbar');
  const modes = element('nav', 'series-tabs');
  modes.setAttribute('aria-label', 'ライブラリの表示対象');
  const secondary = element('div', 'series-header-secondary');
  const searchLabel = element('label', 'series-header-search');
  const search = element('input');
  search.type = 'search';
  search.placeholder = '番組名・ファイル名・フォルダ名で絞り込み';
  search.setAttribute('aria-label', search.placeholder);
  search.value = state.q;
  search.autocomplete = 'off';
  searchLabel.append(search);
  // The count sits in the header, as on the recorded results.
  const summary = element('span', 'reserves-count library-count', '--');
  summary.setAttribute('role', 'status');
  secondary.append(searchLabel, summary);
  toolbar.append(modes, secondary);

  const heading = document.querySelector('.header-heading');
  const controls = layoutControls(layout, value => {
    layout = value;
    try { localStorage.setItem('chinachu.next.library.' + view, value); } catch {}
    render();
  });
  if (heading) heading.append(controls);
  else secondary.prepend(controls);
  setHeaderActions(toolbar);

  const crumbs = element('nav', 'library-crumbs');
  crumbs.setAttribute('aria-label', '保存先の階層');
  crumbs.hidden = true;
  const feedback = element('p', 'recorded-results-feedback library-feedback');
  feedback.setAttribute('role', 'alert');
  const entries = element('section');
  entries.setAttribute('aria-label', 'ファイルとフォルダ');
  const filesByEntry = new WeakMap();
  let detailDialog;
  const openDetail = (file, item) => {
    detailDialog?.close();
    detailDialog = file.kind === 'ts'
      ? openProgramDetailDialog({ id: file.id, onChanged: refresh })
      : openProgramDetailDialog({ libraryFile: file, mp4Context: item || mp4Actions.prepare(file),
        onMp4SeriesAction: mp4Actions.handle, onChanged: refresh });
  };
  const mp4Actions = createMp4SeriesActions({
    onChanged: refresh, refresh, onError: error => { feedback.textContent = error.message; }
  });
  // The menu lists what the detail dialog offers for the same file, from the shared action list.
  const showError = error => { feedback.textContent = String(error?.message || error); };
  // The menu may read ahead while the pointer rests on a row, so a failure is shown when it opens.
  async function prepareMenuItem(file) {
    if (file.kind === 'mp4') {
      let failure = null;
      const mp4 = await mp4Actions.prepare(file, error => { failure = error; });
      return { file, mp4, model: buildMp4DetailModel(mp4.file, mp4), failure };
    }
    try {
      const { model, seriesContext } = await loadProgramActionContext(file.id);
      return { file, model, seriesContext, recordedId: file.id };
    } catch (error) {
      // Without the recording's details only the file itself can be used.
      return { file, model: null, recordedId: file.id, failure: error };
    }
  }
  function menuItems(item) {
    if (item.failure) showError(item.failure);
    if (item.model) return programMenuItems(item);
    return [...['play', 'download'].map(action => ({ action, label: programActionLabel(action), group: 'primary' })),
      { action: 'detail', label: '詳細', group: 'manage' }];
  }
  const contextMenu = createActionContextMenu({
    label: 'ファイルの操作',
    prepareItem: prepareMenuItem,
    prefetchKey: file => file?.id ? `${file.kind || ''}:${file.id}` : null,
    itemsFor: menuItems,
    onAction(action, item) {
      const { file } = item;
      if (action === 'detail') return openDetail(file, item.mp4);
      if (action === 'play') return void playFile(file, feedback);
      if (action === 'download') return downloadLibraryFile(file);
      runProgramAction(action, item, { onChanged: refresh, onMp4SeriesAction: mp4Actions.handle, onError: showError });
    }
  });
  const contextFile = event => filesByEntry.get(event.target.closest?.('.reservation-list-row, .recorded-card'));
  contextMenu.bind(entries, contextFile);
  const more = element('button', 'button library-more', 'もっと見る');
  more.type = 'button';
  more.hidden = true;
  const moreHost = element('div', 'recorded-results-more');
  moreHost.hidden = true;
  moreHost.append(more);
  // One white panel around the list or cards, as on the recorded results.
  const listPanel = element('div', 'panel reserves-list-panel library-list-panel');
  listPanel.append(crumbs, feedback, entries, moreHost);
  container.replaceChildren(listPanel);
  const autoLoader = createAutoLoader({
    scroller: getPageScroll(container),
    target: more,
    canLoad: () => !loading && !more.hidden && Boolean(data?.hasMore),
    load: () => void load(page + 1)
  });

  function updateNavigation() {
    modes.replaceChildren(...[['files', 'ファイル'], ['folders', 'フォルダ']].map(([value, label]) => {
      const item = link(label, libraryHref(value === view ? { ...state, kind: 'all' } : { ...state, view: value, storage: '', folder: '', kind: 'all' }));
      if (value === view) item.setAttribute('aria-current', 'page');
      return item;
    }));
    crumbs.hidden = view !== 'folders' || !data?.storage;
    crumbs.replaceChildren();
    if (crumbs.hidden) return;
    const parts = state.folder.split('/').filter(Boolean);
    const trail = [
      ['保存先', { storage: '', folder: '' }],
      [data.storage.name, { folder: '' }],
      ...parts.map((name, index) => [name, { folder: parts.slice(0, index + 1).join('/') }])
    ];
    trail.forEach(([name, location], index) => {
      if (index) crumbs.append(element('span', 'library-crumb-divider', '›'));
      if (index === trail.length - 1) {
        const current = element('span', '', name);
        current.setAttribute('aria-current', 'location');
        crumbs.append(current);
      } else crumbs.append(link(name, libraryHref({ ...state, ...location })));
    });
  }

  function render() {
    updateNavigation();
    if (!data) return;
    const files = data.storage ? data.folders.length + 'フォルダ · ' + data.total + 'ファイル' : data.total + 'ファイル';
    summary.textContent = KIND_LABELS[state.kind] ? KIND_LABELS[state.kind] + 'のみ · ' + files : files;
    const previous = shown;
    shown = new Map();
    entries.className = layout === 'card' ? 'recorded-results-card-grid library-grid' : 'reservation-list library-list';
    const children = data.folders.map(folder => folderItem(folder, state, layout));
    for (const file of loadedFiles) {
      const model = fileModel(file);
      const signature = layout + JSON.stringify(model);
      const kept = previous.get(model.key);
      if (kept?.signature === signature) {
        previous.delete(model.key);
        shown.set(model.key, kept);
        children.push(kept.entry);
        continue;
      }
      let entry;
      let dispose = null;
      if (layout === 'card') {
        const card = createRecordedCard(model, { detailButton: true, onWatch: () => playFile(file, feedback),
          onOpenDetail: () => openDetail(file) });
        dispose = card.dispose;
        entry = card.element;
      } else {
        entry = createReservationListRow(model, { compactMobile: true, onOpenDetail: () => openDetail(file) });
      }
      filesByEntry.set(entry, file);
      shown.set(model.key, { signature, entry, dispose });
      children.push(entry);
    }
    previous.forEach(({ dispose }) => dispose?.());
    if (children.length === 0) children.push(element('p', 'reserves-message library-empty',
      state.q ? '条件に一致するファイルはありません。' : '登録されたファイルはありません。'));
    // Entries already in place are not taken out and put back.
    const wanted = new Set(children);
    for (const child of [...entries.children]) if (!wanted.has(child)) child.remove();
    children.forEach((child, index) => { if (entries.children[index] !== child) entries.insertBefore(child, entries.children[index] || null); });
    more.hidden = moreHost.hidden = !data.hasMore;
  }

  async function fetchPage(pageNumber, signal) {
    const params = new URLSearchParams({ ...state, page: String(pageNumber) });
    const response = await fetch('/api/library/files.json?' + params, { cache: 'no-store', signal });
    const body = await response.json().catch(() => null);
    if (signal.aborted) return null;
    if (!response.ok || !Array.isArray(body?.files) || !Array.isArray(body?.folders)) {
      throw new Error(body?.error?.message || 'ファイル一覧を取得できませんでした。');
    }
    return body;
  }

  // keepLoaded: read pages 1 to the current page again, so an update keeps what the user has scrolled through.
  async function load(nextPage = 1, { keepLoaded = false } = {}) {
    request?.abort();
    const current = new AbortController();
    request = current;
    loading = true;
    more.disabled = true;
    feedback.textContent = '';
    if (!data) entries.replaceChildren(element('p', 'reserves-message', 'ファイルを読み込んでいます…'));
    const first = keepLoaded ? 1 : nextPage;
    const last = keepLoaded ? Math.max(1, page) : nextPage;
    try {
      const files = first === 1 ? [] : loadedFiles.slice();
      const seen = new Set(files.map(file => file.kind + ':' + file.id));
      let body = null;
      let reached = first;
      for (let pageNumber = first; pageNumber <= last; pageNumber += 1) {
        body = await fetchPage(pageNumber, current.signal);
        if (!body) return;
        for (const file of body.files) {
          const key = file.kind + ':' + file.id;
          if (!seen.has(key)) { seen.add(key); files.push(file); }
        }
        reached = pageNumber;
        if (!body.hasMore) break;
      }
      page = reached;
      data = body;
      loadedFiles = files;
      autoLoader.resume();
      render();
    } catch (error) {
      if (current.signal.aborted) return;
      if (!data) entries.replaceChildren();
      if (nextPage > 1) autoLoader.block();
      feedback.textContent = error.message;
      const retry = element('button', 'button', '再試行');
      retry.type = 'button';
      retry.addEventListener('click', () => void load(nextPage, { keepLoaded }));
      feedback.append(' ', retry);
    } finally {
      if (!current.signal.aborted) {
        loading = false;
        more.disabled = false;
        autoLoader.check();
      }
    }
  }

  function updateQuery() {
    state.q = search.value.trim();
    history.replaceState(history.state, '', libraryHref(state));
    void load();
  }

  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(updateQuery, 280);
  });
  more.addEventListener('click', () => {
    autoLoader.resume();
    void load(page + 1);
  });

  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void load(1, { keepLoaded: true }), 280);
  }
  const unsubscribe = [subscribeRecordedNotifications(refresh), subscribeMatchNotifications(refresh),
    subscribeScheduleNotifications(refresh), subscribeSeriesNotifications(refresh)];
  updateNavigation();
  void load();

  return () => {
    request?.abort();
    autoLoader.dispose();
    detailDialog?.close();
    mp4Actions.dispose();
    contextMenu.destroy();
    shown.forEach(({ dispose }) => dispose?.());
    clearTimeout(searchTimer);
    clearTimeout(refreshTimer);
    unsubscribe.forEach(dispose => dispose());
    controls.remove();
  };
}
