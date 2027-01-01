import { requestSeriesFiles } from '../services/series-client.js';
import { announceFileOrganize, announceTask } from '../services/task-notice.js';
import { formatStorageGB } from '../services/storage-thresholds.js';

const FORM = `<header class="cleaner-dialog-header"><h2 id="series-gather-title">フォルダをまとめる</h2></header>
  <div class="cleaner-dialog-body"><p data-series></p>
  <fieldset class="cleaner-dialog-options" data-folders><legend>移動元（チェックしたフォルダから、この作品のファイルを移します）</legend></fieldset>
  <fieldset class="cleaner-dialog-options" data-targets><legend>移動先（選んだフォルダにまとめます）</legend></fieldset>
  <details data-files hidden><summary></summary><ul class="cleaner-dialog-result-list"></ul></details></div>
  <p class="series-rename-status" data-status role="status"></p>
  <footer class="cleaner-dialog-footer"><button class="button" type="button" data-close>閉じる</button>
  <button class="button primary button-with-spinner" type="button" data-run>フォルダをまとめる</button></footer>`;

const formatBytes = bytes => formatStorageGB(bytes / 1024 / 1024, 1);
const counts = ({ ts, mp4 }) => [ts && `録画 ${ts}件`, mp4 && `MP4 ${mp4}件`].filter(Boolean).join('・');

function option(type, name, value, label, notes) {
  const row = document.createElement('label');
  const input = Object.assign(document.createElement('input'), { type, name, value });
  const text = document.createElement('span');
  text.textContent = label;
  const small = document.createElement('small');
  small.textContent = notes.filter(Boolean).join('・');
  text.append(small);
  row.append(input, text);
  return { row, input };
}

// The move itself is a post-processing task in the Operator, listed there with its progress.
export function openSeriesGatherDialog(series, trigger) {
  const dialog = document.createElement('dialog');
  dialog.className = 'cleaner-dialog recorded-folder-dialog';
  dialog.setAttribute('aria-labelledby', 'series-gather-title');
  dialog.innerHTML = FORM;
  dialog.querySelector('[data-series]').textContent = series.title;
  const find = name => dialog.querySelector(`[data-${name}]`);
  const status = find('status'), run = find('run'), files = find('files');
  const skipped = new Set();
  let preview = null, sending = false, closed = false, latest = 0;

  function updateButton() {
    run.disabled = sending || !preview?.count || Boolean(preview.blocked || preview.short);
    run.classList.toggle('is-running', sending);
    run.setAttribute('aria-busy', String(sending));
  }
  function renderOptions() {
    const focused = document.activeElement?.closest?.('dialog') === dialog ? document.activeElement : null;
    const kept = focused?.name && `input[name="${focused.name}"][value="${focused.value}"]`;
    const { targets, folders, rule } = preview;
    find('targets').replaceChildren(find('targets').querySelector('legend'), ...targets.map(target => {
      const chosen = target.key === preview.target;
      const path = target.path || (chosen && preview.folder ? preview.folder.path : `${target.root}/（作品のフォルダ）`);
      const { row, input } = option('radio', 'gather-target', target.key, path, [
        target.destination,
        // Why it is offered.
        target.count && `この作品のファイルが${target.count}件あります`,
        target.rule && `今のルールの録画先です（${rule.total}件中${rule.matched}件）`,
        !target.count && !target.rule && '登録してある録画先です',
        chosen && preview.folder?.create && 'フォルダを新しく作ります',
        Number.isFinite(target.freeBytes) && `空き ${formatBytes(target.freeBytes)}`]);
      input.checked = chosen;
      input.addEventListener('change', () => load(target.key));
      return row;
    }));
    // The destination is shown below, with the number of files it has.
    const sources = folders.filter(folder => folder.key !== preview.target);
    find('folders').hidden = !sources.length;
    find('folders').replaceChildren(find('folders').querySelector('legend'), ...sources.map(folder => {
      const { row, input } = option('checkbox', 'gather-folder', folder.key,
        folder.path, [folder.destination, counts(folder), !folder.destination && '登録した録画先の外にあるため移せません']);
      input.disabled = !folder.destination;
      input.checked = !input.disabled && !skipped.has(folder.key);
      input.addEventListener('change', () => {
        if (input.checked) skipped.delete(folder.key); else skipped.add(folder.key);
        load(preview.target);
      });
      return row;
    }));
    if (kept) dialog.querySelector(kept)?.focus();
  }
  function renderFiles() {
    files.hidden = !preview.rows.length;
    const held = preview.rows.length - preview.count;
    files.querySelector('summary').textContent = `ファイルの一覧（${preview.count}件${held ? `、移せないもの ${held}件` : ''}）`;
    files.querySelector('ul').replaceChildren(...preview.rows.map(row => {
      const item = document.createElement('li');
      if (row.kind === 'mp4') item.append(Object.assign(document.createElement('span'), { className: 'series-rename-kind', textContent: 'MP4' }));
      item.append(Object.assign(document.createElement('code'), { textContent: row.name }));
      const note = row.reason || (Number.isFinite(row.size) ? formatBytes(row.size) : '');
      if (note) item.append(Object.assign(document.createElement('small'), { textContent: note }));
      return item;
    }));
  }
  function summary() {
    if (preview.blocked) return preview.blocked;
    if (preview.short) return preview.short;
    if (!preview.count) return preview.rows.length ? '移せるファイルがありません。一覧で理由を確認してください。' : '移すファイルはありません。';
    const total = `${preview.count}件・${formatBytes(preview.bytes)}`;
    if (!preview.copyBytes) return `${total}（空き容量は変わりません）`;
    const part = preview.copyBytes < preview.bytes ? `うち${formatBytes(preview.copyBytes)}を` : '';
    return `${total}（${part}別のディスクへ移動）`;
  }
  async function load(target) {
    const turn = ++latest;
    const previous = preview;
    if (preview) preview = { ...preview, count: 0 };
    status.textContent = '移すファイルを確認しています…';
    updateButton();
    try {
      const result = await requestSeriesFiles({ action: 'gather-preview', seriesId: series.id, ...(target ? { target } : {}), skipped: [...skipped] },
        () => { if (turn === latest && !closed) status.textContent = 'シリーズ情報の更新を待っています。終わると表示します…'; });
      if (closed || turn !== latest) return;
      preview = result;
      renderOptions();
      renderFiles();
      status.textContent = summary();
    } catch (error) {
      if (closed || turn !== latest) return;
      status.textContent = error.message;
      // Back to the choice that could be shown, so that another one can be made.
      if (previous) { preview = { ...previous, count: 0, rows: [] }; renderOptions(); renderFiles(); }
    }
    updateButton();
  }
  run.addEventListener('click', async () => {
    if (run.disabled) return;
    sending = true;
    updateButton();
    status.textContent = '後処理に登録しています…';
    try {
      const { job } = await requestSeriesFiles({ action: 'gather-run', seriesId: series.id, token: preview.token });
      dialog.close();
      announceFileOrganize(job);
    } catch (error) {
      if (closed) announceTask({ heading: '移動を登録できませんでした', detail: error.message, level: 'warning' });
      preview = { ...preview, count: 0 };
      status.textContent = error.message;
    } finally {
      sending = false;
      updateButton();
    }
  });
  find('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { closed = true; dialog.remove(); trigger.focus(); }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  load(null);
}
