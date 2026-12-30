import { announceTask } from './task-notice.js';
import { openImportUnregisteredDialog } from '../components/import-unregistered-dialog.js';
export async function requestTsFolderImport(input, signal) {
  const response = await fetch('/api/recorded-folder-import.json', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
    cache: 'no-store'
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result?.message || `取り込みを操作できませんでした（HTTP ${response.status}）。`);
  return result;
}

/** The files the last import left unregistered: { total, truncated, groups: [{ reason, count, files }] }. */
export async function loadUnregisteredImports(signal) {
  const response = await fetch('/api/recorded-folder-import.json', { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.message || `未登録のファイルを取得できませんでした（HTTP ${response.status}）。`);
  return result;
}

export function bindTsImportStart(button, feedback) {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    feedback.hidden = true;
    openTsImportDialog(button);
  });
}

// scope: { name, destinations } to read only the recording destinations on one disk (a storage card);
// without it every destination and its subfolders are read.
export function openTsImportDialog(button, scope = null) {
  {
    if (button.disabled) return;
    button.disabled = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'cleaner-dialog';
    dialog.setAttribute('aria-labelledby', 'ts-import-title');
    dialog.innerHTML = `<header class="cleaner-dialog-header"><h2 id="ts-import-title">ファイル取り込み</h2></header>
      <div class="cleaner-dialog-body">
        <p>${scope ? `「${escapeText(scope.name)}」の録画先とサブフォルダだけを対象に、未登録のファイルを自動登録します。ほかの録画先は読みません。` :
          '設定済みのすべての録画先とサブフォルダを対象に、未登録のファイルを自動登録します。'}</p>
        ${scope ? '' : `<p data-ledger-note>先に、移動した録画の保存場所を台帳に反映し、見つからない録画に「行方不明」の印を付けます。録画ファイルは変更しません。</p>`}
        <fieldset class="ts-import-kinds"><legend>取り込む種類</legend>
          <label><input type="checkbox" name="kind" value="ts" checked> TS（番組情報を特定し、録画結果へ登録）</label>
          <label><input type="checkbox" name="kind" value="mp4"> MP4（ライブラリへ登録。録画結果には入りません）</label>
        </fieldset>
        <p>録画を優先して待機・再開します。進捗は後処理のアイコンから確認できます。</p>
        <p data-feedback role="status" hidden></p>
      </div>
      <footer class="cleaner-dialog-footer"><button class="button" type="button" data-unregistered>前回の未登録の一覧</button><button class="button" type="button" data-cancel>キャンセル</button>
        <button class="button primary" type="button" data-start>取り込み開始</button></footer>`;
    const start = dialog.querySelector('[data-start]');
    const cancel = dialog.querySelector('[data-cancel]');
    const message = dialog.querySelector('[data-feedback]');
    const kinds = () => [...dialog.querySelectorAll('input[name="kind"]:checked')].map(input => input.value);
    dialog.addEventListener('change', () => {
      start.disabled = kinds().length === 0;
      // Only TS are in the ledger that is checked.
      const note = dialog.querySelector('[data-ledger-note]');
      if (note) note.hidden = !kinds().includes('ts');
    });
    dialog.querySelector('[data-unregistered]').addEventListener('click', openImportUnregisteredDialog);
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { if (start.disabled) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      button.disabled = false;
      if (button.isConnected) button.focus();
    }, { once: true });
    start.addEventListener('click', async () => {
      if (start.disabled) return;
      start.disabled = cancel.disabled = true;
      message.hidden = true;
      try {
        const selected = kinds();
        await requestTsFolderImport({ action: 'start-all', ...(selected.length === 1 && selected[0] === 'ts' ? {} : { kinds: selected }),
          ...(scope ? { destinations: scope.destinations } : {}) });
        dialog.close();
        // The notice from the post-processing icon says where to follow it; the page stays.
        announceTask({ heading: 'ファイル取り込みを後処理に登録しました',
          detail: [scope?.name, selected.map(kind => kind.toUpperCase()).join('・')].filter(Boolean).join('・'), registered: true });
      } catch (error) {
        message.textContent = error.message;
        message.hidden = false;
        start.disabled = cancel.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  }
}

function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}
