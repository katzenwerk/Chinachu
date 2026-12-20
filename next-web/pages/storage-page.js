import { invalidateResources, loadResources } from '../services/api-client.js';
import { buildSmartWarnings, buildStorageViewModels, resolveRecordedStorage, formatThreshold } from '../services/storage-model.js';
import { isReservationDisplayTarget } from '../services/reservation-model.js';
import { loadRecordedResultsWithStoragePaths } from '../services/recorded-results-client.js';
import { acknowledgeSmartWarning, refreshStorageCapacity, retryStorageData, subscribeStorageData } from '../services/storage-store.js';
import { createStorageCard } from '../components/storage-card.js';
import { openCleanerDialog } from '../components/cleaner-dialog.js';
import { openTsImportDialog } from '../services/ts-folder-import-client.js';
import { subscribeRecordedNotifications, subscribeReservationNotifications } from '../services/realtime-client.js';

export function renderStoragePage(container, { setHeaderActions = () => {} } = {}) {
  let active = true;
  let storageState = { status: 'loading', data: null, error: null };
  let related = null;
  let relatedError = null;
  let relatedRequest = null;
  let relatedRefreshPending = false;
  let feedback = '';
  let panel = null;
  const cards = new Map();

  const isActive = () => active && container.isConnected;
  // Whole-library actions sit in the header, like other pages' actions (the header's menu on phones).
  // Importing from one disk is on its card.
  const headerActions = document.createElement('div');
  headerActions.className = 'storage-header-actions';
  headerActions.innerHTML = `<button class="button" type="button" data-ts-folder-import title="すべての録画先の未登録ファイルを取り込みます">ファイル取り込み</button>
    <button class="button" type="button" data-open-cleaner title="録画台帳と登録録画フォルダの所在を照合します">台帳整理</button>`;
  headerActions.querySelector('[data-open-cleaner]').addEventListener('click', openCleanerDialog);
  headerActions.querySelector('[data-ts-folder-import]').addEventListener('click', event => openTsImportDialog(event.currentTarget));
  setHeaderActions(headerActions);
  const importFromCard = (model, button) => openTsImportDialog(button, { name: model.name, destinations: model.importRoots });

  function renderLoading() {
    container.innerHTML = '<div class="panel storage-message"><h2>Storage情報を取得しています</h2><p>取得済みのストレージ情報を読み込んでいます。</p></div>';
  }

  function renderError(error) {
    const message = document.createElement('div');
    message.className = 'panel storage-message';
    message.innerHTML = '<h2>Storage情報を取得できませんでした</h2><p></p><button class="button" type="button">再試行</button>';
    message.querySelector('p').textContent = String(error?.message || error);
    message.querySelector('button').addEventListener('click', () => {
      retryStorageData();
      loadRelated(true);
    }, { once: true });
    container.replaceChildren(message);
  }

  async function handleManualRefresh(model) {
    const accepted = window.confirm(`${model.name} の容量情報を再測定します。休止中のディスクが起動する場合があります。実行しますか？`);
    if (!accepted) return;
    feedback = `${model.name} の容量情報を更新しています…`;
    try {
      await refreshStorageCapacity(model.refreshStorageId);
      feedback = `${model.name} の容量情報を更新しました。`;
    } catch (error) {
      feedback = String(error?.message || error);
    } finally {
      if (isActive()) render();
    }
  }

  // smartd's warnings (tools/smartd-notify.js): open ones first, each with a button to mark it as
  // seen; seen ones stay below as history. smartd never says a disk has recovered.
  let smartSignature = null;
  function renderSmart(section) {
    const warnings = buildSmartWarnings(storageState.data);
    const signature = JSON.stringify(warnings);
    if (signature === smartSignature) return;
    smartSignature = signature;
    section.hidden = warnings.length === 0;
    const open = warnings.filter(warning => !warning.seen);
    const seen = warnings.filter(warning => warning.seen);
    const row = warning => {
      const item = document.createElement('li');
      item.className = 'storage-smart-item';
      const text = document.createElement('div');
      const heading = document.createElement('strong');
      heading.textContent = warning.label;
      const where = document.createElement('span');
      where.textContent = warning.destinations.length ? `録画先：${warning.destinations.join('・')}　ディスク：${warning.disk}` : `ディスク：${warning.disk}`;
      const when = document.createElement('span');
      when.textContent = warning.count > 1
        ? `最初に検出：${warning.firstAt}　最後に検出：${warning.lastAt}（${warning.count}回）`
        : `検出：${warning.lastAt}`;
      text.append(heading, where, when);
      if (warning.message) {
        const message = document.createElement('span');
        message.className = 'storage-smart-message';
        message.textContent = `smartd：${warning.message}`;
        text.append(message);
      }
      item.append(text);
      if (!warning.seen) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button';
        button.textContent = '確認済みにする';
        button.title = 'この警告を閉じます。同じディスクで再び検出されると、また表示します。';
        button.addEventListener('click', () => {
          button.disabled = true;
          acknowledgeSmartWarning(warning.device).catch(error => {
            button.disabled = false;
            window.alert(String(error?.message || error));
          });
        });
        item.append(button);
      }
      return item;
    };
    const parts = [];
    const title = document.createElement('h2');
    title.textContent = open.length ? 'ディスクの異常（SMART）を検知しています' : 'ディスクの異常（SMART）の記録';
    parts.push(title);
    if (open.length) {
      const note = document.createElement('p');
      note.textContent = 'smartmontools の smartd が見つけた異常です。早めにバックアップを取り、ディスクの交換を検討してください。確認したら「確認済みにする」で閉じられます。';
      const list = document.createElement('ul');
      list.append(...open.map(row));
      parts.push(note, list);
    }
    if (seen.length) {
      const history = document.createElement('details');
      history.className = 'storage-smart-history';
      const summary = document.createElement('summary');
      summary.textContent = `確認済みの記録（${seen.length}件）`;
      const list = document.createElement('ul');
      list.append(...seen.map(row));
      history.append(summary, list);
      parts.push(history);
    }
    section.classList.toggle('is-open', open.length > 0);
    section.replaceChildren(...parts);
  }

  function render() {
    if (!isActive()) return;
    // Capacity shows as soon as the storage data is here; the rule, reservation and recording
    // counts on the cards follow when their (slower) lists arrive.
    if (storageState.data === null) {
      if (storageState.status === 'error') renderError(storageState.error); else renderLoading();
      return;
    }
    const now = Date.now();
    const counted = related !== null;
    const models = buildStorageViewModels({ storage: storageState.data, rules: [], reserves: [], recordedResults: [], ...related,
      reserves: (related?.reserves || []).filter(program => isReservationDisplayTarget(program, now)) }, now);
    if (!counted) {
      const pending = relatedError ? '?' : '…';
      for (const model of models) Object.assign(model, { ruleCount: pending, reserveCount: pending, recordedCount: pending });
    }
    const unassignedRecorded = counted ? related.recordedResults.filter(item => !resolveRecordedStorage(storageState.data, item)).length : 0;
    if (!panel) {
      panel = document.createElement('section');
      panel.className = 'panel storage-page-panel';
      panel.setAttribute('aria-label', 'ストレージ一覧');
      panel.innerHTML = `
        <div class="storage-snapshot-warning" hidden>Storage情報を更新できないため、最後に取得した情報を表示しています。</div>
        <section class="storage-smart" data-smart hidden></section>
        <p class="storage-page-note storage-threshold-summary"></p>
        <div class="storage-grid" id="storage-grid"></div>
        <p class="storage-page-note">空き容量は録画中に自動更新されます。録画中以外は、休止中のHDDを起動させないため、概算値を表示しています。<BR>最新の空き容量を確認する場合は、各カード右上の更新ボタンを押してください。※手動更新により、休止中のHDDが起動する場合があります。</p>
        <p class="storage-page-note" data-operator-outdated hidden></p>
        <p class="storage-page-note" data-unassigned hidden></p>
        <p class="storage-refresh-feedback" data-storage-refresh-feedback role="status" ${feedback ? '' : 'hidden'}></p>`;
      container.replaceChildren(panel);
    }
    panel.querySelector('.storage-snapshot-warning').hidden = storageState.status !== 'error' && !relatedError;
    renderSmart(panel.querySelector('[data-smart]'));
    const unassigned = panel.querySelector('[data-unassigned]');
    unassigned.hidden = unassignedRecorded === 0;
    const unassignedText = `保存済み情報から登録録画先を特定できない録画済み ${unassignedRecorded}件は、録画先別の件数に含めていません。`;
    if (unassigned.textContent !== unassignedText) unassigned.textContent = unassignedText;
    const thresholds = storageState.data.thresholds || {};
    const outdated = panel.querySelector('[data-operator-outdated]');
    const operatorThresholds = thresholds.operatorOutdated === true ? thresholds.operatorThresholds || {} : null;
    outdated.hidden = !operatorThresholds;
    if (operatorThresholds) {
      const before = Number.isFinite(operatorThresholds.cleanupMB) ? `（Operator の容量不足の閾値：${formatThreshold(operatorThresholds.cleanupMB)}）` : '';
      const text = `容量の閾値が変更されています。表示は新しい閾値で判定していますが、新規録画の停止などの動作は、Operator を再起動するまで変更前の閾値で行われます${before}。`;
      if (outdated.textContent !== text) outdated.textContent = text;
    }
    panel.querySelector('.storage-threshold-summary').textContent =
      `容量注意の閾値：${thresholds.warningEnabled === true ? formatThreshold(thresholds.warningMB) : '無効'} ／ 容量不足の閾値：${formatThreshold(thresholds.cleanupMB)}`;
    const grid = panel.querySelector('#storage-grid');
    const keys = new Set(models.map(model => model.id));
    for (const [key, card] of cards) {
      if (keys.has(key)) continue;
      card.element.remove(); cards.delete(key);
    }
    if (models.length === 0) {
      if (!grid.querySelector('.storage-message')) grid.innerHTML = '<div class="storage-message is-embedded"><h2>録画先がありません</h2><p>Storage APIに録画先が登録されていません。</p></div>';
    } else {
      grid.querySelector('.storage-message')?.remove();
      let cursor = grid.firstChild;
      models.forEach(model => {
        let card = cards.get(model.id);
        if (!card) { card = createStorageCard(model, { onRefresh: handleManualRefresh, onImport: importFromCard }); cards.set(model.id, card); }
        else card.update(model);
        if (card.element === cursor) cursor = cursor.nextSibling;
        else grid.insertBefore(card.element, cursor);
      });
    }
    const refreshFeedback = panel.querySelector('[data-storage-refresh-feedback]');
    refreshFeedback.textContent = feedback;
    refreshFeedback.hidden = !feedback;
  }

  function loadRelated(force = false) {
    if (relatedRequest !== null) {
      relatedRefreshPending ||= force;
      return relatedRequest;
    }
    if (force) invalidateResources(['rules', 'reserves']);
    relatedError = null;
    relatedRequest = Promise.all([
      loadResources(['rules', 'reserves']),
      loadRecordedResultsWithStoragePaths({ results: ['recorded'], limit: 200 })
    ]).then(([result, recordedResults]) => {
      if (!Array.isArray(result.rules) || !Array.isArray(result.reserves)) {
        throw new Error('Storage related API response is invalid');
      }
      related = {
        rules: result.rules,
        reserves: result.reserves,
        recordedResults
      };
    }).catch(error => {
      relatedError = error;
    }).finally(() => {
      relatedRequest = null;
      render();
      if (relatedRefreshPending && isActive()) {
        relatedRefreshPending = false;
        void loadRelated(true);
      }
    });
    return relatedRequest;
  }

  renderLoading();
  loadRelated();
  const unsubscribeStorage = subscribeStorageData(state => {
    storageState = state;
    render();
  });
  const refreshRelated = () => { if (isActive()) void loadRelated(true); };
  const unsubscribeReserves = subscribeReservationNotifications(refreshRelated);
  const unsubscribeRecorded = subscribeRecordedNotifications(refreshRelated);

  return () => {
    active = false;
    unsubscribeReserves();
    unsubscribeRecorded();
    unsubscribeStorage();
  };
}
