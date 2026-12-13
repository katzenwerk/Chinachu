// Library: what can be watched now, TS recordings and MP4 files, by work and
// episode. Display only: files are registered by the file import.
import { openRecordedPlaybackOverlay } from '../services/live-player-adapter.js';

const FILTERS = new Set(['owned', 'all']);
const UNCLASSIFIED = 'library:unclassified';
const LINK_LABELS = { 'folder-consensus': '同じフォルダから推定', folder: 'フォルダ名から判定',
  'filename-anime': 'アニメとして判定', 'folder-anime': 'フォルダ名からアニメとして判定' };

const dateTimeFormatter = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function dateTime(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? dateTimeFormatter.format(new Date(number)) : '';
}

export function formatDuration(seconds) {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  return hours ? `${hours}時間${minutes}分` : `${Math.max(1, minutes)}分`;
}

export function libraryHref({ id = null, filter = 'owned' } = {}) {
  const query = new URLSearchParams();
  if (id) query.set('id', id);
  if (filter !== 'owned') query.set('filter', filter);
  return '#library' + (query.size ? '?' + query : '');
}

async function getJson(url, signal) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message || `ライブラリを読み込めませんでした（HTTP ${response.status}）。`);
  return body;
}

export function workMeta(work) {
  const parts = [];
  const year = Number(work.firstYear);
  if (Number.isInteger(year) && year > 0) parts.push(`${year}年`);
  parts.push(`${work.counts.episodes}話`);
  const files = [work.counts.ts ? `TS ${work.counts.ts}` : '', work.counts.mp4 ? `MP4 ${work.counts.mp4}` : ''].filter(Boolean);
  if (files.length) parts.push(files.join(' / '));
  return parts.join(' · ');
}

function workCard(work, filter) {
  const card = element('a', 'library-work');
  card.href = libraryHref({ id: work.id, filter });
  const picture = element('div', 'library-work-picture');
  if (work.thumbnailUrl) {
    const image = element('img');
    image.src = work.thumbnailUrl;
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => image.remove());
    picture.append(image);
  } else {
    picture.append(element('span', 'library-work-initial', work.id === UNCLASSIFIED ? '？' : String(work.title || '').slice(0, 1)));
  }
  const body = element('div', 'library-work-body');
  body.append(element('strong', 'library-work-title', work.title), element('span', 'library-work-meta', workMeta(work)));
  if (work.counts.mp4 && !work.counts.ts) body.append(element('span', 'library-badge', 'MP4のみ'));
  card.append(picture, body);
  return card;
}

function fileButton(file, episode, work) {
  const button = element('button', 'library-file is-' + file.kind);
  button.type = 'button';
  const kind = element('span', 'library-file-kind', file.kind === 'ts' ? 'TS' : 'MP4');
  const detail = element('span', 'library-file-detail');
  const parts = file.kind === 'ts'
    ? [file.channelName, dateTime(file.start), formatDuration(file.durationSeconds)]
    : [file.name, formatDuration(file.durationSeconds)];
  detail.textContent = parts.filter(Boolean).join('　');
  button.append(kind, detail);
  const note = LINK_LABELS[file.linkSource];
  if (note) {
    button.append(element('span', 'library-file-note', note));
    button.title = note + '（ファイル名・フォルダ名からの推定です）';
  }
  const title = [work.id === UNCLASSIFIED ? '' : work.title, episode.label, episode.subtitle ? `「${episode.subtitle}」` : '']
    .filter(Boolean).join(' ');
  button.setAttribute('aria-label', `${title} を${file.kind === 'ts' ? 'TS' : 'MP4'}で再生`);
  button.addEventListener('click', async () => {
    try {
      if (file.kind === 'ts') {
        await openRecordedPlaybackOverlay({ playable: true, recordedId: file.recordedId, title, channelName: file.channelName || '' });
      } else {
        const { openLibraryPlayer } = await import('../lib/library-player.js');
        openLibraryPlayer({ id: file.id, title: title || file.name, detail: file.name });
      }
    } catch (error) {
      window.alert(error.message);
    }
  });
  return button;
}

function episodeRow(episode, work) {
  const row = element('li', 'library-episode' + (episode.files.length ? '' : ' is-empty'));
  const heading = element('div', 'library-episode-heading');
  heading.append(element('strong', 'library-episode-label', episode.label));
  if (episode.subtitle) heading.append(element('span', 'library-episode-subtitle', episode.subtitle));
  row.append(heading);
  if (episode.files.length) {
    const files = element('div', 'library-files');
    for (const file of episode.files) files.append(fileButton(file, episode, work));
    row.append(files);
  } else {
    row.append(element('span', 'library-episode-missing', '未所持'));
  }
  return row;
}

function filterSelect(filter, onChange) {
  const select = element('select', 'library-filter');
  select.setAttribute('aria-label', '表示する話');
  select.add(new Option('所持のみ', 'owned'));
  select.add(new Option('未所持の話も表示', 'all'));
  select.value = filter;
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

export function renderLibraryPage(container, query = new URLSearchParams(), options = {}) {
  const setHeaderActions = typeof options.setHeaderActions === 'function' ? options.setHeaderActions : () => {};
  const controller = new AbortController();
  const filter = FILTERS.has(query.get('filter')) ? query.get('filter') : 'owned';
  const id = query.get('id');
  let searchValue = query.get('search') || '';
  let page = 1;
  let searchTimer = null;
  let sequence = 0;
  container.className = 'library-page';

  const go = next => { window.location.hash = libraryHref({ id, filter, ...next }); };
  const toolbar = element('div', 'series-header-toolbar library-header-toolbar');
  const secondary = element('div', 'series-header-secondary');
  secondary.append(filterSelect(filter, value => go({ filter: value })));
  if (!id) {
    const label = element('label', 'series-header-search');
    const search = element('input');
    search.type = 'search';
    search.value = searchValue;
    search.placeholder = '作品名を検索';
    search.setAttribute('aria-label', '作品名を検索');
    search.autocomplete = 'off';
    search.addEventListener('input', () => {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        searchValue = search.value;
        page = 1;
        void loadList(false);
      }, 250);
    });
    label.append(search);
    secondary.append(label);
  }
  toolbar.append(secondary);
  setHeaderActions(toolbar);

  const status = element('p', 'library-status', '読み込み中…');
  status.setAttribute('role', 'status');
  container.replaceChildren(status);

  async function loadList(append) {
    const request = ++sequence;
    const params = new URLSearchParams({ filter, page: String(page) });
    if (searchValue) params.set('q', searchValue);
    try {
      const data = await getJson('/api/library.json?' + params, controller.signal);
      if (request !== sequence) return;
      let grid = container.querySelector('.library-works');
      if (!append || !grid) {
        grid = element('div', 'library-works');
        const total = element('p', 'library-summary', data.pagination.total
          ? `${data.pagination.total}作品` : searchValue ? '一致する作品はありません。' : 'ライブラリは空です。ファイル取り込みでTS・MP4を登録できます。');
        container.replaceChildren(total, grid);
      }
      container.querySelector('.library-more')?.remove();
      for (const work of data.works) grid.append(workCard(work, filter));
      if (data.pagination.hasMore) {
        const more = element('button', 'button library-more', 'さらに表示');
        more.type = 'button';
        more.addEventListener('click', () => {
          page++;
          void loadList(true);
        });
        container.append(more);
      }
    } catch (error) {
      if (error.name === 'AbortError' || request !== sequence) return;
      status.textContent = error.message;
      container.replaceChildren(status);
    }
  }

  async function loadDetail() {
    try {
      const data = await getJson('/api/library/detail.json?' + new URLSearchParams({ id, filter }), controller.signal);
      const back = element('a', 'library-back', '← ライブラリ');
      back.href = libraryHref({ filter });
      if (!data.work) {
        container.replaceChildren(back, element('p', 'library-status', 'この作品はライブラリにありません。'));
        return;
      }
      const work = data.work;
      const header = element('header', 'library-detail-header');
      header.append(element('h2', 'library-detail-title', work.title), element('span', 'library-work-meta', workMeta(work)));
      if (work.tid != null) {
        const series = element('a', 'library-series-link', 'シリーズで見る');
        series.href = '#series?id=' + encodeURIComponent(work.id);
        if (!work.libraryOnly) header.append(series);
      }
      const list = element('ol', 'library-episodes');
      for (const episode of work.episodes) list.append(episodeRow(episode, work));
      container.replaceChildren(back, header, work.episodes.length ? list : element('p', 'library-status', '所持している話はありません。'));
    } catch (error) {
      if (error.name === 'AbortError') return;
      status.textContent = error.message;
      container.replaceChildren(status);
    }
  }

  if (id) void loadDetail();
  else void loadList(false);

  return () => {
    controller.abort();
    window.clearTimeout(searchTimer);
  };
}
