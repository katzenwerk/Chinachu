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

export function bindTsImportStart(button, feedback) {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    feedback.hidden = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'cleaner-dialog';
    dialog.setAttribute('aria-labelledby', 'ts-import-title');
    dialog.innerHTML = `<header class="cleaner-dialog-header"><h2 id="ts-import-title">TS取り込み</h2></header>
      <div class="cleaner-dialog-body">
        <p>設定済みのすべての録画先とサブフォルダを対象に、未登録TSの番組情報を特定し、録画結果へ自動登録します。</p>
        <p>録画を優先して待機・再開します。進捗は「サービスとログ」のTask画面で確認できます。</p>
        <p data-feedback role="status" hidden></p>
      </div>
      <footer class="cleaner-dialog-footer"><button class="button" type="button" data-cancel>キャンセル</button>
        <button class="button primary" type="button" data-start>取り込み開始</button></footer>`;
    const start = dialog.querySelector('[data-start]');
    const cancel = dialog.querySelector('[data-cancel]');
    const message = dialog.querySelector('[data-feedback]');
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
        await requestTsFolderImport({ action: 'start-all' });
        dialog.close();
        if (button.isConnected) window.location.hash = '#log?tab=task';
      } catch (error) {
        message.textContent = error.message;
        message.hidden = false;
        start.disabled = cancel.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
