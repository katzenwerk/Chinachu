import { createToastQueue } from './toast-queue.js';
import { MOBILE_QUERY } from './mobile-layout.js';
import { viewportCssPixels } from '../services/ui-scale.js';

const icon = (name, small = false) => `<svg class="icon${small ? ' icon-small' : ''}"><use href="#icon-${name}"></use></svg>`;

import { requestPostProcessingHold } from '../services/auto-ts-analysis-client.js';
import { AUTO_TS_WAIT_REASONS } from '../services/recorded-result-warnings.js';
import { POSTPROCESS_HOLD_HINT, postprocessHoldLabel, postprocessTypeName } from '../services/postprocess-labels.js';
import { cancelTask } from '../services/task-notice.js';

const sprite = `
  <svg class="symbol-sprite" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
    <symbol id="icon-home" viewBox="0 0 24 24"><path d="m3 10 9-7 9 7v10H3zM9 21v-7h6v7"/></symbol>
    <symbol id="icon-guide" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v16m8-16v16"/></symbol>
    <symbol id="icon-record" viewBox="0 0 24 24"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></symbol>
    <symbol id="icon-film" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18m10-18v18M3 8h4m-4 8h4m10-8h4m-4 8h4"/></symbol>
    <symbol id="icon-library" viewBox="0 0 24 24"><path d="M4 4h4v16H4zM10 4h4v16h-4zM15.5 5.2l3.8-1 3.2 15.6-3.8 1z"/></symbol>
    <symbol id="icon-calendar" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/></symbol>
    <symbol id="icon-rule" viewBox="0 0 24 24"><path d="M4 5h16l-6 7v6l-4 2v-8z"/></symbol>
    <symbol id="icon-tasks" viewBox="0 0 24 24"><path d="M3.5 5.5l1.5 1.5 2.5-2.5M3.5 11.5l1.5 1.5 2.5-2.5M3.5 17.5l1.5 1.5 2.5-2.5M11 6h9M11 12h9M11 18h9"/></symbol>
    <symbol id="icon-status" viewBox="0 0 24 24"><path d="M2 12h5l3-8 4 16 3-8h5"/></symbol>
    <symbol id="icon-storage" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 15h10m-2-6h2"/></symbol>
    <symbol id="icon-folder" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></symbol>
    <symbol id="icon-view-list" viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></symbol>
    <symbol id="icon-view-card" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></symbol>
    <symbol id="icon-log" viewBox="0 0 24 24"><path d="M6 3h12v18H6zM9 8h6m-6 4h6m-6 4h4"/></symbol>
    <symbol id="icon-settings" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M10 2h4l1 3 3 1 3-1 2 4-2 2v2l2 2-2 4-3-1-3 1-1 3h-4l-1-3-3-1-3 1-2-4 2-2v-2L1 9l2-4 3 1 3-1z"/></symbol>
    <symbol id="icon-help" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 0 1 6 0c0 2-3 2-3 4m0 3h.01"/></symbol>
    <symbol id="icon-menu" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18m3-13h6m-6 4h6m-6 4h6"/></symbol>
    <symbol id="icon-search" viewBox="0 0 24 24"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></symbol>
    <symbol id="icon-options" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16M8 3v6m8 0v6m-5 0v6"/></symbol>
    <symbol id="icon-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></symbol>
    <symbol id="icon-alert" viewBox="0 0 24 24"><path d="m12 3 10 18H2zM12 9v5m0 4h.01"/></symbol>
    <symbol id="icon-copy" viewBox="0 0 24 24"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></symbol>
    <symbol id="icon-check" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></symbol>
    <symbol id="icon-bell" viewBox="0 0 24 24"><path d="M5 17h14l-2-3V9a5 5 0 0 0-10 0v5zM10 20h4"/></symbol>
    <symbol id="icon-palette" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1-3.7 1.3 1.3 0 0 1 .6-2.3H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8Z"/><circle cx="7.5" cy="10" r=".8"/><circle cx="10" cy="6.7" r=".8"/><circle cx="14" cy="6.7" r=".8"/><circle cx="17" cy="10" r=".8"/></symbol>
    <symbol id="icon-log-out" viewBox="0 0 24 24"><path d="M10 17l5-5-5-5M15 12H3M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/></symbol>
  </svg>`;

const primaryItems = [
  ['home', 'home', 'ホーム'],
  ['guide', 'guide', '番組表'],
  ['search', 'search', '番組検索'],
  ['recording', 'record', '録画中'],
  ['rules', 'rule', 'ルール'],
  ['reserves', 'calendar', '予約一覧'],
  ['conflicts', 'status', 'タイムライン'],
  ['recorded', 'film', '録画結果'],
  ['library', 'library', 'ライブラリ'],
  ['series', 'film', 'シリーズ']
];
const adminItems = [
  ['storage', 'storage', 'ストレージ'],
  ['log', 'log', 'サービスとログ']
];
const SIDEBAR_PIN_STORAGE_KEY = 'chinachu.next.sidebarPinned';

function navItem([route, iconName, label]) {
  const href = route === 'storage' ? '#storage' : `#${route}`;
  const recordingIndicators = route === 'recording'
    ? '<span class="badge nav-count-badge" id="recording-count-badge" hidden></span>'
    : '';
  const recordedIndicators = route === 'recorded'
    ? '<span class="badge nav-count-badge recorded-count-badge" id="recorded-count-badge" hidden><span class="recorded-count-success is-link" data-href="#recorded?results=recorded,deleted,missing"></span><span class="recorded-count-separator" aria-hidden="true">/</span><span class="recorded-count-missed is-link" data-href="#recorded?results=missed"></span></span>'
    : '';
  const reservationIndicators = route === 'reserves'
    ? '<span class="badge nav-count-badge" id="reservation-count-badge" hidden></span>'
    : '';
  const libraryIndicators = route === 'library'
    ? '<span class="badge nav-count-badge recorded-count-badge" id="library-count-badge" hidden><span class="library-count-ts is-link" data-href="#library?kind=ts"></span><span class="recorded-count-separator" aria-hidden="true">/</span><span class="library-count-mp4 is-link" data-href="#library?kind=mp4"></span></span>'
    : '';
  const ruleIndicators = route === 'rules'
    ? '<span class="badge nav-count-badge" id="rule-count-badge" hidden></span>'
    : '';
  const seriesIndicators = route === 'series'
    ? '<span class="badge nav-count-badge recorded-count-badge" id="series-count-badge" hidden><span class="series-count-total is-link" data-href="#series?tab=all"></span><span class="recorded-count-separator" aria-hidden="true">/</span><span class="series-count-attention is-link" data-href="#series?tab=attention"></span></span><span class="nav-status-dot" id="series-attention-dot" aria-hidden="true" hidden></span>'
    : '';
  const storageIndicator = route === 'storage'
    ? '<span class="nav-alert-dot" id="storage-alert-dot" aria-hidden="true" hidden></span>'
    : '';
  const timelineIndicator = route === 'conflicts'
    ? '<span class="nav-alert-dot" id="timeline-conflict-dot" aria-hidden="true" hidden></span>'
    : '';
  // A phone has no version in its menu: the mark leads to 設定 → 基本設定, which shows it.
  const updateIndicator = route === 'settings' ? '<span class="sidebar-update-dot" aria-hidden="true" hidden></span>' : '';
  const statusDot = route === 'recording' || route === 'reserves'
    ? `<span class="nav-status-dot" id="${route === 'recording' ? 'recording' : 'reservation'}-status-dot" aria-hidden="true" hidden></span>`
    : '';
  // Every menu dot sits on the icon's top-right corner, the same place in every sidebar width.
  const iconDot = timelineIndicator || storageIndicator || statusDot || updateIndicator;
  const navIcon = iconDot ? `<span class="nav-icon">${icon(iconName)}${iconDot}</span>` : icon(iconName);
  return `<a class="nav-item" href="${href}" data-route="${route}">${navIcon}<span class="nav-label">${label}</span>${recordingIndicators}${recordedIndicators}${reservationIndicators}${ruleIndicators}${libraryIndicators}${seriesIndicators}</a>`;
}

export function createAppShell(root) {
  const mobile = window.matchMedia(MOBILE_QUERY);
  const desktopSidebar = window.matchMedia('(hover: hover) and (pointer: fine)');
  const readSidebarPinned = () => {
    try {
      return window.localStorage.getItem(SIDEBAR_PIN_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  };
  let sidebarPinned = desktopSidebar.matches && readSidebarPinned();
  const initialSidebar = desktopSidebar.matches && !sidebarPinned ? 'compact' : 'open';
  const initialToggleLabel = desktopSidebar.matches
    ? (sidebarPinned
      ? 'サイドバーの固定を解除。現在：固定表示'
      : 'サイドバーを固定表示。現在：自動収納（ホバーで展開）')
    : 'メニューを閉じる';
  root.innerHTML = `${sprite}
    <header class="app-header">
      <div class="header-heading">
        <button class="icon-button mobile-menu-toggle" type="button" aria-label="全メニューを開く" aria-controls="sidebar" aria-expanded="false"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18"/></svg><span class="header-band-dot" id="mobile-menu-update-dot" aria-hidden="true" hidden></span></button>
        <a class="brand" href="#home" aria-label="Chinachu ホーム">
          <span class="brand-wordmark">Chinachu</span>
          <svg class="brand-thorn" viewBox="0 0 12 18" aria-hidden="true" focusable="false">
            <path d="M2 1V17M2 4.5L10 9 2 13.5"/>
          </svg>
        </a>
        <time class="server-clock is-unsynchronized" aria-label="サーバー時刻を取得中" title="サーバー時刻を取得中&#10;放送波時刻情報を取得中">--:--:--</time>
        <div class="header-page-title"><h1 id="page-title">ストレージ</h1></div>
      </div>
      <div class="header-page-actions" id="header-page-actions"></div>
      <div class="mobile-header-actions" aria-label="ページ操作"></div>
      <form class="header-program-search" id="header-program-search" role="search" aria-label="番組検索" hidden>
        <label class="header-program-search-label"><span class="header-search-caption">番組を検索</span><input type="search" name="q" maxlength="120" placeholder="番組を検索…" autocomplete="off" aria-label="番組名・キーワード"></label>
        <button type="submit" class="header-program-search-button" aria-label="番組を検索" title="番組を検索">${icon('search', true)}</button>
        <div class="header-search-targets" id="header-search-targets" role="listbox" aria-label="探す場所" hidden></div>
      </form>
      <div class="header-common-actions">
        <button class="icon-button recorded-deletion-toggle button-with-spinner is-running" type="button" aria-controls="recorded-deletion-panel" aria-expanded="false" hidden>
          <span class="recorded-deletion-label">削除処理中</span><span class="recorded-deletion-count"></span>
        </button>
        <details class="header-auto-ts" hidden>
          <summary class="header-band-icon header-task-icon" aria-label="後処理" title="後処理"><span class="header-task-glyph">${icon('tasks')}<span class="header-band-dot" hidden></span></span><span class="header-task-summary">後処理</span></summary>
          <div class="header-auto-ts-panel">
            <div class="header-task-heading"><strong>後処理</strong><span class="header-task-held" hidden>全体停止中</span></div>
            <ul class="header-task-list"></ul>
            <p class="header-auto-ts-error" role="status"></p>
            <div class="header-auto-ts-actions">
              <a class="header-auto-ts-issues" href="#recorded?tsIssues=1" hidden></a>
              <button class="button header-task-hold" type="button" title="${POSTPROCESS_HOLD_HINT}" hidden>${postprocessHoldLabel(false)}</button>
            </div>
            <a class="header-task-link" href="#log?tab=task">後処理の画面を開く</a>
          </div>
        </details>
        <button class="icon-button header-logout-button" id="header-logout" type="button" aria-label="ログアウト" title="ログアウト" hidden>${icon('log-out')}</button>
        <button class="icon-button" id="palette-toggle" type="button" aria-label="カラーテーマを選択" title="カラーテーマ" aria-controls="palette-menu" aria-expanded="false" aria-haspopup="dialog">${icon('palette')}</button>
        <button class="icon-button notification-button" id="notification-button" type="button" aria-label="通知" title="通知" aria-controls="notification-panel" aria-expanded="false">${icon('bell')}<span class="notification-count" hidden></span></button>
      </div>
    </header>
    <div class="app-shell" id="app-shell" data-sidebar="${initialSidebar}">
      <div class="sidebar-track"><aside class="sidebar" id="sidebar" aria-label="メインメニュー">
        <div class="sidebar-control-row">
          <button class="sidebar-toggle" id="sidebar-toggle" type="button" aria-controls="sidebar" aria-expanded="${initialSidebar === 'open'}" aria-label="${initialToggleLabel}" title="${initialToggleLabel}">${icon('menu')}<span class="nav-status-dot" id="sidebar-toggle-update-dot" aria-hidden="true" hidden></span></button>
          <button class="sidebar-version" id="sidebar-version" type="button" hidden disabled><span class="sidebar-version-text"></span><span class="sidebar-update-dot" aria-hidden="true" hidden></span></button>
        </div>
        <nav class="sidebar-nav">${primaryItems.map(navItem).join('')}</nav>
        <div class="sidebar-separator"></div>
        <nav class="sidebar-nav">${adminItems.map(navItem).join('')}</nav>
        <button class="button mobile-drawer-close mobile-only" type="button">メニューを閉じる</button>
        <div class="sidebar-bottom"><div class="sidebar-separator"></div><a class="nav-item" href="#help" target="_blank" rel="noopener" data-route="help" title="ヘルプ（別タブで開く）">${icon('help')}<span class="nav-label">ヘルプ ↗</span></a>${navItem(['settings','settings','設定'])}</div>
      </aside></div>
      <main class="page-scroll" tabindex="0" aria-labelledby="page-title">
        <div class="main-content"><div id="page-outlet"></div></div>
      </main>
    </div>
    <div class="mobile-page-toolbar"></div>
    <div class="palette-menu" id="palette-menu" role="dialog" aria-labelledby="palette-title" hidden></div>
    <button class="mobile-drawer-backdrop" type="button" aria-label="メニューを閉じる" hidden></button>
    <nav class="mobile-bottom-nav" aria-label="主要ページ">${[['home','home','ホーム'],['guide','guide','番組表'],['reserves','calendar','予約'],['rules','rule','ルール'],['recorded','film','録画結果']].map(([route, name, label]) => `<a href="#${route}" data-route="${route}">${icon(name)}<span>${label}</span></a>`).join('')}</nav>
    <div class="wui-connection-overlay" id="wui-connection-overlay" role="alertdialog" aria-modal="true" aria-labelledby="wui-connection-title" hidden>
      <div class="wui-connection-message">
        <h2 id="wui-connection-title">WUIに接続できません</h2>
        <p class="wui-connection-detail">再接続を確認しています…</p>
        <div class="wui-connection-actions" hidden>
          <button class="button wui-connection-retry" type="button">接続を再確認</button>
          <button class="button wui-connection-reload" type="button">画面を再読み込み</button>
        </div>
      </div>
    </div>
    <aside class="notification-panel" id="notification-panel" aria-label="通知" hidden>
      <section><h2>未解決の警告</h2><div class="notification-issues"></div></section>
      <section><h2>最近の動作</h2><div class="notification-activities"></div></section>
    </aside>
    <aside class="notification-panel" id="recorded-deletion-panel" aria-labelledby="recorded-deletion-heading" hidden>
      <section><h2 id="recorded-deletion-heading">録画の削除状況</h2><ul></ul></section>
    </aside>
    <div class="sidebar-toggle-tooltip" id="sidebar-toggle-tooltip" role="tooltip" hidden><strong></strong><span></span></div>
    <div class="toast" id="toast" role="status" aria-live="polite"></div>`;

  const shell = root.querySelector('#app-shell');
  const sidebar = root.querySelector('#sidebar');
  const toggle = root.querySelector('#sidebar-toggle');
  const toggleTooltip = root.querySelector('#sidebar-toggle-tooltip');
  const headerSearch = root.querySelector('#header-program-search');
  const headerSearchInput = headerSearch.querySelector('input');
  const headerSearchButton = headerSearch.querySelector('button');
  const narrowSearch = window.matchMedia('(max-width: 1250px)');
  headerSearchButton.addEventListener('click', event => {
    if ((!mobile.matches && !narrowSearch.matches) || headerSearch.classList.contains('is-expanded')) return;
    event.preventDefault();
    headerSearch.classList.add('is-expanded');
    headerSearchInput.focus();
  });
  // The header field never waits for a button. On 番組表 typing moves to 番組検索; on ホーム it lists where to look,
  // and the chosen page opens with the words in its own filter field, ready to keep typing.
  const SEARCH_TARGETS = [
    { route: 'series', place: 'シリーズ', verb: '絞り込み', href: query => `#series?search=${encodeURIComponent(query)}` },
    { route: 'recorded', place: '録画結果', verb: '絞り込み', href: query => `#recorded?search=${encodeURIComponent(query)}` },
    { route: 'reserves', place: '予約', verb: '絞り込み', href: query => `#reserves?search=${encodeURIComponent(query)}` },
    { route: 'rules', place: 'ルール', verb: '絞り込み', href: query => `#rules?search=${encodeURIComponent(query)}` },
    { route: 'search', place: '番組表', verb: '探す', href: query => `#search?q=${encodeURIComponent(query)}` }
  ];
  const headerSearchTargets = headerSearch.querySelector('#header-search-targets');
  let headerSearchTimer = null;
  let headerSearchComposing = false;
  let searchHandoff = null;
  let targetIndex = 0;
  const listsTargets = () => activeRoute === 'home';
  // Typing on the guide moves to programme search a moment later; leaving the field first cancels it.
  const cancelHeaderSearchTimer = () => {
    window.clearTimeout(headerSearchTimer);
    headerSearchTimer = null;
  };
  const openSearchTarget = target => {
    cancelHeaderSearchTimer();
    const query = headerSearchInput.value.trim();
    closeSearchTargets();
    headerSearch.classList.remove('is-expanded');
    searchHandoff = target.route;
    window.location.hash = query ? target.href(query) : `#${target.route}`;
  };
  function closeSearchTargets() {
    headerSearchTargets.hidden = true;
    headerSearchInput.removeAttribute('aria-activedescendant');
  }
  function renderSearchTargets() {
    const query = headerSearchInput.value.trim();
    if (!listsTargets() || !query) { closeSearchTargets(); return; }
    targetIndex = Math.min(targetIndex, SEARCH_TARGETS.length - 1);
    headerSearchTargets.replaceChildren(...SEARCH_TARGETS.map((target, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'header-search-target';
      option.id = `header-search-target-${target.route}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === targetIndex));
      option.tabIndex = -1;
      const place = document.createElement('strong');
      place.textContent = target.place;
      const words = document.createElement('span');
      words.className = 'header-search-target-words';
      words.textContent = `「${query}」`;
      option.append(place, 'で', words, `を${target.verb}`);
      option.setAttribute('aria-label', option.textContent);
      option.addEventListener('pointerdown', event => event.preventDefault());
      option.addEventListener('click', () => openSearchTarget(target));
      return option;
    }));
    headerSearchTargets.hidden = false;
    headerSearchInput.setAttribute('aria-activedescendant', `header-search-target-${SEARCH_TARGETS[targetIndex].route}`);
  }
  headerSearch.addEventListener('submit', event => {
    event.preventDefault();
    openSearchTarget(listsTargets() ? SEARCH_TARGETS[targetIndex] : SEARCH_TARGETS.at(-1));
  });
  headerSearchInput.addEventListener('compositionstart', () => { headerSearchComposing = true; });
  headerSearchInput.addEventListener('compositionend', () => { headerSearchComposing = false; headerSearchInput.dispatchEvent(new Event('input')); });
  headerSearchInput.addEventListener('input', event => {
    cancelHeaderSearchTimer();
    if (listsTargets()) { targetIndex = 0; renderSearchTargets(); return; }
    if (headerSearchComposing || event.isComposing || !headerSearchInput.value.trim()) return;
    headerSearchTimer = window.setTimeout(() => openSearchTarget(SEARCH_TARGETS.at(-1)), 400);
  });
  headerSearchInput.addEventListener('focus', renderSearchTargets);
  headerSearchInput.addEventListener('keydown', event => {
    if (headerSearchTargets.hidden || event.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    event.preventDefault();
    targetIndex = (targetIndex + (event.key === 'ArrowDown' ? 1 : -1) + SEARCH_TARGETS.length) % SEARCH_TARGETS.length;
    renderSearchTargets();
  });
  headerSearch.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    cancelHeaderSearchTimer();
    if (!headerSearchTargets.hidden) { closeSearchTargets(); return; }
    headerSearch.classList.remove('is-expanded');
    headerSearchButton.focus();
  });
  document.addEventListener('pointerdown', event => {
    if (headerSearch.contains(event.target)) return;
    cancelHeaderSearchTimer();
    headerSearch.classList.remove('is-expanded');
    closeSearchTargets();
  });
  const paletteToggle = root.querySelector('#palette-toggle');
  const paletteMenu = root.querySelector('#palette-menu');
  const theme = window.chinachuTheme;
  paletteMenu.innerHTML = '<div class="palette-heading"><h2 id="palette-title">カラーテーマ</h2><div class="palette-modes" role="group" aria-label="明るさ"></div></div><div class="palette-grid" role="group" aria-label="テーマ"></div>';
  const modeChoices = ['light', 'dark'].map(mode => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = mode === 'light' ? 'ライト' : 'ダーク';
    button.dataset.themeMode = mode;
    button.addEventListener('click', () => theme.set({ ...theme.get(), mode }));
    paletteMenu.querySelector('.palette-modes').append(button);
    return button;
  });
  const swatchKeys = ['bg', 'text', 'base', 'main-light', 'accent', 'sub-light'];
  const paletteChoices = theme.palettes.map(([id, name]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'palette-card';
    button.dataset.paletteChoice = id;
    button.innerHTML = '<span class="palette-name"></span><span class="palette-swatches" aria-hidden="true">' + '<i></i>'.repeat(6) + '</span>';
    button.firstElementChild.textContent = name;
    paletteMenu.querySelector('.palette-grid').append(button);
    button.addEventListener('click', () => theme.set({ ...theme.get(), palette: id }));
    return button;
  });
  function updateThemeControls() {
    const { palette, mode } = theme.get();
    for (const button of modeChoices) button.setAttribute('aria-pressed', String(button.dataset.themeMode === mode));
    for (const button of paletteChoices) {
      const id = button.dataset.paletteChoice;
      button.setAttribute('aria-pressed', String(id === palette));
      button.querySelectorAll('.palette-swatches i').forEach((swatch, index) => {
        swatch.style.backgroundColor = `var(--palette-${id}-${swatchKeys[index]}-${mode})`;
      });
    }
  }
  function closePaletteMenu(restoreFocus = false) {
    const wasOpen = !paletteMenu.hidden;
    paletteMenu.hidden = true;
    paletteToggle.setAttribute('aria-expanded', 'false');
    if (wasOpen && restoreFocus) paletteToggle.focus({ preventScroll: true });
  }
  function positionPaletteMenu() {
    if (paletteMenu.hidden) return;
    const anchor = paletteToggle.getBoundingClientRect();
    const rect = paletteMenu.getBoundingClientRect();
    const x = Math.max(8, Math.min(anchor.right - rect.width, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - rect.height - 8));
    paletteMenu.style.left = viewportCssPixels(x);
    paletteMenu.style.top = viewportCssPixels(y);
  }
  paletteToggle.addEventListener('click', () => {
    if (!paletteMenu.hidden) { closePaletteMenu(true); return; }
    closeNotifications();
    updateThemeControls();
    paletteMenu.hidden = false;
    paletteToggle.setAttribute('aria-expanded', 'true');
    positionPaletteMenu();
    paletteChoices.find(button => button.getAttribute('aria-pressed') === 'true')?.focus({ preventScroll: true });
  });
  paletteMenu.addEventListener('keydown', event => {
    const buttons = [...modeChoices, ...paletteChoices];
    const index = buttons.indexOf(document.activeElement);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
        (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus({ preventScroll: true });
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); closePaletteMenu(true);
    }
  });
  document.addEventListener('pointerdown', event => {
    if (!paletteMenu.contains(event.target) && !paletteToggle.contains(event.target)) closePaletteMenu();
  });
  window.addEventListener('resize', positionPaletteMenu);
  window.addEventListener('chinachu-theme-change', updateThemeControls);
  updateThemeControls();
  const notificationButton = root.querySelector('#notification-button');
  const logoutButton = root.querySelector('#header-logout');
  const notificationPanel = root.querySelector('#notification-panel');
  const deletionButton = root.querySelector('.recorded-deletion-toggle');
  const deletionCount = deletionButton.querySelector('.recorded-deletion-count');
  const deletionPanel = root.querySelector('#recorded-deletion-panel');
  const deletionList = deletionPanel.querySelector('ul');
  const header = root.querySelector('.app-header');
  const headerActions = root.querySelector('#header-page-actions');
  const mobileHeaderActions = root.querySelector('.mobile-header-actions');
  const commonActions = root.querySelector('.header-common-actions');
  const tsHeader = root.querySelector('.header-auto-ts');
  const taskIcon = tsHeader.querySelector('.header-task-icon');
  const taskDot = taskIcon.querySelector('.header-band-dot');
  const taskSummary = taskIcon.querySelector('.header-task-summary');
  const taskHeld = tsHeader.querySelector('.header-task-held');
  const taskList = tsHeader.querySelector('.header-task-list');
  const issueLink = tsHeader.querySelector('.header-auto-ts-issues');
  const tsError = tsHeader.querySelector('.header-auto-ts-error');
  const holdButton = tsHeader.querySelector('.header-task-hold');
  let taskMonitor = null;
  let taskVisible = false;
  const syncTaskHeader = () => {
    tsHeader.hidden = !taskVisible;
    if (tsHeader.hidden) { cancelTsClose(); tsHeader.open = false; }
  };
  const fineHover = window.matchMedia('(hover: hover) and (pointer: fine)');
  let tsCloseTimer = null;
  const cancelTsClose = () => {
    if (tsCloseTimer === null) return;
    clearTimeout(tsCloseTimer);
    tsCloseTimer = null;
  };
  tsHeader.addEventListener('mouseenter', () => {
    if (mobile.matches || !fineHover.matches) return;
    cancelTsClose();
    tsHeader.open = true;
  });
  tsHeader.addEventListener('mouseleave', () => {
    if (mobile.matches || !fineHover.matches || !tsHeader.open) return;
    cancelTsClose();
    tsCloseTimer = setTimeout(() => {
      tsCloseTimer = null;
      tsHeader.open = false;
    }, 1000);
  });
  document.addEventListener('pointerdown', event => {
    if (!tsHeader.open || tsHeader.contains(event.target)) return;
    cancelTsClose();
    tsHeader.open = false;
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !tsHeader.open) return;
    cancelTsClose();
    tsHeader.open = false;
  });
  tsHeader.querySelectorAll('a').forEach(link => link.addEventListener('click', event => {
    event.stopPropagation();
    cancelTsClose();
    tsHeader.open = false;
  }));
  let holdPending = false;
  holdButton.addEventListener('click', async () => {
    if (holdPending || !taskMonitor) return;
    holdPending = true;
    holdButton.disabled = true;
    tsError.textContent = '';
    try {
      const hold = await requestPostProcessingHold(taskMonitor.hold?.held !== true);
      renderTaskStatus({ ...taskMonitor, hold });
    } catch (error) { tsError.textContent = error.message; }
    finally { holdPending = false; holdButton.disabled = false; }
  });
  // Work the user registered can be cancelled until it starts, from wherever it is listed.
  function cancelTaskButton(row) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button header-task-cancel';
    button.textContent = '取り消す';
    button.addEventListener('click', async event => {
      event.stopPropagation();
      button.disabled = true;
      tsError.textContent = '';
      try { await cancelTask(row); }
      catch (error) { tsError.textContent = error.message; button.disabled = false; }
    });
    return button;
  }
  function taskRow(row, monitor) {
    const item = document.createElement('li');
    const line = document.createElement('div');
    line.className = 'header-task-row';
    const name = document.createElement('span');
    name.textContent = postprocessTypeName(row.type);
    const state = document.createElement('span');
    state.className = 'header-task-state';
    const parts = [];
    if (Number.isFinite(row.remaining) && row.remaining > 0) parts.push(`${row.remaining}件`);
    const auto = row.type === 'ts' ? monitor.auto : null;
    if (row.state === 'running') parts.push('実行中');
    else if (row.state === 'held') parts.push('停止中');
    else if (auto && AUTO_TS_WAIT_REASONS[auto.state] && row.state !== 'idle') parts.push(AUTO_TS_WAIT_REASONS[auto.state]);
    else if (row.state === 'waiting') parts.push('待機中');
    const failed = Number(auto?.counts?.failed) || 0;
    if (failed > 0) parts.push(`失敗 ${failed}件`);
    state.textContent = parts.join('・');
    line.append(name, state);
    item.append(line);
    if (row.cancellable && (row.jobId || row.batchId)) item.append(cancelTaskButton(row));
    const current = row.type === 'ts' ? monitor.currentTs : null;
    if (current) {
      const title = document.createElement('p');
      title.className = 'header-task-current';
      const size = Number(current.size);
      const percent = current.mode === 'auto' && size > 0
        ? Math.min(100, Math.floor(100 * (Number(current.bytesRead) || 0) / size)) : null;
      title.textContent = `${current.title || '対象ファイル確認中'}${percent === null ? '' : `（${percent}%）`}`;
      item.append(title);
      if (percent !== null) {
        const progress = document.createElement('progress');
        progress.max = 100;
        progress.value = percent;
        item.append(progress);
      }
    }
    return item;
  }
  function renderTaskStatus(monitor) {
    taskMonitor = monitor;
    const queues = Array.isArray(monitor?.queues) ? monitor.queues : [];
    const auto = monitor?.auto?.enabled === true ? monitor.auto : null;
    const failed = Number(auto?.counts?.failed) || 0;
    // A TS row with only failures stays visible: those files need a look.
    const rows = queues.filter(row => row && (row.state !== 'idle' || (row.type === 'ts' && (failed > 0 || monitor.currentTs))));
    const open = queues.filter(row => row && row.state !== 'idle');
    const count = open.reduce((total, row) => total + (Number.isFinite(row.remaining) ? row.remaining : 0), 0);
    const running = open.some(row => row.state === 'running');
    const held = monitor?.hold?.held === true;
    taskVisible = open.length > 0 || auto !== null || held;
    // Icon only: a dot means work exists, a spinning dot means it is running,
    // amber means held. Counts live in the panel and the title.
    taskIcon.classList.toggle('is-running', running && !held);
    taskDot.classList.toggle('is-held', held);
    taskDot.hidden = open.length === 0 && !held;
    const stateText = held ? '全体停止中' : running ? '実行中' : open.length ? '待機中' : '';
    const label = open.length ? `後処理 ${count}件・${stateText}` : held ? '後処理 全体停止中' : '後処理 待っている処理なし';
    taskIcon.title = label;
    taskIcon.setAttribute('aria-label', label);
    taskSummary.textContent = label;
    taskHeld.hidden = !held;
    if (rows.length) taskList.replaceChildren(...rows.map(row => taskRow(row, monitor)));
    else {
      const empty = document.createElement('li');
      empty.className = 'header-task-empty';
      empty.textContent = '待っている処理はありません';
      taskList.replaceChildren(empty);
    }
    const counts = auto?.counts || {};
    const issues = Number(Number.isFinite(counts.openIssues) ? counts.openIssues : counts.suspect) || 0;
    issueLink.hidden = issues <= 0;
    issueLink.textContent = issues > 0 ? `DROP／TS異常 ${issues}件を表示` : '';
    holdButton.hidden = monitor?.hold?.postProcessingHoldVersion !== 1;
    holdButton.textContent = postprocessHoldLabel(held);
    if (!holdPending) tsError.textContent = auto?.error || '';
    syncTaskHeader();
  }
  const mobileToolbar = root.querySelector('.mobile-page-toolbar');
  const menuToggle = root.querySelector('.mobile-menu-toggle');
  const drawerBackdrop = root.querySelector('.mobile-drawer-backdrop');
  const pageScroll = root.querySelector('.page-scroll');
  const bottomNav = root.querySelector('.mobile-bottom-nav');
  let drawerOpen = false;
  let activeRoute = null;
  let mobilePanelOpen = false;

  // The mobile keyboard can shrink the visual viewport without changing dvh.
  const viewport = window.visualViewport;
  let previousHeight;
  function syncVisualHeight() {
    const height = mobile.matches && viewport?.scale === 1 ? viewport.height : null;
    root.style.setProperty('--wui-visual-height', height === null ? '' : viewportCssPixels(height));
    const focused = document.activeElement;
    if (height !== null && height < previousHeight && pageScroll.contains(focused) &&
        focused.matches('input, textarea, [contenteditable="true"]')) {
      focused.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
    previousHeight = height ?? undefined;
  }
  viewport?.addEventListener('resize', syncVisualHeight);
  window.addEventListener('resize', syncVisualHeight);
  mobile.addEventListener('change', syncVisualHeight);
  syncVisualHeight();

  function closeMobilePageToolbar(restoreFocus = false) {
    if (!mobilePanelOpen) return;
    mobilePanelOpen = false;
    mobileToolbar.classList.remove('is-open');
    const expanded = mobileHeaderActions.querySelector('[aria-expanded="true"]');
    expanded?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) expanded?.focus();
  }

  function openMobilePageToolbar(button, focusSelector = null, view = 'all') {
    if (mobilePanelOpen && button.getAttribute('aria-expanded') === 'true') {
      closeMobilePageToolbar(true);
      return;
    }
    closeNotifications();
    mobileHeaderActions.querySelectorAll('[aria-expanded]').forEach(item => item.setAttribute('aria-expanded', 'false'));
    mobilePanelOpen = true;
    mobileToolbar.dataset.view = view;
    mobileToolbar.classList.add('is-open');
    button.setAttribute('aria-expanded', 'true');
    if (focusSelector) headerActions.querySelector(focusSelector)?.focus({ preventScroll: true });
  }

  function mobileActionButton(name, label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `icon-button mobile-page-action is-${name}`;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = icon(name === 'calendar' ? 'calendar' : name === 'search' ? 'search' : 'options');
    return button;
  }

  function syncMobilePageActions() {
    closeMobilePageToolbar();
    mobileHeaderActions.replaceChildren();
    const searchOnly = headerActions.querySelector('.program-search-header,.rules-header-controls,.reserves-header-toolbar') !== null;
    const recordedActions = headerActions.querySelector('.recorded-header-toolbar') !== null;
    const seriesActions = headerActions.querySelector('.series-header-toolbar') !== null;
    mobileHeaderActions.classList.toggle('is-search-only', searchOnly);
    mobileHeaderActions.classList.toggle('is-recorded-actions', recordedActions);
    mobileHeaderActions.classList.toggle('is-series-actions', seriesActions);
    const pageSearch = headerActions.querySelector('input[type="search"]');
    const guideDate = headerActions.querySelector('.guide-date-controls input[type="date"]');
    if (pageSearch) {
      const searchButton = mobileActionButton('search', 'このページを検索');
      searchButton.setAttribute('aria-controls', 'header-page-actions');
      searchButton.setAttribute('aria-expanded', 'false');
      const syncActive = () => searchButton.classList.toggle('is-active', pageSearch.value.trim() !== '');
      pageSearch.addEventListener('input', syncActive);
      syncActive();
      window.requestAnimationFrame(syncActive);
      searchButton.addEventListener('click', () => openMobilePageToolbar(searchButton, 'input[type="search"]', recordedActions ? 'search' : 'all'));
      mobileHeaderActions.append(searchButton);
      if (searchHandoff && searchHandoff === activeRoute) {
        searchHandoff = null;
        // After the page has filled the field in: open its controls if folded and put the cursor at the end.
        window.requestAnimationFrame(() => {
          if (mobile.matches) openMobilePageToolbar(searchButton, 'input[type="search"]', 'all');
          else {
            const folded = pageSearch.closest('details');
            if (folded) folded.open = true;
            pageSearch.focus({ preventScroll: true });
          }
          const end = pageSearch.value.length;
          pageSearch.setSelectionRange(end, end);
        });
      }
    }
    if (guideDate) {
      const dateButton = mobileActionButton('calendar', '番組表の日付を選択');
      const dateLabel = document.createElement('span');
      dateLabel.className = 'mobile-action-date';
      const syncDate = () => {
        const [, month = '', day = ''] = guideDate.value.split('-');
        dateLabel.textContent = month && day ? `${Number(month)}/${Number(day)}` : '';
        dateButton.setAttribute('aria-label', `番組表の日付を選択、現在 ${dateLabel.textContent || '未選択'}`);
      };
      guideDate.addEventListener('input', syncDate);
      guideDate.addEventListener('change', syncDate);
      syncDate();
      dateButton.append(dateLabel);
      dateButton.addEventListener('click', () => {
        closeNotifications();
        closeMobilePageToolbar();
        try { guideDate.showPicker(); } catch (_) { guideDate.click(); }
      });
      mobileHeaderActions.append(dateButton);
    }
    if (headerActions.children.length && !searchOnly) {
      const optionsButton = mobileActionButton('options', headerActions.querySelector('.recorded-header-toolbar') ? '録画結果操作' : 'ページの表示と操作');
      optionsButton.setAttribute('aria-controls', 'header-page-actions');
      optionsButton.setAttribute('aria-expanded', 'false');
      optionsButton.addEventListener('click', () => openMobilePageToolbar(optionsButton, null, recordedActions ? 'actions' : 'all'));
      if (recordedActions || seriesActions) mobileHeaderActions.prepend(optionsButton);
      else mobileHeaderActions.append(optionsButton);
    }
  }
  function closeDrawer(restoreFocus = false) {
    closePaletteMenu();
    drawerOpen = false;
    shell.classList.remove('is-mobile-menu-open');
    drawerBackdrop.hidden = true;
    menuToggle.setAttribute('aria-expanded', 'false');
    sidebar.inert = mobile.matches;
    pageScroll.inert = false;
    bottomNav.inert = false;
    if (restoreFocus) menuToggle.focus();
  }
  function syncMobileLayout() {
    closeDrawer();
    cancelTsClose();
    tsHeader.open = false;
    if (mobile.matches) {
      mobileToolbar.append(headerActions);
      header.insertBefore(headerSearch, commonActions);
      notificationPanel.prepend(tsHeader);
    } else {
      header.insertBefore(headerActions, commonActions);
      header.insertBefore(headerSearch, commonActions);
      commonActions.prepend(tsHeader);
    }
  }
  menuToggle.addEventListener('click', () => {
    if (drawerOpen) { closeDrawer(true); return; }
    closeNotifications();
    closeMobilePageToolbar();
    drawerOpen = true;
    shell.classList.add('is-mobile-menu-open');
    sidebar.inert = false;
    pageScroll.inert = true;
    bottomNav.inert = true;
    drawerBackdrop.hidden = false;
    menuToggle.setAttribute('aria-expanded', 'true');
    sidebar.querySelector('a').focus();
  });
  drawerBackdrop.addEventListener('click', () => closeDrawer(true));
  root.querySelector('.mobile-drawer-close').addEventListener('click', () => closeDrawer(true));
  sidebar.addEventListener('click', event => {
    // A count that names its own list (the series' 要確認, the recorded or missed results) opens that list.
    const count = event.target.closest('.nav-item [data-href]');
    if (count) {
      event.preventDefault();
      window.location.hash = count.dataset.href;
    }
    if (mobile.matches && event.target.closest('a')) closeDrawer(true);
  });
  document.addEventListener('keydown', event => {
    if (!drawerOpen) return;
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(true); }
    if (event.key === 'Tab') {
      const focusable = [menuToggle, ...sidebar.querySelectorAll('a,button')].filter(element => element.getClientRects().length);
      const index = focusable.indexOf(document.activeElement);
      event.preventDefault();
      focusable[(index + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length].focus();
    }
  });
  mobile.addEventListener('change', syncMobileLayout);
  syncMobileLayout();
  root.addEventListener('click', event => {
    if (!mobile.matches) return;
    const warning = event.target.closest('.storage-warning');
    if (!warning) return;
    event.preventDefault();
    event.stopPropagation();
    warning.tabIndex = 0;
    warning.focus();
  }, true);
  const notificationCount = notificationButton.querySelector('.notification-count');
  const connectionOverlay = root.querySelector('#wui-connection-overlay');
  const connectionTitle = connectionOverlay.querySelector('#wui-connection-title');
  const connectionDetail = connectionOverlay.querySelector('.wui-connection-detail');
  const connectionActions = connectionOverlay.querySelector('.wui-connection-actions');
  let connectionRetryHandler = null;
  let sidebarHovered = false;
  let sidebarKeyboardPreview = false;
  let suppressSidebarPreview = desktopSidebar.matches && !sidebarPinned;
  let suppressSidebarFocusPreview = desktopSidebar.matches && !sidebarPinned;
  let suppressSidebarToggleHover = desktopSidebar.matches;
  let suppressSidebarToggleFocus = desktopSidebar.matches;
  const toast = root.querySelector('#toast');
  let toastDialog = null;
  function restoreToast() {
    if (!toastDialog) return;
    toastDialog.removeEventListener('close', restoreToast);
    toastDialog = null;
    root.append(toast);
  }
  const toastQueue = createToastQueue({
    show({ message, level }) {
      // A native modal sits above the shell. Keep the same toast visible and
      // available to assistive technology inside the active modal.
      const currentModal = [...document.querySelectorAll('dialog:modal')].at(-1);
      if (currentModal && currentModal !== toastDialog) {
        restoreToast();
        toastDialog = currentModal;
        toastDialog.append(toast);
        toastDialog.addEventListener('close', restoreToast);
      }
      const markerLevel = level === 'warning' ? 'warning' : (level === 'error' || level === 'low' ? 'error' : 'activity');
      toast.replaceChildren();
      toast.classList.remove('has-thumbnail', 'has-task-icon', 'is-clickable');
      if (message && typeof message === 'object') {
        const content = document.createElement(message.openTasks || message.onOpen ? 'button' : message.href ? 'a' : 'div');
        content.className = 'toast-content';
        if (message.openTasks || message.onOpen) {
          content.type = 'button';
          content.addEventListener('click', event => {
            // Not an outside click for the notifications panel this opens.
            event.stopPropagation();
            toastQueue.dismiss();
            if (message.openTasks) openTaskPanel(); else message.onOpen();
          });
          toast.classList.add('is-clickable');
        } else if (message.href) {
          content.href = message.href;
          toast.classList.add('is-clickable');
        }
        if (message.taskIcon) {
          // The same picture as the post-processing button, so the notice points at it.
          const tile = document.createElement('span');
          tile.className = 'toast-task-icon';
          tile.innerHTML = icon('tasks');
          content.append(tile);
          toast.classList.add('has-task-icon');
        } else if (message.thumbnailUrl) {
          const image = document.createElement('img');
          image.className = 'toast-thumbnail';
          image.src = message.thumbnailUrl;
          image.alt = '';
          image.addEventListener('error', () => {
            if (!image.isConnected || !toast.contains(image)) return;
            image.remove();
            toast.classList.remove('has-thumbnail');
          }, { once: true });
          content.append(image);
          toast.classList.add('has-thumbnail');
        }
        const copy = document.createElement('span');
        copy.className = 'toast-copy';
        const heading = document.createElement('strong');
        heading.textContent = message.heading || '録画が完了しました';
        const title = document.createElement('span');
        title.textContent = message.title || message.text || '';
        copy.append(heading, title);
        if (message.subtitle) {
          const subtitle = document.createElement('small');
          subtitle.textContent = message.subtitle;
          copy.append(subtitle);
        }
        content.append(copy);
        toast.append(content);
      } else {
        toast.textContent = String(message || '');
      }
      toast.classList.toggle('is-warning', markerLevel === 'warning');
      toast.classList.toggle('is-error', markerLevel === 'error');
      toast.classList.add('is-visible');
    },
    hide() {
      toast.classList.remove('is-visible');
      restoreToast();
    }
  });
  let notificationPulseToken = 0;
  let currentNotificationIssues = [];
  let currentConnectionState = null;
  let currentRestartState = null;
  const serverClock = root.querySelector('.server-clock');
  let serverClockSync = null;
  let serverClockTimer = null;

  function formatServerClock(at, timeZone, timezoneOffsetMinutes) {
    if (timeZone) {
      try {
        return new Intl.DateTimeFormat('ja-JP', {
          timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
        }).format(new Date(at));
      } catch (_) {}
    }
    const offset = Number.isFinite(timezoneOffsetMinutes) ? timezoneOffsetMinutes : 0;
    const local = new Date(at - offset * 60000);
    return [local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds()]
      .map(value => String(value).padStart(2, '0')).join(':');
  }

  function formatBroadcastClockObservedAt(value) {
    const observedAt = new Date(value);
    if (Number.isNaN(observedAt.getTime())) return null;
    return observedAt.toLocaleString('ja-JP', {
      timeZone: 'Asia/Tokyo', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
  }

  function describeBroadcastClock(clockState) {
    if (clockState?.status === 'loading') {
      return 'サーバー時刻を取得中\n放送波時刻情報を取得中';
    }
    if (clockState?.status !== 'ready') {
      return 'サーバー時刻を同期できません\n放送波時刻情報を取得できません';
    }
    const clock = clockState.data?.broadcastClock;
    if (!clock || clock.available !== true) {
      return clock?.status === 'unobserved' ? '放送波時刻は未観測' : '放送波時刻情報を取得できません';
    }
    const success = clock?.lastSuccess;
    const diffMs = success?.diffMs;
    const observedAt = formatBroadcastClockObservedAt(success?.observedAt);
    if (!Number.isFinite(diffMs) || observedAt === null) {
      return `放送波時刻は未観測${clock?.status === 'disabled' ? '\n定期観測は無効です' : clock?.status === 'failed' ? '\n直近の観測に失敗しています' : ''}`;
    }
    const diffSeconds = diffMs / 1000;
    const signedDifference = `${diffSeconds > 0 ? '+' : ''}${diffSeconds.toFixed(3)}秒`;
    const direction = diffMs < 0 ? 'サーバーが遅い' : diffMs > 0 ? 'サーバーが進んでいる' : '差なし';
    return [
      '放送波との時刻差（最終成功観測値）',
      `${signedDifference}（${direction}）`,
      `最終観測：${observedAt}`,
      ...(clock.status === 'disabled' ? ['定期観測は無効です'] : []),
      ...(clock.status === 'failed' ? ['直近の観測に失敗しています'] : [])
    ].join('\n');
  }

  function renderServerClock() {
    clearTimeout(serverClockTimer);
    serverClockTimer = null;
    if (!serverClockSync) {
      serverClock.textContent = '--:--:--';
      serverClock.classList.add('is-unsynchronized');
      serverClock.setAttribute('aria-label', 'サーバー時刻を同期できません');
      serverClock.removeAttribute('datetime');
      return;
    }
    const elapsed = performance.now() - serverClockSync.synchronizedAtPerformanceMs;
    const serverNow = serverClockSync.synchronizedServerTimeMs + elapsed;
    serverClock.textContent = formatServerClock(serverNow, serverClockSync.timeZone, serverClockSync.timezoneOffsetMinutes);
    serverClock.classList.remove('is-unsynchronized');
    serverClock.dateTime = new Date(serverNow).toISOString();
    serverClock.setAttribute('aria-label', `サーバー時刻 ${serverClock.textContent}`);
    serverClockTimer = setTimeout(renderServerClock, Math.max(100, 1020 - (serverNow % 1000)));
  }

  fetch('/api/diagnostics.json', {
    headers: { Accept: 'application/json' }
  }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }).then(report => {
    const version = report?.basic?.data?.chinachuVersion;
    if (typeof version !== 'string' || version.trim() === '') return;
    const versionElement = root.querySelector('#sidebar-version');
    versionElement.querySelector('.sidebar-version-text').textContent = version;
    versionElement.hidden = false;
  }).catch(() => {});

  function updateSidebarToggle(expanded) {
    toggle.setAttribute('aria-expanded', String(expanded));
    const action = desktopSidebar.matches
      ? (sidebarPinned ? 'サイドバーの固定を解除' : 'サイドバーを固定表示')
      : (expanded ? 'メニューを閉じる' : 'メニューを開く');
    const state = sidebarPinned ? '現在：固定表示' : '現在：自動収納（ホバーで展開）';
    toggle.setAttribute('aria-label', desktopSidebar.matches ? `${action}。${state}` : action);
    if (desktopSidebar.matches) toggle.removeAttribute('title'); else toggle.title = action;
    toggleTooltip.querySelector('strong').textContent = action;
    toggleTooltip.querySelector('span').textContent = state;
  }

  function showSidebarToggleTooltip() {
    if (!desktopSidebar.matches) return;
    updateSidebarToggle(shell.dataset.sidebar !== 'compact' || sidebar.classList.contains('is-preview-open'));
    toggleTooltip.hidden = false;
  }

  function hideSidebarToggleTooltip() {
    toggleTooltip.hidden = true;
  }

  function setSidebar(compact) {
    shell.dataset.sidebar = compact ? 'compact' : 'open';
    updateSidebarToggle(!compact);
  }

  function saveSidebarPinned() {
    try {
      window.localStorage.setItem(SIDEBAR_PIN_STORAGE_KEY, String(sidebarPinned));
    } catch {}
  }

  function renderDesktopSidebar() {
    if (sidebarPinned) {
      sidebar.classList.remove('is-preview-open');
      setSidebar(false);
      return;
    }
    shell.dataset.sidebar = 'compact';
    const preview = !suppressSidebarPreview && (sidebarHovered || sidebarKeyboardPreview);
    sidebar.classList.toggle('is-preview-open', preview);
    updateSidebarToggle(preview);
  }

  function resetDesktopSidebar() {
    sidebarHovered = false;
    sidebarKeyboardPreview = false;
    suppressSidebarPreview = false;
    sidebar.classList.remove('is-preview-open');
    renderDesktopSidebar();
  }

  function suspendTransientSidebarPreview() {
    hideSidebarToggleTooltip();
    suppressSidebarToggleHover = desktopSidebar.matches;
    suppressSidebarToggleFocus = desktopSidebar.matches;
    if (!desktopSidebar.matches || sidebarPinned) return;
    sidebarHovered = false;
    sidebarKeyboardPreview = false;
    suppressSidebarPreview = true;
    suppressSidebarFocusPreview = true;
    renderDesktopSidebar();
  }

  function resumeTransientSidebarPreview() {
    hideSidebarToggleTooltip();
    if (desktopSidebar.matches && !toggle.matches(':hover')) suppressSidebarToggleHover = false;
    if (!desktopSidebar.matches || sidebarPinned) return;
    sidebarHovered = false;
    sidebarKeyboardPreview = false;
    if (!sidebar.matches(':hover')) suppressSidebarPreview = false;
    renderDesktopSidebar();
  }

  function handleVisibilityChange() {
    if (document.hidden) suspendTransientSidebarPreview(); else resumeTransientSidebarPreview();
  }

  function applySidebarMode() {
    if (desktopSidebar.matches) {
      sidebarPinned = readSidebarPinned();
      sidebarHovered = false;
      sidebarKeyboardPreview = false;
      suppressSidebarPreview = !sidebarPinned;
      suppressSidebarFocusPreview = !sidebarPinned;
      suppressSidebarToggleHover = true;
      suppressSidebarToggleFocus = true;
      hideSidebarToggleTooltip();
      sidebar.classList.remove('is-preview-open');
      renderDesktopSidebar();
      window.requestAnimationFrame(resumeTransientSidebarPreview);
      return;
    }
    sidebarPinned = false;
    sidebarHovered = false;
    sidebarKeyboardPreview = false;
    suppressSidebarPreview = false;
    suppressSidebarFocusPreview = false;
    suppressSidebarToggleHover = false;
    suppressSidebarToggleFocus = false;
    hideSidebarToggleTooltip();
    sidebar.classList.remove('is-preview-open');
    setSidebar(false);
  }

  function showToast(message, duration = 2200, level = 'activity') {
    toastQueue.enqueue(message, duration, level);
  }

  // Post-processing the user started: the notice carries the post-processing icon,
  // and a click opens that panel (inside the notifications on a phone).
  function openTaskPanel() {
    if (tsHeader.hidden) return;
    if (mobile.matches) {
      if (notificationPanel.hidden) notificationButton.click();
      tsHeader.open = true;
      return;
    }
    cancelTsClose();
    tsHeader.open = true;
    taskIcon.focus();
  }

  function closeNotifications() {
    if (notificationPanel.hidden) return;
    notificationPanel.hidden = true;
    notificationButton.setAttribute('aria-expanded', 'false');
    toastQueue.resume();
  }

  function closeDeletionPanel(restoreFocus = false) {
    if (deletionPanel.hidden) return;
    deletionPanel.hidden = true;
    deletionButton.setAttribute('aria-expanded', 'false');
    if (restoreFocus) deletionButton.focus();
  }

  function renderNotificationIndicator() {
    const hasError = currentNotificationIssues.some(issue => issue?.level === 'error' || issue?.level === 'low');
    const hasWarning = currentNotificationIssues.some(issue => issue?.level === 'warning');
    const unresolvedCount = currentNotificationIssues.filter(issue => issue?.level === 'error' || issue?.level === 'low' || issue?.level === 'warning').length;
    notificationCount.textContent = '';
    notificationCount.classList.toggle('is-error', hasError);
    notificationCount.classList.toggle('is-warning', !hasError && hasWarning);
    notificationCount.hidden = !hasError && !hasWarning;
    notificationButton.setAttribute('aria-label', unresolvedCount === 0 ? '通知' : `通知、未解決の警告${unresolvedCount}件`);
  }

  function renderConnectionOverlay() {
    const offline = currentConnectionState?.status === 'offline';
    const restarting = currentRestartState?.target === 'wui'
      && ['accepted', 'running', 'reconnecting'].includes(currentRestartState.state);
    connectionOverlay.hidden = !offline && !restarting;
    if (connectionOverlay.hidden) return;
    const prolonged = currentConnectionState?.prolonged === true;
    connectionTitle.textContent = restarting ? 'WUIを再起動しています' : 'WUIに接続できません';
    connectionDetail.textContent = prolonged
      ? '接続を確認できません。再確認または画面の再読み込みを試してください。'
      : '再接続を確認しています…';
    connectionActions.hidden = !prolonged;
  }

  function notificationItem(item, activity = false) {
    const link = document.createElement('a');
    link.className = activity ? `notification-item is-activity ${item.kind || ''}` : `notification-item is-${item.level || 'warning'}`;
    link.href = item.href || '#home';
    if (activity && item.thumbnailUrl) {
      const image = document.createElement('img');
      image.className = 'notification-item-thumbnail';
      image.src = item.thumbnailUrl;
      image.alt = '';
      image.addEventListener('error', () => {
        image.remove();
        link.classList.remove('has-thumbnail');
      }, { once: true });
      link.classList.add('has-thumbnail');
      link.append(image);
    }
    const body = document.createElement('span');
    body.className = 'notification-item-body';
    const title = document.createElement('strong');
    title.textContent = activity ? item.title : `${item.name}：${item.message}`;
    body.append(title);
    if (activity && item.subtitle) {
      const subtitle = document.createElement('span');
      subtitle.textContent = item.subtitle;
      body.append(subtitle);
    }
    if (!activity && item.detail) {
      const detail = document.createElement('span');
      detail.textContent = item.detail;
      body.append(detail);
    }
    link.append(body);
    if (activity && Number.isFinite(item.at)) {
      const time = document.createElement('time');
      time.dateTime = new Date(item.at).toISOString();
      time.textContent = new Date(item.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
      link.append(time);
    }
    link.addEventListener('click', event => {
      closeNotifications();
      if (!item.onOpen) return;
      event.preventDefault();
      item.onOpen();
    });
    return link;
  }

  function renderNotificationItems(container, items, emptyText, activity = false) {
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'notification-empty';
      empty.textContent = emptyText;
      container.replaceChildren(empty);
      return;
    }
    container.replaceChildren(...items.map(item => notificationItem(item, activity)));
  }

  toggle.addEventListener('click', () => {
    if (desktopSidebar.matches) {
      sidebarKeyboardPreview = false;
      sidebarPinned = !sidebarPinned;
      sidebarHovered = !sidebarPinned && sidebar.matches(':hover');
      suppressSidebarPreview = false;
      suppressSidebarFocusPreview = !sidebarPinned;
      saveSidebarPinned();
      renderDesktopSidebar();
      return;
    }
    const compact = shell.dataset.sidebar === 'compact';
    setSidebar(!compact);
  });
  toggle.addEventListener('mouseenter', () => {
    if (!suppressSidebarToggleHover) showSidebarToggleTooltip();
  });
  toggle.addEventListener('mouseleave', () => {
    suppressSidebarToggleHover = false;
    hideSidebarToggleTooltip();
  });
  toggle.addEventListener('focus', () => {
    if (!suppressSidebarToggleFocus && toggle.matches(':focus-visible')) showSidebarToggleTooltip();
  });
  toggle.addEventListener('blur', hideSidebarToggleTooltip);
  sidebar.addEventListener('pointerenter', () => {
    if (!desktopSidebar.matches) return;
    sidebarHovered = true;
    renderDesktopSidebar();
  });
  sidebar.addEventListener('pointerleave', () => {
    if (!desktopSidebar.matches) return;
    resetDesktopSidebar();
  });
  sidebar.addEventListener('focusin', event => {
    if (!desktopSidebar.matches) return;
    sidebarKeyboardPreview = !suppressSidebarFocusPreview
      && event.target instanceof Element
      && event.target.matches(':focus-visible');
    if (sidebarKeyboardPreview) suppressSidebarPreview = false;
    renderDesktopSidebar();
  });
  sidebar.addEventListener('focusout', event => {
    if (!desktopSidebar.matches || sidebar.contains(event.relatedTarget)) return;
    sidebarKeyboardPreview = false;
    renderDesktopSidebar();
  });
  document.addEventListener('visibilitychange', handleVisibilityChange);
  document.addEventListener('keydown', event => {
    if (desktopSidebar.matches && event.key === 'Tab') {
      suppressSidebarFocusPreview = false;
      suppressSidebarToggleFocus = false;
    }
  });
  window.addEventListener('blur', suspendTransientSidebarPreview);
  window.addEventListener('focus', resumeTransientSidebarPreview);
  desktopSidebar.addEventListener('change', applySidebarMode);
  notificationButton.addEventListener('click', () => {
    if (drawerOpen) closeDrawer();
    closeDeletionPanel();
    const open = notificationPanel.hidden;
    if (open) toastQueue.pause();
    notificationPanel.hidden = !open;
    notificationButton.setAttribute('aria-expanded', String(open));
    if (!open) toastQueue.resume();
  });
  notificationButton.addEventListener('animationend', () => notificationButton.classList.remove('is-alerting'));
  deletionButton.addEventListener('click', () => {
    if (!deletionPanel.hidden) return closeDeletionPanel();
    if (drawerOpen) closeDrawer();
    closeNotifications();
    closeMobilePageToolbar();
    deletionPanel.hidden = false;
    deletionButton.setAttribute('aria-expanded', 'true');
  });
  connectionOverlay.querySelector('.wui-connection-retry').addEventListener('click', () => connectionRetryHandler?.());
  connectionOverlay.querySelector('.wui-connection-reload').addEventListener('click', () => window.location.reload());
  document.addEventListener('click', event => {
    if (mobilePanelOpen && !mobileToolbar.contains(event.target) && !mobileHeaderActions.contains(event.target)) {
      closeMobilePageToolbar();
    }
    if (!deletionPanel.contains(event.target) && !deletionButton.contains(event.target)) closeDeletionPanel();
    if (notificationPanel.hidden || notificationPanel.contains(event.target) || notificationButton.contains(event.target)) return;
    closeNotifications();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      closePaletteMenu(true);
      closeMobilePageToolbar(true);
      closeNotifications();
      closeDeletionPanel(true);
    }
  });
  updateSidebarToggle(initialSidebar === 'open');
  window.requestAnimationFrame(resumeTransientSidebarPreview);

  return {
    outlet: root.querySelector('#page-outlet'),
    pageScroll,
    title: root.querySelector('#page-title'),
    showToast,
    setRecordedDeletions(operations) {
      deletionButton.hidden = operations.length === 0;
      if (deletionButton.hidden) closeDeletionPanel();
      deletionCount.textContent = `${operations.length}件`;
      deletionButton.setAttribute('aria-label', `削除処理中 ${operations.length}件`);
      deletionList.replaceChildren(...operations.map(({ title, phase }) => {
        const row = document.createElement('li');
        row.className = 'notification-item is-activity';
        const program = document.createElement('strong');
        program.textContent = title;
        const state = document.createElement('span');
        state.textContent = phase === 'deleting' ? '削除実行中' : phase === 'lock-waiting' ? 'ロック待機中' : '要求送信中';
        row.append(program, state);
        return row;
      }));
    },
    setAuthentication(enabled, handler) {
      logoutButton.hidden = !enabled;
      logoutButton.onclick = enabled && typeof handler === 'function' ? () => {
        logoutButton.disabled = true;
        Promise.resolve(handler()).catch(error => {
          logoutButton.disabled = false;
          showToast(error.message || 'ログアウトできませんでした', 6000, 'error');
        });
      } : null;
    },
    setServerClockState(clockState) {
      serverClock.title = describeBroadcastClock(clockState);
      const data = clockState?.status === 'ready' ? clockState.data : null;
      serverClockSync = data && Number.isFinite(data.synchronizedServerTimeMs) &&
        Number.isFinite(data.synchronizedAtPerformanceMs) ? data : null;
      renderServerClock();
    },
    setPageActions(element = null) {
      const host = root.querySelector('#header-page-actions');
      host.replaceChildren(...(element ? [element] : []));
      syncMobilePageActions();
    },
    setConnectionRetryHandler(handler) {
      connectionRetryHandler = typeof handler === 'function' ? handler : null;
    },
    setConnectionState(connectionState) {
      currentConnectionState = connectionState;
      if (connectionState?.status === 'offline') {
        serverClockSync = null;
        serverClock.title = 'サーバー時刻を同期できません\n放送波時刻情報を取得できません';
        renderServerClock();
      }
      renderConnectionOverlay();
    },
    setServiceRestartState(restartState) {
      currentRestartState = restartState;
      renderConnectionOverlay();
    },
    setNotifications(notificationState) {
      const issues = Array.isArray(notificationState?.issues) ? notificationState.issues : [];
      const activities = Array.isArray(notificationState?.activities) ? notificationState.activities : [];
      currentNotificationIssues = issues;
      const conflict = issues.find(issue => issue.id === 'tuner-conflicts');
      root.querySelector('#timeline-conflict-dot').hidden = !conflict;
      const timelineLink = root.querySelector('[data-route="conflicts"]');
      const conflictLabel = conflict ? `チューナー競合あり：${conflict.message}` : null;
      timelineLink.title = conflictLabel || 'タイムライン';
      timelineLink.setAttribute('aria-label', conflictLabel ? `タイムライン、${conflictLabel}` : 'タイムライン');
      // Storage: the heaviest of the storage issues the notifications show; warning is amber, low and errors red.
      const storageIssue = issues.filter(issue => issue.href === '#storage')
        .sort((left, right) => Number(right.level !== 'warning') - Number(left.level !== 'warning'))[0];
      const storageDot = root.querySelector('#storage-alert-dot');
      const storageLink = root.querySelector('[data-route="storage"]');
      if (storageDot && storageLink) {
        storageDot.hidden = !storageIssue;
        storageDot.classList.toggle('is-warning', storageIssue?.level === 'warning');
        storageLink.title = storageIssue ? storageIssue.message : 'ストレージ';
        storageLink.setAttribute('aria-label', storageIssue ? `ストレージ、${storageIssue.message}` : 'ストレージ');
      }
      renderNotificationIndicator();
      renderNotificationItems(root.querySelector('.notification-issues'), issues, '未解決の警告はありません');
      renderNotificationItems(root.querySelector('.notification-activities'), activities, '最近の動作はありません', true);
      if (Number.isInteger(notificationState?.pulseToken) && notificationState.pulseToken > notificationPulseToken) {
        notificationPulseToken = notificationState.pulseToken;
        notificationButton.classList.remove('is-alerting');
        void notificationButton.offsetWidth;
        notificationButton.classList.add('is-alerting');
      }
    },
    // A newer release: the mark beside the version opens what changed. The folded sidebar shows it on the menu button.
    setRelease(report, onOpen) {
      const version = root.querySelector('#sidebar-version');
      const available = report.releases.length > 0;
      version.disabled = !available;
      version.onclick = available ? onOpen : null;
      version.title = available ? `更新があります：${report.releases[0].version}` : '';
      root.querySelectorAll('.sidebar-update-dot,#sidebar-toggle-update-dot,#mobile-menu-update-dot').forEach(dot => { dot.hidden = !available; });
    },
    // Post-processing (Operator monitor): one row per kind of work, the TS file
    // being analysed, and the Operator-wide hold.
    setTaskStatus(monitor) {
      renderTaskStatus(monitor);
    },
    showTaskNotice({ heading, detail = '', level = 'activity' }) {
      showToast({ heading, title: detail, taskIcon: true, openTasks: true }, level === 'activity' ? 6000 : 9000, level);
    },
    setRecordingCount(count) {
      const badge = root.querySelector('#recording-count-badge');
      const dot = root.querySelector('#recording-status-dot');
      const visible = Number.isInteger(count) && count > 0;
      badge.textContent = visible ? String(count) : '';
      badge.hidden = !visible;
      dot.hidden = !visible;
    },
    setRecordedCounts(counts) {
      const badge = root.querySelector('#recorded-count-badge');
      const link = root.querySelector('[data-route="recorded"]');
      const recorded = counts?.recorded;
      const missed = counts?.missed;
      const visible = Number.isInteger(recorded) && recorded >= 0 && Number.isInteger(missed) && missed >= 0;
      const success = badge.querySelector('.recorded-count-success');
      const missedCount = badge.querySelector('.recorded-count-missed');
      success.textContent = visible ? String(recorded) : '';
      missedCount.textContent = visible ? String(missed) : '';
      success.title = visible ? `録画実績 ${recorded}件：録画済み・削除済み・行方不明（クリックで一覧を開く）` : '';
      missedCount.title = visible ? `未録画・NG ${missed}件（クリックで一覧を開く）` : '';
      badge.hidden = !visible;
      link.setAttribute('aria-label', visible
        ? `録画結果、録画実績${recorded}件、未録画${missed}件`
        : '録画結果、録画実績 / 未録画');
    },
    // TS / MP4 files in the library, shaped like the recorded counts.
    setLibraryCounts(counts) {
      const badge = root.querySelector('#library-count-badge');
      const link = root.querySelector('[data-route="library"]');
      if (!badge || !link) return;
      const ts = counts?.ts, mp4 = counts?.mp4;
      const visible = Number.isInteger(ts) && ts >= 0 && Number.isInteger(mp4) && mp4 >= 0;
      const tsCount = badge.querySelector('.library-count-ts');
      const mp4Count = badge.querySelector('.library-count-mp4');
      tsCount.textContent = visible ? String(ts) : '';
      mp4Count.textContent = visible ? String(mp4) : '';
      tsCount.title = visible ? `TS ${ts}件（クリックでTSだけを表示）` : '';
      mp4Count.title = visible ? `MP4 ${mp4}件（クリックでMP4だけを表示）` : '';
      badge.hidden = !visible;
      link.setAttribute('aria-label', visible ? `ライブラリ、TS ${ts}件、MP4 ${mp4}件` : 'ライブラリ');
    },
    setRuleCount(total, disabled) {
      const badge = root.querySelector('#rule-count-badge');
      const link = root.querySelector('[data-route="rules"]');
      if (!badge || !link) return;
      const visible = Number.isInteger(total) && total >= 0;
      badge.textContent = visible ? String(total) : '';
      badge.title = visible ? `ルール ${total}件${disabled > 0 ? `（うち無効 ${disabled}件）` : ''}` : '';
      badge.hidden = !visible;
      link.setAttribute('aria-label', visible ? `ルール、${total}件${disabled > 0 ? `、うち無効${disabled}件` : ''}` : 'ルール');
    },
    // Recognised series / 要確認 (events the series matcher left undecided), shaped like the recorded counts.
    setSeriesCounts(seriesCount, attention) {
      const badge = root.querySelector('#series-count-badge');
      const dot = root.querySelector('#series-attention-dot');
      const link = root.querySelector('[data-route="series"]');
      if (!badge || !link) return;
      const visible = Number.isInteger(seriesCount) && seriesCount >= 0 && Number.isInteger(attention) && attention >= 0;
      const total = badge.querySelector('.series-count-total');
      const pending = badge.querySelector('.series-count-attention');
      total.textContent = visible ? String(seriesCount) : '';
      pending.textContent = visible ? String(attention) : '';
      total.title = visible ? `シリーズ ${seriesCount}件（クリックで一覧を開く）` : '';
      pending.title = visible ? `シリーズに割り当てられていない録画 ${attention}件（クリックで「要確認」を開く）` : '';
      badge.hidden = !visible;
      dot.hidden = !(visible && attention > 0);
      link.setAttribute('aria-label', visible ? `シリーズ、${seriesCount}件、要確認${attention}件` : 'シリーズ');
    },
    setReservationCounts(count, conflictCount) {
      const badge = root.querySelector('#reservation-count-badge');
      const dot = root.querySelector('#reservation-status-dot');
      const visible = Number.isInteger(count) && count >= 0;
      const hasConflicts = Number.isInteger(conflictCount) && conflictCount > 0;
      badge.textContent = visible ? String(count) : '';
      badge.hidden = !visible;
      badge.classList.toggle('badge-alert', hasConflicts);
      dot.hidden = !hasConflicts;
      dot.classList.toggle('nav-status-dot-alert', hasConflicts);
    },
    setActiveRoute(route) {
      closeDrawer();
      closeMobilePageToolbar();
      closeNotifications();
      if (activeRoute !== route) { headerSearchInput.value = ''; cancelHeaderSearchTimer(); }
      activeRoute = route;
      if (searchHandoff !== route) searchHandoff = null;
      headerSearch.hidden = route !== 'home' && route !== 'guide';
      headerSearch.classList.remove('is-expanded');
      closeSearchTargets();
      headerSearchInput.placeholder = route === 'home' ? 'シリーズ・録画・番組を検索…' : '番組を検索…';
      root.querySelectorAll('[data-route]').forEach(item => {
        const active = item.dataset.route === route;
        item.classList.toggle('is-active', active);
        if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
      });
    }
  };
}
