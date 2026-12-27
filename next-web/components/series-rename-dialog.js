import { loadSeriesStatus, requestSeriesRename } from '../services/series-client.js';
import { announceFileOrganize, announceTask } from '../services/task-notice.js';

// The rename itself is a post-processing task in the Operator. Once registered the dialog closes and
// the notice from the post-processing icon takes over; reopening it while the job waits shows progress.
export function openSeriesRenameDialog(series, trigger) {
  const selection = series ? { seriesId: series.id } : { scope: 'all' };
  const dialog = document.createElement('dialog');
  dialog.className = 'cleaner-dialog recorded-folder-dialog';
  dialog.setAttribute('aria-labelledby', 'series-rename-title');
  dialog.innerHTML = `<header class="cleaner-dialog-header"><h2 id="series-rename-title">ファイル名整理</h2></header>
    <div class="cleaner-dialog-body"><p data-series></p>
    <ul class="cleaner-dialog-result-list"></ul>
    <button class="button" type="button" data-more hidden>さらに表示</button></div>
    <p class="series-rename-status" data-status role="status"></p>
    <footer class="cleaner-dialog-footer"><button class="button" type="button" data-close>閉じる</button>
    <button class="button" type="button" data-cancel hidden>登録を取り消す</button>
    <button class="button" type="button" data-retry hidden>候補を再確認</button>
    <button class="button primary button-with-spinner" type="button" data-run>ファイル名を変更</button></footer>`;
  if (!series) dialog.querySelector('h2').textContent = 'シリーズのファイル名を一括整理';
  dialog.querySelector('[data-series]').textContent = series?.title || 'シリーズと話数が確定した録画と、そこに紐づいたMP4が対象です。';
  const status = dialog.querySelector('[data-status]');
  const list = dialog.querySelector('ul');
  const run = dialog.querySelector('[data-run]');
  const close = dialog.querySelector('[data-close]');
  const cancel = dialog.querySelector('[data-cancel]');
  const retry = dialog.querySelector('[data-retry]');
  const more = dialog.querySelector('[data-more]');
  let preview = null;
  let requesting = false;
  let watched = null;
  let closed = false;
  let rows = [];
  let displayed = 0;
  function updateButtons() {
    run.hidden = Boolean(watched);
    run.disabled = requesting || !preview?.count || Boolean(preview?.blocked);
    run.classList.toggle('is-running', requesting);
    run.setAttribute('aria-busy', String(requesting));
    cancel.hidden = watched?.status !== 'queued';
    cancel.disabled = requesting;
  }
  function showMore() {
    const page = rows.slice(displayed, displayed + 100);
    list.append(...page.map(row => {
      const item = document.createElement('li');
      if (row.kind === 'mp4') {
        const kind = document.createElement('span');
        kind.className = 'series-rename-kind';
        kind.textContent = 'MP4';
        item.append(kind);
      }
      if (row.before) {
        const name = document.createElement('code');
        name.textContent = row.before;
        item.append(name);
      }
      if (row.after) {
        const name = document.createElement('code');
        name.textContent = '→ ' + row.after;
        item.append(name);
      }
      if (row.reason) {
        const reason = document.createElement('small');
        reason.textContent = row.reason;
        item.append(reason);
      }
      return item;
    }));
    displayed += page.length;
    more.hidden = displayed >= rows.length;
  }
  function display(resultRows) {
    rows = resultRows.filter(row => row.status !== 'unchanged');
    displayed = 0;
    list.replaceChildren();
    showMore();
  }
  more.addEventListener('click', showMore);

  function jobText(job) {
    const { processed = 0, total } = job.progress || {};
    const count = Number.isFinite(total) ? `${processed} / ${total}件` : '';
    const scope = job.title ? `「${job.title}」の` : '';
    if (job.status === 'queued') {
      return `${scope}リネームを後処理に登録しました。順番が来ると始まります（待機中：${job.waitReason || '他の後処理の完了待ち'}）。閉じても処理は続きます。`;
    }
    if (job.waiting) return `${scope}リネームは待機中です（${job.waitReason || '録画優先'}${count ? '・' + count : ''}）。閉じても処理は続きます。`;
    return `${scope}ファイル名を変更しています${count ? `（${count}）` : ''}。閉じても処理は続きます。`;
  }
  function finish(state) {
    watched = null;
    retry.hidden = false;
    updateButtons();
    if (state.job.status === 'cancelled') {
      status.textContent = '登録を取り消しました。ファイル名は変更していません。';
      return;
    }
    if (state.job.status !== 'complete' || !state.result) {
      status.textContent = state.job.error?.message || '改名結果を取得できませんでした。';
      return;
    }
    const completed = state.result.filter(row => row.status === 'complete').length;
    const failed = state.result.filter(row => ['failed', 'recovery', 'unapplied'].includes(row.status)).length;
    status.textContent = `改名完了 ${completed}件${failed ? `、未完了 ${failed}件` : ''}。`;
    display(state.result);
  }
  async function watch(job) {
    watched = job;
    preview = null;
    display([]);
    retry.hidden = true;
    status.textContent = jobText(job);
    updateButtons();
    while (!closed) {
      await new Promise(resolve => window.setTimeout(resolve, 1000));
      if (closed) return;
      let state;
      try {
        state = await requestSeriesRename({ action: 'rename-state', jobId: job.id });
      } catch (error) {
        if (closed) return;
        watched = null;
        status.textContent = error.message;
        retry.hidden = false;
        updateButtons();
        return;
      }
      if (closed) return;
      if (!state.busy) return finish(state);
      watched = state.job;
      status.textContent = jobText(state.job);
      updateButtons();
    }
  }
  // The server holds a preview or registration until a series rebuild ends. Say so when it takes a while.
  async function requestWhenReady(input, waitingText) {
    const timer = window.setTimeout(async () => {
      const state = await loadSeriesStatus().catch(() => null);
      if (requesting && !closed && (state?.building || state?.manualPending)) status.textContent = waitingText;
    }, 1000);
    try { return await requestSeriesRename(input); }
    finally { window.clearTimeout(timer); }
  }
  async function loadPreview() {
    retry.hidden = true;
    preview = null;
    display([]);
    status.textContent = '変更前後のファイル名を確認しています…';
    requesting = true;
    updateButtons();
    try {
      const result = await requestWhenReady({ action: 'rename-preview', ...selection },
        'シリーズ情報の更新を待っています。終わると変更前後のファイル名を表示します…');
      if (closed) return;
      if (result.job) return void watch(result.job);
      preview = result;
      const missing = preview.rows.filter(row => row.status === 'missing').length;
      status.textContent = preview.blocked || (preview.count ? `対象 ${preview.count}件。変更前後のファイル名を確認してください。` : '変更できるファイルはありません。') +
        (missing ? `見つからないファイルが ${missing}件あります。` : '');
      if (preview.blocked) retry.hidden = false;
      display(preview.rows);
    } catch (error) {
      status.textContent = error.message;
      retry.hidden = false;
    } finally {
      requesting = false;
      updateButtons();
    }
  }
  retry.addEventListener('click', loadPreview);
  run.addEventListener('click', async () => {
    if (requesting || !preview?.count || preview.blocked) return;
    requesting = true;
    updateButtons();
    status.textContent = '後処理に登録しています…';
    try {
      const { job } = await requestWhenReady({ action: 'rename-run', ...selection, token: preview.token },
        'シリーズ情報の更新を待っています。終わると後処理に登録します。閉じても処理は続きます。');
      requesting = false;
      dialog.close();
      announceFileOrganize(job);
    } catch (error) {
      if (closed) announceTask({ heading: 'リネームを登録できませんでした', detail: error.message, level: 'warning' });
      status.textContent = error.message;
      preview = null;
      retry.hidden = false;
    } finally {
      requesting = false;
      updateButtons();
    }
  });
  cancel.addEventListener('click', async () => {
    if (!watched || requesting) return;
    requesting = true;
    updateButtons();
    try {
      await requestSeriesRename({ action: 'rename-cancel', jobId: watched.id });
    } catch (error) {
      status.textContent = error.message;
    } finally {
      requesting = false;
      updateButtons();
    }
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { closed = true; dialog.remove(); trigger.focus(); }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  loadPreview();
}
