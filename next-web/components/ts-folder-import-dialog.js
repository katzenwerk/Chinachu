import { requestTsFolderImport } from '../services/ts-folder-import-client.js';

let openDialog;

export function openTsFolderImportDialog() {
  if (openDialog?.isConnected) { openDialog.focus(); return openDialog; }
  const dialog = document.createElement('dialog');
  openDialog = dialog;
  dialog.className = 'cleaner-dialog recorded-folder-dialog';
  dialog.setAttribute('aria-labelledby', 'ts-folder-import-title');
  dialog.innerHTML = `
    <form>
      <header class="cleaner-dialog-header">
        <div><h2 id="ts-folder-import-title">TSフォルダ取り込み</h2>
        <p>指定したフォルダの直下を精査します。登録は「ログ → タスク」で結果を確認してから開始します。</p></div>
      </header>
      <div class="cleaner-dialog-body">
        <fieldset class="cleaner-dialog-options">
          <label class="cleaner-dialog-policy">録画先 <select name="destination" required></select></label>
          <label class="cleaner-dialog-policy">配下のフォルダ（空欄で録画先の直下） <input name="subfolder" type="text" autocomplete="off"></label>
        </fieldset>
        <p data-feedback role="status"></p>
      </div>
      <footer class="cleaner-dialog-footer">
        <button class="button" data-close type="button">閉じる</button>
        <button class="button" data-start type="submit" disabled>一覧取得を開始</button>
        <a data-tasks href="#log?tab=task" hidden>ログのタスクを開く</a>
      </footer>
    </form>`;
  const form = dialog.querySelector('form');
  const picker = form.elements.namedItem('destination');
  const subfolder = form.elements.namedItem('subfolder');
  const start = dialog.querySelector('[data-start]');
  const feedback = dialog.querySelector('[data-feedback]');
  const tasks = dialog.querySelector('[data-tasks]');
  const controller = new AbortController();
  dialog.addEventListener('close', () => { controller.abort(); dialog.remove(); }, { once: true });
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  tasks.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (start.disabled) return;
    start.disabled = true;
    try {
      await requestTsFolderImport({ action: 'start', destination: picker.value, subfolder: subfolder.value.trim() }, controller.signal);
      feedback.textContent = '一覧取得を受け付けました。';
      tasks.hidden = false;
      tasks.focus();
    } catch (error) {
      feedback.textContent = error.message;
      start.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
  requestTsFolderImport(null, controller.signal).then(({ destinations }) => {
    for (const destination of destinations) {
      const option = document.createElement('option');
      option.value = destination.path;
      option.textContent = `${destination.name} (${destination.path})`;
      picker.append(option);
    }
    if (!destinations.length) feedback.textContent = '設定済みの録画先がありません。';
    start.disabled = !destinations.length;
  }).catch(error => { if (dialog.isConnected) feedback.textContent = error.message; });
  return dialog;
}
