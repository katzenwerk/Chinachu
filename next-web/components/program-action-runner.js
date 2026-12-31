import { openProgramDetailDialog } from './program-detail-dialog.js';
import { openRecordedMaintenanceDialog } from './recorded-maintenance-dialog.js';
import { copyProgramTitle, downloadProgramFile, loadSeriesContext, programActionItems, programSearchTitle, programSearchUrl } from '../services/program-actions.js';
import { loadRecordedProgram } from '../services/program-detail-client.js';
import { deleteRecordedFromContext, isRecordedDeletionPending, removeProgramRecord } from '../services/recorded-delete-action.js';
import { recordedResultWarnings } from '../services/recorded-result-warnings.js';
import { seriesEventHref } from '../services/series-event-model.js';

async function copyRecordingPath(model) {
  const path = model.recordingPath.copyValue || (await loadRecordedProgram(model.media.recordedId))?.recorded;
  if (!path) throw new Error('ファイルパスを取得できませんでした。');
  await copyProgramTitle(path);
}

async function openMaintenance(model, title, onChanged) {
  const id = model.actions.recordedMaintenance.recordedId;
  let warnings = model.recordingWarnings;
  if (model.recordingPath?.pending) {
    // The row may not say how the recording went; without the answer the dialog works all the same.
    const program = await loadRecordedProgram(id).catch(() => null);
    const more = program ? recordedResultWarnings({ status: 'RECORDED', ...program }) : [];
    warnings = [...warnings, ...more.filter(value => !warnings.some(known => known.key === value.key))];
  }
  openRecordedMaintenanceDialog({ id, title, broadcastStart: model.broadcast?.start, onUpdated: () => onChanged(), getRecordingWarnings: () => warnings });
}

async function viewSeries(seriesContext, tab) {
  const context = seriesContext?.unresolved ? await loadSeriesContext(seriesContext.eventKey) : seriesContext;
  const href = seriesEventHref(context, tab);
  if (!href) throw new Error('この番組はシリーズに紐づいていません。');
  window.location.hash = href;
}

// Runs the shared programme actions (services/program-actions.js) the same way the detail
// dialog does. Anything needing confirmation or a form goes through the dialog's own
// initial action, so its checks and messages apply unchanged.
// target: { model, seriesContext, mp4, key, recordedId }
// onSeriesAction takes over series actions on recordings where the page has its own
// correction flow (the series view). Returns false for actions the caller opens itself
// (play, download, detail, filters).
export function runProgramAction(action, target, { onChanged = () => {}, onMp4SeriesAction = null, onSeriesAction = null, onError = () => {} } = {}) {
  const { model, seriesContext = null, mp4 = null } = target;
  const title = model?.title || '';
  if (action === 'copy-title') {
    copyProgramTitle(title).catch(onError);
    return true;
  }
  if (action === 'copy-path') {
    copyRecordingPath(model).catch(onError);
    return true;
  }
  if (action === 'download') {
    downloadProgramFile(model?.media);
    return true;
  }
  if (action === 'search-google') {
    window.open(programSearchUrl(programSearchTitle(model, seriesContext)), '_blank', 'noopener');
    return true;
  }
  if (action.startsWith('series-') && mp4) {
    onMp4SeriesAction?.(action, mp4);
    return true;
  }
  if (action.startsWith('series-') && onSeriesAction) {
    onSeriesAction(action, seriesContext);
    return true;
  }
  if (action === 'delete') {
    // The same confirmation as the detail dialog; the result arrives as a notification.
    if (target.recordedId) void deleteRecordedFromContext({ key: target.key ?? model?.eventKey ?? null,
      recordedId: target.recordedId, title }).catch(onError);
    return true;
  }
  if (action === 'remove-record') {
    void removeProgramRecord(model.actions.removeRecord, title).then(removed => { if (removed) onChanged(); });
    return true;
  }
  if (action === 'series-view') {
    viewSeries(seriesContext, model?.phase?.key === 'reserved' ? 'reservations' : 'recordings').catch(onError);
    return true;
  }
  if (action === 'maintenance') {
    if (model?.actions?.recordedMaintenance?.recordedId) void openMaintenance(model, title, onChanged);
    return true;
  }
  if (['series-change', 'series-episode', 'series-remove', 'rule', 'stop',
    'reserve', 'reserve-now', 'unreserve', 'skip', 'unskip'].includes(action)) {
    openProgramDetailDialog({ key: target.key ?? null, id: target.recordedId ?? model?.programId ?? null,
      initialAction: action, onChanged });
    return true;
  }
  return false;
}

/**
 * Menu items for a target: the shared action list plus the menu's own entries.
 * detail adds 詳細 at the head of the management group; filters (child items) adds 絞り込み.
 * Delete is unavailable while that recording's deletion is still running.
 */
export function programMenuItems(target, { detail = true, filters = null } = {}) {
  const items = programActionItems(target).map(item => item.action === 'delete' && target.recordedId &&
    isRecordedDeletionPending(target.recordedId) ? { ...item, disabled: true } : item);
  const own = [];
  if (detail) own.push({ action: 'detail', label: '詳細', group: 'manage' });
  if (filters) own.push({ action: 'filter', label: '絞り込み', group: 'manage', children: filters });
  const at = items.findIndex(item => item.group !== 'primary');
  items.splice(at < 0 ? items.length : at, 0, ...own);
  return items;
}
