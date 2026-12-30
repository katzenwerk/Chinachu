import { loadRecordedMaintenance, requestRecordedMaintenance } from '../services/recorded-maintenance-client.js';
import { loadRecordedProgram } from '../services/program-detail-client.js';
import { loadSeriesContext } from '../services/program-actions.js';
import { loadSeriesProjection } from '../services/series-client.js';
import { mountRecordedPlayback, recordedPlaybackErrorText } from '../services/live-player-adapter.js';
import { extraParts, formatSplitTime, initialSplitRows, parseSplitTime } from '../services/recorded-split-model.js';
import { announceTask } from '../services/task-notice.js';

const LEAD_SECONDS = 5;
const size = bytes => bytes < 1e9 ? `${Math.max(1, Math.round(bytes / 1e6))}MB` : `${(bytes / 1e9).toFixed(1)}GB`;

function node(tag, className = '', text = null) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  return element;
}
function button(label, action, className = 'button') {
  const element = node('button', className, label);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

// The work and its episodes, for the names. A recording in no series keeps its own title.
async function loadWork(program, signal) {
  const context = await loadSeriesContext([program.channel?.id, program.start, program.seconds].join('|'));
  if (!context?.seriesId) return { title: program.title, held: [], episodes: [] };
  const { series } = await loadSeriesProjection({ id: context.seriesId, signal });
  const episodes = (series[0]?.episodes || []).filter(episode => episode.confirmed && Number.isSafeInteger(episode.number) && episode.number > 0)
    .map(episode => ({ number: episode.number, subtitle: episode.dictionarySubtitle || '' }));
  return { title: context.seriesTitle, held: context.episodes.filter(Number.isSafeInteger), episodes };
}

/** Splits one recording into a file per episode. Opens above the maintenance dialog, which stays open. */
export function openRecordedSplitDialog({ id, title, clockReset = false, onRequested = () => {} }) {
  const dialog = node('dialog', 'recorded-split-dialog');
  dialog.setAttribute('aria-labelledby', 'recorded-split-heading');
  const controller = new AbortController();
  let disposed = false, player = null, playerRequest = 0, checkRequest = 0, rows = [], work = null, program = null, selected = null, shiftLater = true;

  const header = node('header');
  const heading = node('h2', '', '話ごとに分割'); heading.id = 'recorded-split-heading';
  header.append(heading, node('p', '', title));
  const body = node('div', 'recorded-split-content');
  const message = node('p', 'recorded-split-message'); message.setAttribute('role', 'status');
  const footer = node('footer');
  dialog.append(header, body, message, footer);
  const say = (text = '', warning = false) => { message.textContent = text; message.classList.toggle('is-warning', warning); };

  // Player: made on the first press, then moved to each time asked for.
  const stage = node('div', 'recorded-split-player');
  const placeholder = node('p', '', '▶ を押すと、その時刻の5秒前から再生します。');
  const frame = node('div', 'recorded-split-frame'); frame.append(placeholder);
  const usePosition = button('この位置を使う', () => {
    const time = player?.engine?.currentTime;
    if (!selected || !Number.isFinite(time)) return;
    setStart(selected, Math.floor(time * 10) / 10);
  });
  usePosition.disabled = true;
  stage.append(frame, usePosition);

  function closePlayer() {
    playerRequest++;
    player?.destroy();
    player = null;
    frame.replaceChildren(placeholder);
    usePosition.disabled = true;
  }
  async function playAt(row) {
    const seconds = parseSplitTime(row.input.value);
    select(row);
    if (seconds === null) return say('開始位置を 13:03 や 1:15:30 の形で入力してください。', true);
    say();
    const from = Math.max(0, seconds - LEAD_SECONDS);
    if (player?.engine) {
      player.engine.seek(from);
      void Promise.resolve(player.engine.play()).catch(() => {});
      return;
    }
    const request = ++playerRequest;
    frame.replaceChildren();
    const showError = error => { if (request === playerRequest && !disposed) say(recordedPlaybackErrorText(error), true); };
    try {
      const mounted = await mountRecordedPlayback(frame, { playable: true, recordedId: id, category: program?.category, startSeconds: from,
        rememberPosition: false }, { onError: showError });
      if (disposed || request !== playerRequest) { mounted.destroy(); return; }
      player = mounted;
      usePosition.disabled = false;
    } catch (error) { showError(error); if (request === playerRequest) closePlayer(); }
  }

  function select(row) {
    selected = row;
    for (const item of rows) item.element?.classList.toggle('is-selected', item === row);
    usePosition.textContent = row ? `この位置を${rowName(row)}の開始にする` : 'この位置を使う';
  }
  function rowName(row) {
    return row.kind === 'episode' ? `第${row.number}話` : row.kind === 'skip' ? '書き出さない部分' : row.label || '名前のない回';
  }
  // Later rows move by the same amount: one break in the broadcast is then put right in one place.
  function setStart(row, seconds) {
    const moved = row.start === null ? 0 : seconds - row.start;
    row.start = seconds;
    row.input.value = formatSplitTime(seconds);
    if (shiftLater && moved) for (const later of rows.slice(rows.indexOf(row) + 1)) {
      if (later.start === null) continue;
      later.start = Math.max(0, later.start + moved);
      later.input.value = formatSplitTime(later.start);
    }
    say();
  }

  const list = node('div', 'recorded-split-rows');
  function rowElement(row) {
    const element = node('div', 'recorded-split-row');
    const input = node('input'); input.type = 'text'; input.inputMode = 'numeric'; input.placeholder = '0:00';
    input.value = row.start === null ? '' : formatSplitTime(row.start);
    input.setAttribute('aria-label', '開始位置');
    input.addEventListener('focus', () => select(row));
    input.addEventListener('change', () => {
      const seconds = parseSplitTime(input.value);
      if (seconds !== null) setStart(row, seconds);
      else if (input.value.trim() === '') row.start = null;
      else say('開始位置を 13:03 や 1:15:30 の形で入力してください。', true);
    });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      input.dispatchEvent(new Event('change'));
      void playAt(row);
    });
    const play = button('▶', () => playAt(row)); play.title = '5秒前から再生';
    play.setAttribute('aria-label', '入力した時刻の5秒前から再生');
    const choice = node('select'); choice.setAttribute('aria-label', '話');
    const numbers = new Set(work.episodes.map(episode => episode.number));
    const extra = work.held.filter(number => !numbers.has(number)).map(number => ({ number, subtitle: '' }));
    for (const episode of [...work.episodes, ...extra].sort((a, b) => a.number - b.number)) {
      choice.append(new Option(`第${episode.number}話${episode.subtitle ? `「${episode.subtitle}」` : ''}`, String(episode.number)));
    }
    choice.append(new Option('名前を入力', 'named'), new Option('書き出さない', 'skip'));
    choice.value = row.kind === 'episode' ? String(row.number) : row.kind;
    const label = node('input'); label.type = 'text'; label.placeholder = 'Ex.01 など'; label.value = row.label;
    label.setAttribute('aria-label', '名前'); label.hidden = row.kind !== 'named';
    label.addEventListener('input', () => { row.label = label.value; if (selected === row) select(row); });
    choice.addEventListener('change', () => {
      row.kind = ['named', 'skip'].includes(choice.value) ? choice.value : 'episode';
      row.number = row.kind === 'episode' ? Number(choice.value) : null;
      label.hidden = row.kind !== 'named';
      select(row);
    });
    const add = button('＋', () => {
      const added = { kind: 'named', number: null, label: '', start: null };
      rows.splice(rows.indexOf(row) + 1, 0, added);
      renderRows(); select(added); added.input.focus();
    });
    add.title = 'この下に行を足す'; add.setAttribute('aria-label', 'この下に行を足す');
    const remove = button('×', () => { rows.splice(rows.indexOf(row), 1); if (selected === row) select(null); renderRows(); });
    remove.title = 'この行を外す'; remove.setAttribute('aria-label', 'この行を外す'); remove.disabled = rows.length < 2;
    const what = node('div', 'recorded-split-what'); what.append(choice, label);
    element.append(input, play, what, add, remove);
    Object.assign(row, { element, input });
    return element;
  }
  function renderRows() { list.replaceChildren(...rows.map(rowElement)); select(selected && rows.includes(selected) ? selected : null); }

  function editView() {
    const interval = node('input'); interval.type = 'text'; interval.inputMode = 'numeric'; interval.placeholder = '30:00';
    interval.setAttribute('aria-label', '1話の長さ');
    const fill = () => {
      const seconds = parseSplitTime(interval.value) || (/^\d{1,3}$/.test(interval.value.trim()) ? Number(interval.value) * 60 : 0);
      if (!seconds) return say('1話の長さを 13:03 の形で入力してください。', true);
      const first = rows[0].start || 0;
      rows.forEach((row, index) => { row.start = first + index * seconds; row.input.value = formatSplitTime(row.start); });
      say();
    };
    interval.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); fill(); } });
    const tools = node('div', 'recorded-split-tools');
    const length = node('label', '', '1話の長さ'); length.append(interval);
    const shift = node('label'); const check = node('input'); check.type = 'checkbox'; check.checked = shiftLater;
    check.addEventListener('change', () => { shiftLater = check.checked; });
    shift.append(check, document.createTextNode('直した行より後ろも同じだけ動かす'));
    tools.append(length, button('この間隔で並べる', fill), shift);
    const side = node('div', 'recorded-split-side'); side.append(tools, list);
    body.replaceChildren(stage, side);
    renderRows();
    footer.replaceChildren(button('閉じる', () => dialog.close()), button('内容を確かめる', confirmPlan, 'button is-primary'));
  }

  function plan() {
    let previous = -1;
    const parts = rows.map(row => {
      const start = parseSplitTime(row.input.value);
      if (start === null) { select(row); throw new Error(`${rowName(row)}の開始位置を入力してください。`); }
      if (start <= previous) { select(row); throw new Error('開始位置は、上から早い順に並べてください。'); }
      if (row.kind === 'named' && !row.label.trim()) { select(row); throw new Error('名前を入力してください。'); }
      previous = start;
      const subtitle = work.episodes.find(episode => episode.number === row.number)?.subtitle || '';
      return row.kind === 'episode' ? { start, kind: 'episode', number: row.number, subtitle } :
        row.kind === 'named' ? { start, kind: 'named', label: row.label.trim() } : { start, kind: 'skip' };
    });
    return { title: work.title, parts };
  }
  const backButton = () => button('戻る', () => { checkRequest++; say(); editView(); });
  // What was asked for, shown at once while the names and the exact places are being found.
  function checkingView(split) {
    closePlayer();
    const table = node('ol', 'recorded-split-result');
    for (const [index, part] of split.parts.entries()) {
      const item = node('li', part.kind === 'skip' ? 'is-skip' : '');
      item.append(node('span', '', part.kind === 'skip' ? '（書き出さない）' : rowName(rows[index]) + (part.subtitle ? `「${part.subtitle}」` : '')),
        node('span', '', `開始 ${formatSplitTime(part.start)}`));
      table.append(item);
    }
    body.replaceChildren(table);
    const start = button('分割する', () => {}, 'button is-primary'); start.disabled = true;
    footer.replaceChildren(backButton(), start);
    say('切れる位置とファイル名を確かめています…');
  }
  async function confirmPlan() {
    let split;
    try { split = plan(); } catch (error) { return say(error.message, true); }
    const request = ++checkRequest;
    const left = () => disposed || request !== checkRequest;
    checkingView(split);
    try {
      let state = await requestRecordedMaintenance(id, { action: 'split-check', split }, controller.signal);
      while (state.job?.action === 'split-check' && ['queued', 'running'].includes(state.job.status)) {
        await new Promise(resolve => setTimeout(resolve, 700));
        if (left()) return;
        state = await loadRecordedMaintenance(id, controller.signal);
      }
      if (left()) return;
      if (state.job?.action !== 'split-check') throw new Error('この録画の別の処理が動いています。終わってからやり直してください。');
      if (state.job.status !== 'complete' || !state.job.split) throw new Error(state.job.message || '分割の内容を確かめられませんでした。');
      say();
      confirmView(state.job.split);
    } catch (error) {
      if (!left()) say(error.message, true);
    }
  }
  function confirmView(split) {
    const table = node('ol', 'recorded-split-result');
    for (const part of split.parts) {
      const item = node('li', part.kind === 'skip' ? 'is-skip' : '');
      const conflict = split.conflicts.includes(part.name);
      item.append(node('span', '', part.kind === 'skip' ? '（書き出さない）' : part.name),
        node('span', conflict ? 'is-warning' : '', conflict ? '同じ名前のファイルがあります' :
          `開始 ${formatSplitTime(Math.floor(part.at))}・長さ ${formatSplitTime(Math.round(part.seconds))}・${size(part.bytes)}`));
      table.append(item);
    }
    const count = split.parts.filter(part => part.kind !== 'skip').length;
    const enough = split.freeBytes > split.needBytes;
    const summary = node('div', 'recorded-split-summary');
    summary.append(node('p', '', `${count}本のファイルを ${split.directory} に作ります。元の録画は残ります。`),
      node('p', enough ? '' : 'is-warning', enough ? `${size(split.needBytes)} 使い、空きは ${size(split.freeBytes - split.needBytes)} になります。` :
        `空き容量が足りません（必要 ${size(split.needBytes)}・空き ${size(split.freeBytes)}）。`));
    body.replaceChildren(summary, table);
    const start = button('分割する', async () => {
      start.disabled = true;
      try {
        const token = (await loadRecordedMaintenance(id, controller.signal)).job?.split?.token;
        if (token !== split.token) throw new Error('内容を確かめ直してください。');
        const state = await requestRecordedMaintenance(id, { action: 'split', token }, controller.signal);
        announceTask({ heading: '分割を後処理に登録しました', detail: `${work.title}・${count}本`, registered: true });
        onRequested(state);
        dialog.close();
      } catch (error) { if (!disposed) { start.disabled = false; say(error.message, true); } }
    }, 'button is-primary');
    start.disabled = !enough || split.conflicts.length > 0;
    footer.replaceChildren(backButton(), start);
  }

  dialog.addEventListener('cancel', event => {
    // Escape ends the playback first, so that the times typed in are not lost with it.
    if (!player) return;
    event.preventDefault();
    if (!document.fullscreenElement && !dialog.querySelector('.player-stage.is-expanded')) closePlayer();
  });
  dialog.addEventListener('close', () => {
    disposed = true; controller.abort(); closePlayer(); dialog.remove();
  }, { once: true });
  footer.append(button('閉じる', () => dialog.close()));
  say('録画と作品の情報を読み込んでいます…');
  document.body.append(dialog); dialog.showModal();
  (async () => {
    program = await loadRecordedProgram(id, controller.signal);
    if (!program) throw new Error('録画の情報を取得できませんでした。');
    work = await loadWork(program, controller.signal);
    if (disposed) return;
    const initial = initialSplitRows({ program, title: work.title, episodes: work.held });
    rows = initial.rows;
    say();
    editView();
    if (clockReset) say('録画中に時刻の情報が乱れた記録があります。切る位置を ▶ で確かめてから分割してください。', true);
    else if (!initial.regular && rows.length > 1) say(`放送の長さを話数で割り切れないため、開始位置は空けてあります。${extraParts(program.fullTitle, work.title).length ? '特別編などの行も足してあります。' : ''}`);
  })().catch(error => { if (!disposed) say(error.message, true); });
  return dialog;
}
