// The few Markdown forms release notes use: headings, lists, code and links. Built as text, never as HTML.
function appendInline(host, text) {
  const pattern = /`([^`]+)`|\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    host.append(text.slice(last, match.index));
    if (match[1]) {
      const code = document.createElement('code');
      code.textContent = match[1];
      host.append(code);
    } else {
      const link = document.createElement('a');
      link.href = match[3];
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = match[2];
      host.append(link);
    }
    last = match.index + match[0].length;
  }
  host.append(text.slice(last));
}

function renderNotes(host, notes) {
  let list = null;
  for (const line of notes.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    const item = /^[-*]\s+(.*)$/.exec(text);
    if (item) {
      if (!list) { list = document.createElement('ul'); host.append(list); }
      const entry = document.createElement('li');
      appendInline(entry, item[1]);
      list.append(entry);
      continue;
    }
    list = null;
    const heading = /^#+\s+(.*)$/.exec(text);
    const block = document.createElement(heading ? 'h4' : 'p');
    appendInline(block, heading ? heading[1] : text);
    host.append(block);
  }
}

export function openReleaseDialog({ current, releases }) {
  const [latest] = releases;
  const dialog = document.createElement('dialog');
  dialog.className = 'settings-save-dialog release-dialog';
  dialog.setAttribute('aria-labelledby', 'release-dialog-title');
  dialog.innerHTML = `<form method="dialog"><header><h2 id="release-dialog-title">Chinachuの更新が利用可能です</h2><button value="cancel" aria-label="閉じる">×</button></header>
    <div class="release-dialog-body"><dl><dt>現在のバージョン</dt><dd data-current></dd><dt>最新バージョン</dt><dd data-latest></dd></dl>
    <p>サーバーの端末で、Chinachuのフォルダから次を実行すると更新できます。</p><code class="release-dialog-command">./chinachu upgrade</code>
    <div class="release-dialog-notes" tabindex="0" role="region" aria-label="変更内容"></div></div>
    <footer><a class="button" target="_blank" rel="noopener">GitHubで見る ↗</a><button class="button primary" value="cancel">閉じる</button></footer></form>`;
  dialog.querySelector('[data-current]').textContent = current;
  dialog.querySelector('[data-latest]').textContent = `${latest.version}${latest.prerelease ? '（プレリリース）' : ''}`;
  dialog.querySelector('footer a').href = latest.url;
  const notes = dialog.querySelector('.release-dialog-notes');
  for (const release of releases) {
    const section = document.createElement('section');
    const heading = document.createElement('h3');
    const published = new Date(release.publishedAt).toLocaleDateString('ja-JP');
    heading.textContent = `${release.version}${release.prerelease ? '（プレリリース）' : ''}　${published}`;
    section.append(heading);
    // The body opens with its own version heading, already shown above.
    renderNotes(section, release.notes.replace(/^\s*#+\s+Chinachu\s+\S+[ \t]*\r?\n/, ''));
    notes.append(section);
  }
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
