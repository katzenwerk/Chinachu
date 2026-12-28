import { openProgramDetailDialog } from './program-detail-dialog.js';
import { openRecordedMaintenanceDialog } from './recorded-maintenance-dialog.js';
import { copyProgramTitle, downloadProgramFile, programActionItems, programSearchTitle, programSearchUrl } from '../services/program-actions.js';
import { deleteRecordedFromContext, isRecordedDeletionPending, removeProgramRecord } from '../services/recorded-delete-action.js';
import { seriesEventHref } from '../services/series-event-model.js';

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
  if (action === 'copy-title' || action === 'copy-path') {
    copyProgramTitle(action === 'copy-path' ? model?.recordingPath?.copyValue : title).catch(onError);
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
    // The same checks and confirmation as the recorded list; the result arrives as a notification.
    if (target.recordedId) void deleteRecordedFromContext({ key: target.key ?? null, recordedId: target.recordedId,
      fullTitle: model?.title }).catch(onError);
    return true;
  }
  if (action === 'remove-record') {
    void removeProgramRecord(model.actions.removeRecord, title).then(removed => { if (removed) onChanged(); });
    return true;
  }
  if (action === 'series-view') {
    const href = seriesEventHref(seriesContext, model?.phase?.key === 'reserved' ? 'reservations' : 'recordings');
    if (href) window.location.hash = href;
    return true;
  }
  if (action === 'maintenance') {
    const recordedId = model?.actions?.recordedMaintenance?.recordedId;
    if (recordedId) openRecordedMaintenanceDialog({ id: recordedId, title, onUpdated: () => onChanged(),
      getRecordingWarnings: () => model.recordingWarnings });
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
