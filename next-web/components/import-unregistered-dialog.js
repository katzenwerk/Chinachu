// The files the last file import left unregistered, grouped by reason. View only.
import { loadUnregisteredImports } from '../services/ts-folder-import-client.js';

let currentDialog = null;
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

// The importer's reasons are written for its API; say the same in terms of the file.
const REASON_TEXT = new Map([
  ['既存録画の所在修復候補です。', '登録済みですが、保存場所が変わっています。「台帳整理」で直せます。'],
  ['TS内の情報から終了済みの番組を一意に特定できません。', 'TSの番組情報から、放送済みの番組を1つに特定できませんでした。'],
  ['空でない通常のTSファイルを指定してください。', 'ファイルが空か、通常のファイルではありません。'],
  ['空でない通常のMP4ファイルを指定してください。', 'ファイルが空か、通常のファイルではありません。'],
  ['フォルダ内の候補が番組キーまたはファイル実体で競合しています。', '同じ番組、または同じ中身のファイルが、ほかの候補と重なっています。'],
  ['同じ番組に録画漏れ・スキップの履歴があります。', 'この番組には録画漏れ・スキップの記録があるため、登録を見送りました。']
]);
export const unregisteredReasonText = reason => REASON_TEXT.get(reason) || reason || '理由が記録されていません。';

function splitPath(value) {
  const text = String(value || '');
  const slash = text.lastIndexOf('/');
  return slash === -1 ? { name: text, folder: '' } : { name: text.slice(slash + 1), folder: text.slice(0, slash) };
}

function groupsHtml(result) {
  if (!result.total) return '<p class="import-unregistered-empty">前回の取り込みで未登録のファイルはありません。</p>';
  const merged = new Map();
  for (const group of result.groups || []) {
    const text = unregisteredReasonText(group.reason);
    const entry = merged.get(text) ?? merged.set(text, { count: 0, files: [] }).get(text);
    entry.count += group.count;
    entry.files.push(...(group.files || []));
  }
  const sections = [...merged].sort((a, b) => b[1].count - a[1].count).map(([text, { count, files }]) => {
    const rows = files.map(file => {
      const { name, folder } = splitPath(file);
      return `<li><span class="import-unregistered-name">${escape(name || '（パス不明）')}</span>` +
        (folder ? `<span class="import-unregistered-folder">${escape(folder)}</span>` : '') + '</li>';
    }).join('');
    const hidden = count - files.length;
    return `<section class="import-unregistered-group"><h3>${escape(text)}<span>${count}件</span></h3>` +
      `<ul>${rows}</ul>${hidden > 0 ? `<p class="import-unregistered-more">ほか ${hidden}件は一覧に載せていません。</p>` : ''}</section>`;
  }).join('');
  return sections;
}

export function openImportUnregisteredDialog() {
  if (currentDialog?.isConnected) { currentDialog.focus(); return currentDialog; }
  const dialog = document.createElement('dialog');
  dialog.className = 'cleaner-dialog import-unregistered-dialog';
  dialog.setAttribute('aria-labelledby', 'import-unregistered-title');
  dialog.innerHTML = `<header class="cleaner-dialog-header"><div><h2 id="import-unregistered-title">取り込みで未登録のファイル</h2>
      <p data-summary>読み込み中…</p></div></header>
    <div class="cleaner-dialog-body" data-body></div>
    <footer class="cleaner-dialog-footer"><button class="button" type="button" data-close>閉じる</button></footer>`;
  currentDialog = dialog;
  const controller = new AbortController();
  const summary = dialog.querySelector('[data-summary]');
  const body = dialog.querySelector('[data-body]');
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { controller.abort(); dialog.remove(); if (currentDialog === dialog) currentDialog = null; });
  document.body.append(dialog);
  dialog.showModal();
  loadUnregisteredImports(controller.signal).then(result => {
    if (!dialog.isConnected) return;
    const started = result.startedAt ? new Date(result.startedAt).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }) : '';
    summary.textContent = result.total ? `${started ? started + ' に始めた' : '前回の'}取り込みで ${result.total}件` : '';
    body.innerHTML = groupsHtml(result);
  }, failure => {
    if (!dialog.isConnected || controller.signal.aborted) return;
    summary.textContent = '';
    body.innerHTML = `<p class="import-unregistered-empty" role="alert">${escape(failure.message)}</p>`;
  });
  return dialog;
}
