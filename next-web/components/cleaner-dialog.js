import { loadCleanerState, startCleanerTidy } from '../services/cleaner-client.js';
import { openSeriesRenameDialog } from './series-rename-dialog.js';
import { BATCH_REQUEST_BYTES, requestRecordingBatch } from '../services/task-notice.js';

let currentDialog = null;
let seenResult = null;
// The options of the cleanup. All are off each time the dialog opens.
const OPTIONS = [
  ['removeSkipped', 'スキップと失敗を台帳から削除', 'スキップした予約と、停電や容量不足などで録画できなかった過去の予約の履歴を削除します。元に戻せません。'],
  ['removeMissing', '所在不明の録画済みを台帳から削除', '見つからない録画と、削除した録画の履歴を削除します。録画先の登録を外したフォルダの録画も含みます。元に戻せません。'],
  ['rename', '作品辞書に合わせてリネーム（TS・MP4）', 'シリーズと話数が確定したファイルの名前を、設定した書式に変えます。変更前後の名前を見てから決めたいときは「ファイル名整理のみ」を使ってください。']
];

// What the cleanup did: heading, count in the result.
const RESULTS = [
  ['「行方不明」を解除しました', 'fileRestored'],
  ['保存場所を直しました', 'pathRepaired'],
  ['「行方不明」にしました', 'fileMissing'],
  ['見つからない録画を台帳から削除しました', 'recordedHistoryRemoved'],
  ['ファイルがなくなった録画の履歴を削除しました', 'recordedMissingHistoryRemoved'],
  ['削除済みの録画の履歴を削除しました', 'deletedMatchHistoryRemoved'],
  ['スキップした予約の履歴を削除しました', 'skippedHistoryRemoved'],
  ['録画できなかった予約の履歴を削除しました', 'missedHistoryRemoved']
];
const HISTORY_HELD = '番組を1つに特定できないか、放送の終了を確認できません。';
const HELD = {
  ambiguous: '同じ名前のファイルか、同じ保存場所の記録が複数あります。',
  review: '台帳の記録を1つに特定できないか、放送中・録画中の番組と関係しています。',
  uninspected: 'ファイルが見つかりませんが、対応する予約の記録を1つに絞れないなどの理由で、「行方不明」にできません。不要なら録画の詳細から削除してください。',
  'deleted-match-held': HISTORY_HELD, 'recorded-missing-history-held': HISTORY_HELD, 'recorded-missing-uninspected': HISTORY_HELD,
  'skipped-history-held': HISTORY_HELD, 'missed-history-held': HISTORY_HELD
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function milliseconds(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${(number / 1000).toFixed(1)}秒` : '--';
}

const countText = value => Number(value || 0).toLocaleString('ja-JP');

function resultGroup(label, rows, reason = () => '', className = '') {
  if (!rows.length) return '';
  const visible = rows.slice(0, 100);
  return `<details class="${className}"><summary><span>${label}</span><strong>${countText(rows.length)}件</strong></summary>
    ${rows.length > visible.length ? `<p class="cleaner-dialog-note">先頭${visible.length}件を表示しています。</p>` : ''}
    <ul class="cleaner-dialog-result-list">${visible.map(item => {
      return `<li><strong>${escapeHtml(item.title || item.id || '(タイトルなし)')}</strong>
        ${item.originalPath ? `<code>${escapeHtml(item.originalPath)}</code>` : ''}
        ${reason(item) ? `<small>${escapeHtml(reason(item))}</small>` : ''}</li>`;
    }).join('')}</ul></details>`;
}

// Recordings the check found that automatic post-processing will not pick up (lib/ledger-cleaner.js).
const POST_PROCESSING = [
  ['ts', 'TS解析', auto => auto ? '解析に失敗した録画' : '解析に失敗した録画・未解析の録画'],
  ['thumbnail', 'サムネイル', () => 'サムネイルが無い録画']
];

// One request stays within the Operator's message size: the first ids that fit.
function batchIds(entries) {
  const ids = [];
  let bytes = 2;
  for (const { id } of entries) {
    bytes += JSON.stringify(id).length + 1;
    if (bytes > BATCH_REQUEST_BYTES) break;
    ids.push(id);
  }
  return ids;
}

function postProcessingSection(result, registered) {
  const candidates = result?.postProcessing;
  const items = POST_PROCESSING.map(([kind, name, label]) => ({ kind, name, label: label(candidates?.autoTs),
    entries: Array.isArray(candidates?.[kind]) ? candidates[kind] : [] })).filter(item => item.entries.length > 0);
  if (!items.length) return '';
  return `<section class="cleaner-dialog-postprocess" aria-label="後処理の候補"><h3>後処理の候補</h3>
    <p class="cleaner-dialog-note">録画ファイルを確認できた録画のうち、自動の後処理では扱わないものです。登録すると、録画のない間に1件ずつ処理します。</p>
    ${items.map(item => {
      const ids = batchIds(item.entries);
      const visible = item.entries.slice(0, 100);
      return `<details><summary><span>${item.name}：${item.label}</span><strong>${countText(item.entries.length)}件</strong></summary>
        ${item.entries.length > visible.length ? `<p class="cleaner-dialog-note">先頭${visible.length}件を表示しています。</p>` : ''}
        <ul class="cleaner-dialog-result-list">${visible.map(entry => `<li><strong>${escapeHtml(entry.title)}</strong></li>`).join('')}</ul></details>
        <div class="cleaner-dialog-postprocess-action">
          ${ids.length < item.entries.length ? `<small>一度に登録できるのは先頭${ids.length.toLocaleString('ja-JP')}件です。</small>` : ''}
          <button class="button" data-cleaner-batch="${item.kind}" type="button" ${registered.has(item.kind) ? 'disabled' : ''}>${registered.has(item.kind) ? '登録しました' : `${item.name}を後処理に登録`}</button>
        </div>`;
    }).join('')}
  </section>`;
}

export function openCleanerDialog() {
  if (currentDialog?.isConnected) {
    if (!currentDialog.open) currentDialog.showModal();
    currentDialog.focus();
    return currentDialog;
  }

  const dialog = document.createElement('dialog');
  dialog.className = 'cleaner-dialog';
  dialog.setAttribute('aria-labelledby', 'cleaner-dialog-title');
  document.body.append(dialog);
  currentDialog = dialog;

  let state = null;
  let error = null;
  let loading = true;
  let starting = false;
  let step = 'settings';
  // Post-processing registered from this result: a new check starts again from none.
  const registeredBatches = new Set();
  const chosen = Object.fromEntries(OPTIONS.map(([name]) => [name, false]));
  let pollTimer = null;

  const schedulePoll = () => {
    clearTimeout(pollTimer);
    if (!dialog.isConnected || state?.job?.status !== 'running' && state?.job?.tidy?.rename?.status !== 'preparing') return;
    pollTimer = window.setTimeout(refresh, 1000);
  };

  function renderHeader() {
    return `<header class="cleaner-dialog-header"><div><h2 id="cleaner-dialog-title">台帳整理</h2><p>録画の台帳を、実際のファイルに合わせます。</p></div><button class="cleaner-dialog-close" type="button" aria-label="閉じる">×</button></header>`;
  }

  function settingsBody() {
    const roots = state?.roots || [];
    return `<div class="cleaner-dialog-body">
      <p class="cleaner-dialog-lead">録画ファイルがあるかを確かめ、移動した録画は台帳の保存場所を直し、見つからない録画には「行方不明」の印を付けます。</p>
      <fieldset class="cleaner-dialog-options" ${starting ? 'disabled' : ''}><legend>あわせて行うこと</legend>
        ${OPTIONS.map(([name, label, note]) => `<label><input data-cleaner-option="${name}" type="checkbox" ${chosen[name] ? 'checked' : ''}><span><strong>${label}</strong><small>${note}</small></span></label>`).join('')}
      </fieldset>
      <p class="cleaner-dialog-note">録画ファイルは削除しません。休止中のHDDが起動する場合があります。</p>
      <details class="cleaner-dialog-roots"><summary>調べる録画フォルダ（${roots.length}件）</summary>${roots.map(root => `<code>${escapeHtml(root.path)}</code>`).join('')}</details>
    </div><footer class="cleaner-dialog-footer"><button class="button" data-cleaner-close type="button">閉じる</button><button class="button" data-cleaner-batch-rename type="button" ${starting ? 'disabled' : ''}>ファイル名整理のみ</button><button class="button primary" data-cleaner-scan type="button" ${starting || roots.length === 0 ? 'disabled' : ''}>${starting ? '開始中…' : '台帳整理を始める'}</button></footer>`;
  }

  const progressTitle = job => job?.type === 'apply' || job?.progress?.phase === 'applying' ? '台帳を整理しています' :
    job?.tidy?.checked ? '予約の履歴を確認しています' : '録画ファイルを確認しています';
  const progressDetail = job => job?.progress?.files || job?.progress?.visitedDirectories ?
    `${countText(job.progress.files)}ファイル・${countText(job.progress.visitedDirectories)}フォルダを確認しました` : '準備しています…';

  function progressBody(job) {
    return `<div class="cleaner-dialog-body cleaner-dialog-progress" aria-live="polite">
      <div class="cleaner-progress-spinner" aria-hidden="true"></div>
      <h3 data-cleaner-progress-title>${progressTitle(job)}</h3>
      <p data-cleaner-progress-detail>${progressDetail(job)}</p>
      <small>閉じても処理は続きます。</small>
    </div><footer class="cleaner-dialog-footer"><button class="button" data-cleaner-close type="button">閉じる</button></footer>`;
  }

  function updateProgress(job) {
    const progress = dialog.querySelector('.cleaner-dialog-progress');
    const title = progress?.querySelector('[data-cleaner-progress-title]');
    const detail = progress?.querySelector('[data-cleaner-progress-detail]');
    if (!title || !detail) return false;
    title.textContent = progressTitle(job);
    detail.textContent = progressDetail(job);
    return true;
  }

  const countList = rows => `<ul class="cleaner-dialog-counts">${rows.map(([label, value]) => `<li><span>${label}</span><strong>${countText(value)}件</strong></li>`).join('')}</ul>`;

  function renameResult(rename) {
    if (!rename) return '';
    if (rename.status === 'failed') return `<p class="cleaner-dialog-danger">リネームを始められませんでした：${escapeHtml(rename.message)}</p>`;
    if (rename.status === 'preparing') return '<p>リネームするファイルを確認しています…</p>';
    return `<p>${rename.count ? `リネーム ${countText(rename.count)}件を後処理に登録しました。録画のない間に進みます。` : 'リネームが必要なファイルはありませんでした。'}</p>`;
  }

  function resultBody({ tidy, completedAt }) {
    const done = RESULTS.map(([label, key]) => [label, tidy.counts[key]]).filter(([, value]) => Number(value) > 0);
    const footer = '<footer class="cleaner-dialog-footer"><button class="button" data-cleaner-close type="button">閉じる</button><button class="button" data-cleaner-back type="button">最初の画面へ</button></footer>';
    if (!tidy.done) return `<div class="cleaner-dialog-body"><h3>台帳整理ができませんでした</h3>
      <p class="cleaner-dialog-danger">次の録画フォルダを調べられなかったため、台帳は変更していません。HDDの接続を確かめてから、もう一度始めてください。</p>
      <ul>${tidy.unreadable.map(root => `<li><code>${escapeHtml(root)}</code></li>`).join('')}</ul></div>${footer}`;
    return `<div class="cleaner-dialog-body"><h3>台帳整理が終わりました</h3>
      ${tidy.unreadable.length ? `<p class="cleaner-dialog-note">次の録画フォルダは読めなかったため、中の録画は変更していません。</p>
        <ul>${tidy.unreadable.map(root => `<li><code>${escapeHtml(root)}</code></li>`).join('')}</ul>` : ''}
      ${done.length ? countList(done) : '<p>台帳に変更はありませんでした。</p>'}
      ${renameResult(tidy.rename)}
      ${resultGroup('判断できないため変更しなかったもの', tidy.held, item => HELD[item.classification], 'cleaner-dialog-held')}
      ${resultGroup('削除できなかったサムネイル', tidy.thumbnailErrors.map(item => ({ title: item.id, message: item.message })), item => item.message)}
      ${postProcessingSection(tidy, registeredBatches)}
      <p class="cleaner-dialog-note">処理時間：ファイルの確認 ${milliseconds(tidy.enumerationMs)} / 全体 ${milliseconds(completedAt - tidy.startedAt)}</p>
    </div>${footer}`;
  }

  function render() {
    if (!dialog.isConnected) return;
    const job = state?.job;
    if (!loading && !error && job?.status === 'running' && updateProgress(job)) return;
    let body;
    if (loading) body = '<div class="cleaner-dialog-body cleaner-dialog-progress"><p>台帳整理の状態を読み込んでいます…</p></div>';
    else if (error) body = `<div class="cleaner-dialog-body"><h3>台帳整理を利用できません</h3><p class="cleaner-dialog-danger">${escapeHtml(error.message || error)}</p></div><footer class="cleaner-dialog-footer"><button class="button" data-cleaner-retry type="button">再試行</button></footer>`;
    else if (job?.status === 'running') body = progressBody(job);
    else if (job?.status === 'failed') body = `<div class="cleaner-dialog-body"><h3>処理に失敗しました</h3><p class="cleaner-dialog-danger">${escapeHtml(job.error?.message || '不明なエラー')}</p></div><footer class="cleaner-dialog-footer"><button class="button" data-cleaner-back type="button">戻る</button></footer>`;
    else if (step === 'result' && job?.tidy) { body = resultBody(job); seenResult = job.id; }
    else body = settingsBody();
    dialog.innerHTML = renderHeader() + body;

    dialog.querySelector('.cleaner-dialog-close')?.addEventListener('click', () => dialog.close());
    dialog.querySelectorAll('[data-cleaner-close]').forEach(button => button.addEventListener('click', () => dialog.close()));
    dialog.querySelector('[data-cleaner-retry]')?.addEventListener('click', refresh);
    dialog.querySelector('[data-cleaner-batch-rename]')?.addEventListener('click', event => {
      openSeriesRenameDialog(null, event.currentTarget);
    });
    dialog.querySelector('[data-cleaner-back]')?.addEventListener('click', () => { state.job = null; step = 'settings'; render(); });
    dialog.querySelectorAll('[data-cleaner-batch]').forEach(button => button.addEventListener('click', async () => {
      const kind = button.dataset.cleanerBatch;
      const entries = state?.job?.tidy?.postProcessing?.[kind];
      if (!Array.isArray(entries) || !entries.length) return;
      button.disabled = true;
      try {
        await requestRecordingBatch(kind, batchIds(entries));
        registeredBatches.add(kind);
        render();
      } catch (failure) {
        button.disabled = false;
        button.insertAdjacentHTML('beforebegin', `<small class="cleaner-dialog-danger">${escapeHtml(failure.message)}</small>`);
      }
    }));
    dialog.querySelectorAll('[data-cleaner-option]').forEach(input => input.addEventListener('change', () => {
      chosen[input.dataset.cleanerOption] = input.checked;
    }));
    dialog.querySelector('[data-cleaner-scan]')?.addEventListener('click', async () => {
      starting = true;
      render();
      try {
        registeredBatches.clear();
        const jobState = await startCleanerTidy(chosen);
        state.job = jobState;
        step = 'result';
      } catch (scanError) {
        error = scanError;
      } finally {
        starting = false;
        render();
        schedulePoll();
      }
    });
  }

  async function refresh() {
    if (!dialog.isConnected) return;
    try {
      state = await loadCleanerState();
      error = null;
      // Also a cleanup that ended while the dialog was closed: its result has not been seen.
      if (state.job?.status === 'running' || step === 'settings' && state.job?.tidy && state.job.id !== seenResult) step = 'result';
    } catch (loadError) {
      error = loadError;
    } finally {
      loading = false;
      render();
      schedulePoll();
    }
  }

  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    clearTimeout(pollTimer);
    dialog.remove();
    if (currentDialog === dialog) currentDialog = null;
  }, { once: true });
  dialog.showModal();
  refresh();
  return dialog;
}
