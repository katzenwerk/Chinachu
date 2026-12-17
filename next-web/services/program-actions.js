import { loadProgramDetail } from './program-detail-client.js';
import { buildProgramDetailModel, programSeriesContext, reservationActionLabel, seriesCorrectionActions } from './program-detail-model.js';
import { loadPublishedSeriesEvents } from './series-client.js';
import { buildSeriesEventIndex } from './series-event-model.js';

// Share only in-flight detail reads; never keep a stale action model after completion.
const pendingActionDetails = new Map();

export async function loadProgramActionContext(id, knownSeriesContext, eventKey = null) {
  const key = String(eventKey || id);
  if (!pendingActionDetails.has(key)) {
    const request = loadProgramDetail({ key: eventKey, id }).finally(() => pendingActionDetails.delete(key));
    pendingActionDetails.set(key, request);
  }
  const detail = await pendingActionDetails.get(key);
  const model = buildProgramDetailModel(detail);
  let seriesContext = null;
  const knownKey = knownSeriesContext?.eventKey || knownSeriesContext?.event?.key;
  if (model.eventKey && knownKey === model.eventKey) seriesContext = knownSeriesContext;
  else if (model.eventKey) {
    try {
      // Menus may read ahead on hover: use the published series, which starts no rebuild.
      const snapshot = await loadPublishedSeriesEvents([model.eventKey]);
      seriesContext = programSeriesContext(model, detail.program, buildSeriesEventIndex(snapshot).get(model.eventKey) || null);
    } catch (_) { /* 詳細モーダルと同様、シリーズ取得失敗でも番組操作は利用する。 */ }
  }
  return { detail, model, seriesContext };
}

function validTitle(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : 'タイトル未取得';
}

export function programActionTitle(program) {
  return validTitle(program?.fullTitle || program?.title);
}

export async function copyProgramTitle(title) {
  const value = typeof title === 'string' ? title : '';
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(value);
  const input = document.createElement('textarea');
  input.value = value;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.opacity = '0';
  document.body.append(input);
  input.select();
  const copied = document.execCommand('copy');
  input.remove();
  if (!copied) throw new Error('copy failed');
}

export function programSearchUrl(provider, title) {
  const query = encodeURIComponent(validTitle(title));
  if (provider === 'google') return `https://www.google.com/search?q=${query}`;
  if (provider === 'wikipedia') return `https://ja.wikipedia.org/w/index.php?search=${query}`;
  throw new Error(`Unsupported program search provider: ${provider}`);
}

// One list of what can be done with a programme, recording or library MP4, built from the
// same model the detail dialog shows. The dialog and every context menu draw their items
// from it, so a label or a condition is written once. Menus add only their own items
// (detail, filters). Reservation and live items are listed for the menus that will follow.
export const PROGRAM_ACTION_GROUPS = ['primary', 'manage', 'series', 'search', 'other', 'danger'];

const ACTION_LABELS = {
  live: 'LIVE視聴', chase: '追っかけ再生', play: '再生', download: 'ダウンロード',
  rule: 'ルール', maintenance: 'メンテナンス',
  'series-view': 'シリーズを見る', 'series-change': 'シリーズを変更', 'series-link': 'シリーズに紐づけ',
  'series-episode': '話数を修正', 'series-remove': '手動指定を解除',
  'copy-title': 'タイトルをコピー', 'search-google': 'Google検索', 'search-wikipedia': 'Wikipedia検索',
  stop: '録画中止', delete: '削除…'
};

export function programActionLabel(action) {
  return ACTION_LABELS[action] || reservationActionLabel(action) || action;
}

/**
 * The actions for one target, in display order.
 * target: { model, seriesContext, mp4 } where model is buildProgramDetailModel or
 * buildMp4DetailModel output and mp4 the library's series state for an MP4
 * ({ file, series, manualGeneration }).
 * Each item: { action, label, group, disabled, danger, title }.
 * Without a model (an event known only to the series view) only series items are listed.
 */
export function programActionItems({ model = null, seriesContext = null, mp4 = null } = {}) {
  const items = [];
  const add = (action, group, extra = {}) => items.push({ action, label: programActionLabel(action), group,
    disabled: false, danger: group === 'danger' || action === 'series-remove', title: '', ...extra });
  const actions = model?.actions || {};
  const media = model?.media || {};
  const normalProgram = model?.phase?.key === 'program';

  if (actions.reservation) add(actions.reservation, 'primary', { label: reservationActionLabel(actions.reservation) });
  if (media.liveModel) add('live', 'primary');
  if (media.chaseModel) add('chase', 'primary');
  if (media.playable) add('play', 'primary');
  if (media.downloadUrl) add('download', 'primary');

  if (actions.rule) add('rule', 'manage', { label: normalProgram && actions.rule.mode === 'create' ? 'ルール作成' : 'ルール',
    disabled: actions.rule.mode === 'unavailable', title: actions.rule.label || '' });
  if (actions.recordedMaintenance) add('maintenance', 'manage');

  if (mp4) {
    if (Number.isSafeInteger(mp4.manualGeneration)) {
      if (mp4.series) add('series-view', 'series');
      add('series-change', 'series', mp4.series ? {} : { label: programActionLabel('series-link') });
      if (mp4.series) add('series-episode', 'series');
      if (mp4.file?.linkSource === 'manual') add('series-remove', 'series');
    }
  } else {
    if (seriesContext?.seriesId) add('series-view', 'series');
    for (const { action, label } of seriesCorrectionActions(seriesContext)) add(action, 'series', { label });
  }

  if (typeof model?.title === 'string' && model.title.trim()) {
    add('copy-title', 'search');
    add('search-google', 'search');
    add('search-wikipedia', 'search');
  }

  if (actions.stopRecording) add('stop', 'danger', { disabled: actions.stopRecording.requested === true });
  if (actions.deleteRecording) add('delete', 'danger');
  return items;
}
