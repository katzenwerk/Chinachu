import { createProgramHover, programHoverInfo, setProgramHover } from '../components/program-hover.js';
import { requestAutoThumbnailAction, requestPostProcessingHold } from '../services/auto-ts-analysis-client.js';
import { openImportUnregisteredDialog } from '../components/import-unregistered-dialog.js';
import { requestTsFolderImport } from '../services/ts-folder-import-client.js';
import { POSTPROCESS_HOLD_HINT, postprocessHoldLabel, postprocessTypeName } from '../services/postprocess-labels.js';
import { isLibraryId } from '../services/recorded-maintenance-client.js';
import { cancelTask } from '../services/task-notice.js';

const REFRESH_MS = 5000;

const SECTIONS = [
  ['tasks', 'タスク状態', renderTasks],
  ['thumbnails', 'サムネイル自動補完', renderAutoThumbnail],
  ['waiting', '実行中・待機中のタスク', renderWaiting],
  ['completed', '直近の完了タスク', renderCompleted],
  ['current', '現在のTS解析状況', renderCurrentTs],
  ['results', '最近のTS解析結果', renderTsResults]
];

function node(tag, className = '', value = null) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== null) element.textContent = String(value);
  return element;
}
const typeName = postprocessTypeName;
function number(value) { return Number.isFinite(Number(value)) ? Number(value) : 0; }
function clock(value) {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? new Date(time).toLocaleTimeString('ja-JP', {
    hour: '2-digit', minute: '2-digit', hour12: false
  }) : '--:--';
}
function elapsed(value) {
  const seconds = Math.max(0, Math.round(number(value) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}分${seconds % 60}秒` : `${seconds}秒`;
}
function detailLink(id, title, programs = {}) {
  if (isLibraryId(id)) return node('span', '', title);
  const link = node('a', 'postprocess-detail-link', title);
  link.href = `#program?id=${encodeURIComponent(id)}`;
  const program = programs[String(id)];
  if (program) {
    const channel = program.channel || {};
    setProgramHover(link, () => programHoverInfo(program, {
      channelLogoUrl: channel.id && channel.hasLogoData === true
        ? `/api/channel/${encodeURIComponent(channel.id)}/logo.png` : null
    }));
  }
  return link;
}
function status(value, label) {
  const span = node('span', `postprocess-state is-${value}`, label);
  return span;
}
function dataTable(headers, rows, keys = []) {
  const wrap = node('div', 'postprocess-table-scroll');
  const table = node('table', 'postprocess-table');
  const head = node('thead');
  const heading = node('tr');
  for (const name of headers) heading.append(node('th', '', name));
  head.append(heading);
  const body = node('tbody');
  for (const [index, cells] of rows.entries()) {
    const row = node('tr');
    row.dataset.taskKey = keys[index] || String(index);
    for (const value of cells) {
      const cell = node('td');
      if (value instanceof Node) cell.append(value);
      else cell.textContent = String(value ?? '');
      row.append(cell);
    }
    body.append(row);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}
function empty(message) { return node('p', 'postprocess-empty', message); }

const TASK_STATES = { idle: '空き', running: '実行中', waiting: '待機中', held: '保留' };

function actionButton(action, title, jobId) {
  const button = node('button', 'button', title);
  button.type = 'button';
  button.dataset.folderImportAction = action;
  if (jobId) button.dataset.jobId = jobId;
  return button;
}

// View only: which files the last import left out, and why.
function unregisteredButton() {
  const list = node('button', 'button', '未登録の一覧');
  list.type = 'button';
  list.dataset.importUnregistered = '';
  return list;
}

function importControls(task, details, unregistered = 0) {
  if (!task) return;
  const actions = node('div', 'postprocess-action-row');
  if (task.id && task.phase !== 'complete') {
    if (task.paused) {
      actions.append(actionButton('resume', '再開', task.id), actionButton('end', 'タスクを終了', task.id));
    } else {
      // Only journals from the retired per-folder import stop at approval; bulk imports register without review.
      if (!task.all && task.phase === 'approval') {
        details.append(node('p', 'postprocess-muted', '旧方式で開始したタスクです。停止してタスクを終了し、ファイル取り込みをやり直してください。'));
      }
      actions.append(actionButton('pause', '停止', task.id));
    }
  }
  if (unregistered > 0) {
    actions.append(unregisteredButton());
  }
  if (actions.children.length) details.append(actions);
}

function renderTasks(data) {
  // Idle kinds with nothing left are not shown. A kind that can be retried stays even when idle.
  const queues = (data.queues || []).filter(item => item.state !== 'idle' || Number(item.remaining) > 0 ||
    (item.type === 'ffprobe' && data.importProbeRetry) || (item.type === 'match' && item.retry));
  const rows = queues.map(item => {
    const details = node('div', 'postprocess-task-note', item.note);
    if (item.type === 'folder-import') importControls(data.folderImport, details, item.unregistered);
    if (item.cancellable && (item.jobId || item.batchId)) {
      // Work the user registered that has not started yet, or that can be stopped.
      const actions = node('div', 'postprocess-action-row');
      const cancel = node('button', 'button', item.running ? '中止' : '取り消す');
      cancel.type = 'button';
      cancel.dataset.taskCancel = item.type;
      if (item.running) cancel.dataset.running = '';
      if (item.jobId) cancel.dataset.jobId = item.jobId;
      if (item.batchId) cancel.dataset.batchId = item.batchId;
      actions.append(cancel);
      details.append(actions);
    }
    if ((item.type === 'ffprobe' && data.importProbeRetry) || (item.type === 'match' && item.retry)) {
      const actions = node('div', 'postprocess-action-row');
      actions.append(actionButton(item.type === 'match' ? 'retry-match' : 'retry-ffprobe', '再試行'));
      details.append(actions);
    }
    return [typeName(item.type), status(item.state, TASK_STATES[item.state]),
      item.remaining == null ? '—' : `${number(item.remaining)}件`, details];
  });
  return rows.length ? dataTable(['処理種別', '状態', '残件数', '備考'], rows, queues.map(item => item.type)) :
    empty(data.queues ? '実行中・待機中の処理はありません' : '状態を取得中です');
}
function renderAutoThumbnail(data) {
  const auto = data.autoThumbnail;
  if (!auto) return empty('Operatorが自動補完の状態表示に対応していません。');
  const box = node('div');
  if (auto.error) { const error = node('p', '', auto.error); error.setAttribute('role', 'alert'); box.append(error); }
  const control = node('button', 'button', auto.paused ? '再開' : '一時停止');
  control.type = 'button'; control.dataset.thumbnailAutoAction = auto.paused ? 'thumbnail-auto-resume' : 'thumbnail-auto-pause';
  box.append(control);
  return box;
}
function renderCurrentTs(data) {
  const auto = data.auto || {};
  const active = data.currentTs;
  if (!active) {
    const explanations = {
      disabled: '自動解析は無効です。手動解析は録画詳細から実行できます。',
      paused: '自動解析は一時停止中です。',
      held: '後処理の全体停止中です。',
      complete: '対象の未解析録画はありません。',
      'recording-limit': '録画本数の条件が整うまで待機しています。',
      'recording-transition': '録画切替が近いため待機しています。',
      'manual-running': '手動のメンテナンス処理を優先しています。',
      idle: '自動解析の実行条件を確認しています。'
    };
    return empty(explanations[auto.state] || 'TS解析は現在実行していません。');
  }
  const box = node('div', 'postprocess-current');
  const line = node('div', 'postprocess-current-heading');
  line.append(status('running', active.mode === 'manual' ? '手動解析中' : '自動解析中'));
  const title = active.id ? detailLink(active.id, active.title || active.id, data.programs)
    : node('strong', '', active.title || '対象ファイル確認中');
  title.classList.add('postprocess-clip');
  line.append(title);
  const percentage = active.mode === 'auto' && number(active.size) > 0
    ? Math.min(100, Math.floor(100 * number(active.bytesRead) / number(active.size))) : null;
  if (percentage !== null) line.append(node('strong', 'postprocess-percent', `${percentage}%`));
  box.append(line);
  box.append(node('p', 'postprocess-path', active.recordedPath || '録画パス未取得'));
  if (percentage !== null) {
    const progress = node('progress', 'postprocess-progress');
    progress.max = 100;
    progress.value = percentage;
    box.append(progress);
    box.append(node('p', 'postprocess-muted postprocess-bytes', `${(number(active.bytesRead) / 1048576).toFixed(0)} / ${(number(active.size) / 1048576).toFixed(0)} MiB`));
  } else {
    box.append(node('p', 'postprocess-muted', active.mode === 'manual' ? '手動解析の進捗率は取得していません。' : '録画ファイルを確認しています。'));
  }
  return box;
}
function renderWaiting(data) {
  const running = (data.running || []).map(item => [
    status('running', '実行中'), typeName(item.type),
    taskTarget(item, data),
    clock(item.startedAt)
  ]);
  const waiting = (data.waiting || []).map(item => [
    status(item.state || 'waiting', TASK_STATES[item.state || 'waiting']), typeName(item.type),
    taskTarget(item, data),
    clock(item.queuedAt)
  ]);
  const rows = running.concat(waiting);
  if (!rows.length) return empty('実行中・待機中のタスクはありません。');
  const box = node('div');
  box.append(dataTable(['状態', '処理', '対象・内容', '開始／受付'], rows,
    [...(data.running || []), ...(data.waiting || [])].map(item => `${item.type}:${item.id || item.file || item.title}:${item.startedAt || item.queuedAt}`)));
  if (number(data.queuedTotal) > waiting.length) {
    box.append(node('p', 'postprocess-muted',
      `ほか ${number(data.queuedTotal) - waiting.length}件を省略しています。`));
  }
  return box;
}
function taskTarget(item, data) {
  const target = node('div');
  target.append(item.id ? detailLink(item.id, item.title || item.id, data.programs) : node('span', '', item.title || '—'));
  const detail = item.detail || item.note;
  if (detail) target.append(node('div', 'postprocess-muted', detail));
  return target;
}

function completedStatus(value, type) {
  // An import's unregistered files wait for nothing, so they are not called held.
  if (value === 'held') return status('held', type === 'folder-import' ? '未登録あり' : '保留あり');
  // What an analysis found is shown in the TS results; here it only counts as finished.
  return value === 'interrupted' ? status('idle', '中断') :
    value === 'cancelled' ? status('idle', '中止') :
    value === 'failed' ? status('failed', '失敗') : status('complete', '完了');
}
function completedTarget(item, data, unregistered) {
  const target = taskTarget(item, data);
  if (unregistered) {
    const actions = node('div', 'postprocess-action-row');
    actions.append(unregisteredButton());
    target.append(actions);
  }
  return target;
}
function renderCompleted(data) {
  // The list is that of the last import only.
  const lastImport = Number(data.folderImport?.held) > 0 && (data.completed || []).find(item => item.type === 'folder-import');
  const rows = (data.completed || []).map(item => [
    clock(item.finishedAt),
    typeName(item.type),
    completedTarget(item, data, item === lastImport),
    elapsed(item.durationMs),
    completedStatus(item.status, item.type)
  ]);
  return rows.length ? dataTable(['終了時刻', '処理種別', '対象・内容', '所要時間', '結果'], rows,
    (data.completed || []).map(item => `${item.type}:${item.id}:${item.finishedAt}`)) :
    empty('Operator起動後の完了履歴はまだありません。');
}
function tsStatus(value) {
  return value === 'SUSPECT' ? status('warning', '問題あり') :
    value === 'ERROR' ? status('failed', '失敗') : status('complete', 'OK');
}
function renderTsResults(data) {
  const rows = (data.recentTs || []).map(item => {
    // Findings only at the closing boundary, or checked by playback, are OK here as on the other screens.
    const okNote = { boundary: '終了境界', reviewed: '確認済み' }[item.review];
    const result = node('div', 'postprocess-result-summary');
    result.append(tsStatus(okNote ? 'NO_FINDINGS' : item.status));
    result.append(node('span', 'postprocess-result-text',
      item.status === 'ERROR' ? (item.error || '解析に失敗しました') :
      okNote ? `${okNote}（CC ${item.ccErrorEvents}件）` :
      item.status === 'SUSPECT' ? `CC ${item.ccErrorEvents}件 / 時間飛び ${item.pcrGapEvents}件` : '異常未検出'));
    return [clock(item.checkedAt), detailLink(item.id, item.title, data.programs), result];
  });
  return rows.length ? dataTable(['解析', '録画番組', '結果・内容'], rows, (data.recentTs || []).map(item => String(item.id))) :
    empty('解析結果はまだ記録されていません。');
}

export function renderPostprocessPage(container) {
  const root = node('div', 'postprocess-page');
  const heading = node('div', 'postprocess-heading');
  heading.append(node('h2', '', '後処理モニター'));
  const headingSide = node('div', 'postprocess-heading-side');
  const updated = node('span', 'postprocess-muted', '状態取得中…');
  // Operator-wide hold: running work finishes, nothing new starts until released.
  const holdState = node('span', 'postprocess-state is-held', '全体停止中');
  holdState.hidden = true;
  const holdButton = node('button', 'button postprocess-hold-button', postprocessHoldLabel(false));
  holdButton.type = 'button';
  holdButton.hidden = true;
  holdButton.title = POSTPROCESS_HOLD_HINT;
  headingSide.append(updated, holdState, holdButton);
  heading.append(headingSide);
  root.append(heading);
  const error = node('p', 'postprocess-error');
  error.hidden = true;
  root.append(error);
  const grid = node('div', 'postprocess-grid');
  const sections = new Map();
  for (const [id, title, render] of SECTIONS) {
    const section = node('section', 'panel postprocess-section');
    section.dataset.section = id;
    section.append(node('h3', 'postprocess-section-heading', title));
    const content = node('div', 'postprocess-section-body');
    content.append(empty('取得中…'));
    section.append(content);
    grid.append(section);
    sections.set(id, { content, render, signature: '' });
  }
  root.append(grid);
  root.append(node('p', 'postprocess-muted postprocess-note',
    '完了タスクはOperator起動後の最新20件です。TS解析結果は録画管理台帳に保存された最新5件を表示します。'));
  container.replaceChildren(root);
  const hover = createProgramHover(root);

  let disposed = false;
  let fetching = false;
  const controller = new AbortController();
  const actionFeedback = node('p', 'postprocess-error');
  actionFeedback.setAttribute('role', 'status');
  actionFeedback.hidden = true;
  error.after(actionFeedback);
  let acting = false;
  root.addEventListener('click', async event => {
    if (event.target.closest('[data-import-unregistered]')) {
      openImportUnregisteredDialog();
      return;
    }
    const cancel = event.target.closest('[data-task-cancel]');
    if (cancel) {
      if (acting) return;
      acting = cancel.disabled = true;
      actionFeedback.hidden = true;
      try {
        await cancelTask({ type: cancel.dataset.taskCancel, running: 'running' in cancel.dataset, jobId: cancel.dataset.jobId, batchId: cancel.dataset.batchId });
        await refresh();
      }
      catch (failure) { if (!disposed) { actionFeedback.textContent = failure.message; actionFeedback.hidden = false; } }
      finally { acting = false; if (cancel.isConnected) cancel.disabled = false; }
      return;
    }
    const button = event.target.closest('[data-folder-import-action]');
    if (!button || acting) return;
    acting = true;
    button.disabled = true;
    actionFeedback.hidden = true;
    try {
      await requestTsFolderImport({ action: button.dataset.folderImportAction, jobId: button.dataset.jobId }, controller.signal);
      await refresh();
    } catch (failure) {
      if (!disposed) {
        actionFeedback.textContent = failure.message;
        actionFeedback.hidden = false;
      }
    } finally {
      acting = false;
      button.disabled = false;
    }
  });
  async function refresh() {
    if (disposed || fetching || document.hidden) return;
    fetching = true;
    try {
      const response = await fetch('/api/recorded/auto-analysis.json?monitor=1', {
        headers: { Accept: 'application/json' }, cache: 'no-store', signal: controller.signal
      });
      if (!response.ok) throw new Error(`モニターAPIの取得に失敗しました（HTTP ${response.status}）。`);
      const data = await response.json();
      if (data?.monitorVersion !== 1) throw new Error(data?.message || 'Operatorがモニターに対応していません。');
      if (disposed) return;
      for (const [id, section] of sections) {
        // Retain unchanged rows and HOVER targets across the 5-second refresh.
        const snapshot = id === 'tasks' ? [data.queues, data.folderImport, data.importProbeRetry] :
          id === 'thumbnails' ? [data.autoThumbnail, data.programs] :
          id === 'waiting' ? [data.running, data.waiting, data.queuedTotal, data.programs] :
          id === 'completed' ? [data.completed, data.programs, data.folderImport?.held] :
          id === 'results' ? [data.recentTs, data.programs] : [data.currentTs, data.auto?.state];
        const signature = JSON.stringify(snapshot);
        if (section.signature === signature) continue;
        const ts = data.currentTs;
        const identity = ts ? `${ts.mode}:${ts.id}:${ts.title}:${ts.recordedPath}` : '';
        if (id === 'current' && ts && section.identity === identity) {
          const progress = section.content.querySelector('.postprocess-progress');
          const bytes = section.content.querySelector('.postprocess-bytes');
          const percentNode = section.content.querySelector('.postprocess-percent');
          if (progress && bytes && percentNode && number(ts.size) > 0) {
            const percent = Math.min(100, Math.floor(100 * number(ts.bytesRead) / number(ts.size)));
            progress.value = percent;
            percentNode.textContent = `${percent}%`;
            bytes.textContent = `${(number(ts.bytesRead) / 1048576).toFixed(0)} / ${(number(ts.size) / 1048576).toFixed(0)} MiB`;
            section.signature = signature;
            continue;
          }
        }
        const incoming = section.render(data);
        const body = section.content.querySelector('tbody');
        const nextBody = incoming.querySelector('tbody');
        if (body && nextBody && section.content.querySelector('thead').outerHTML === incoming.querySelector('thead').outerHTML) {
          const rows = new Map(Array.from(body.children).map(row => [row.dataset.taskKey, row]));
          const desired = Array.from(nextBody.children).map(row => {
            const retained = rows.get(row.dataset.taskKey);
            if (!retained) return row;
            Array.from(row.children).forEach((cell, index) => {
              const current = retained.children[index];
              const comparison = current.cloneNode(true);
              comparison.querySelectorAll('[aria-describedby="program-hover"]').forEach(target => target.removeAttribute('aria-describedby'));
              if (comparison.outerHTML !== cell.outerHTML) {
                if (current.querySelector('[aria-describedby="program-hover"]')) hover.close();
                current.replaceWith(cell);
              }
            });
            return retained;
          });
          const wanted = new Set(desired);
          for (const row of Array.from(body.children)) if (!wanted.has(row)) row.remove();
          let cursor = body.firstChild;
          for (const row of desired) {
            if (row === cursor) cursor = cursor.nextSibling;
            else body.insertBefore(row, cursor);
          }
          const note = section.content.querySelector('p.postprocess-muted');
          const nextNote = incoming.querySelector('p.postprocess-muted');
          if (note && nextNote) { if (note.textContent !== nextNote.textContent) note.textContent = nextNote.textContent; }
          else if (note) note.remove();
          else if (nextNote) section.content.firstElementChild.append(nextNote);
        } else if (section.content.firstElementChild?.outerHTML !== incoming.outerHTML) section.content.replaceChildren(incoming);
        section.signature = signature;
        section.identity = id === 'current' ? identity : '';
      }
      error.hidden = true;
      updated.textContent = `${clock(data.updatedAt)} 更新 · 5秒間隔`;
      const held = data.hold?.held === true;
      holdButton.hidden = data.hold?.postProcessingHoldVersion !== 1;
      holdButton.dataset.held = String(held);
      holdButton.textContent = postprocessHoldLabel(held);
      holdState.hidden = !held;
      holdState.title = held && data.hold.since ? `${clock(data.hold.since)} から停止中` : '';
    } catch (cause) {
      if (disposed || cause?.name === 'AbortError') return;
      error.textContent = cause.message || String(cause);
      error.hidden = false;
    } finally { fetching = false; }
  }
  root.addEventListener('click', async event => {
    const button = event.target.closest('[data-thumbnail-auto-action]');
    if (!button || button.disabled) return;
    button.disabled = true;
    try { await requestAutoThumbnailAction(button.dataset.thumbnailAutoAction, controller.signal); await refresh(); }
    catch (cause) { if (!disposed) { error.textContent = cause.message; error.hidden = false; } }
    finally { if (!disposed && button.isConnected) button.disabled = false; }
  });
  holdButton.addEventListener('click', async () => {
    if (holdButton.disabled) return;
    holdButton.disabled = true;
    try { await requestPostProcessingHold(holdButton.dataset.held !== 'true', controller.signal); await refresh(); }
    catch (cause) { if (!disposed && cause?.name !== 'AbortError') { error.textContent = cause.message; error.hidden = false; } }
    finally { if (!disposed) holdButton.disabled = false; }
  });
  const timer = window.setInterval(refresh, REFRESH_MS);
  document.addEventListener('visibilitychange', refresh);
  void refresh();
  return () => {
    disposed = true;
    controller.abort();
    hover.dispose();
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', refresh);
  };
}
