import { loadResource } from './api-client.js';
import { buildProgramDetailModel, programSeriesContext, reservationActionLabel, seriesCorrectionActions } from './program-detail-model.js';
import { loadPublishedSeriesEvents } from './series-client.js';
import { buildSeriesEventIndex } from './series-event-model.js';

// Menus decide their items from what the screen already holds, through the same model as the
// detail dialog. What a list row does not carry is looked up when its item is chosen, and the
// server checks the state again before it changes anything.
const loadRules = () => loadResource('rules').then(rules => Array.isArray(rules) ? rules : [], () => []);

// known: the series context of the screen; null offers no series items, undefined is not known yet.
function menuSeriesContext(known, model, program) {
  if (known !== undefined) return known;
  if (!model.eventKey || model.phase.key === 'skipped') return null;
  // The series view holds no programme that is neither reserved nor recorded.
  if (model.phase.key === 'program') return programSeriesContext(model, program, null);
  return { eventKey: model.eventKey, unresolved: true };
}

/** A row of the recorded results, the series view, the library (TS) or the recording ledger. */
export async function recordingMenuContext(row) {
  const recordedId = row.recordedId ?? null;
  const path = row.recordingPath || row.recorded || null;
  const source = row.detailSource ?? 'recorded';
  const program = { ...row, id: recordedId, recorded: path,
    channel: typeof row.channel === 'string' ? { id: row.channelId, name: row.channel } : row.channel };
  const detail = {
    match: { ...row, status: row.status ?? 'RECORDED' }, program, resolution: { source },
    currentSource: source === 'recorded' ? 'recorded' : null,
    recordingPathPending: recordedId !== null && path === null && row.recordingPathMissing !== true,
    reserves: [], rules: await loadRules()
  };
  const model = buildProgramDetailModel(detail);
  return { detail, model, seriesContext: menuSeriesContext(row.seriesContext, model, program) };
}

/** A programme of the guide, a reservation or a recording in progress: { id, title, program, seriesContext }. */
export async function programMenuContext(item) {
  const [recording, reserves, rules] = await Promise.all([loadResource('recording'), loadResource('reserves'), loadRules()]);
  const find = rows => (Array.isArray(rows) ? rows : []).find(row => row?.id != null && String(row.id) === String(item.id)) || null;
  // A reservation stays listed until its broadcast ends, so what is being recorded comes first.
  const active = find(recording);
  const reserve = active ? null : find(reserves);
  const program = active || reserve || { fullTitle: item.title, ...item.program, id: item.id };
  const detail = { match: null, program, resolution: null, reserves: [], rules,
    currentSource: active ? 'recording' : reserve ? 'reserves' : 'schedule' };
  const model = buildProgramDetailModel(detail);
  return { detail, model, seriesContext: menuSeriesContext(item.seriesContext, model, program) };
}

/** The series of one event, for an item chosen on a screen that does not know it. */
export async function loadSeriesContext(eventKey) {
  return buildSeriesEventIndex(await loadPublishedSeriesEvents([eventKey])).get(eventKey) || null;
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
  // Over http the Clipboard API is missing. While a modal dialog is open everything outside it is
  // inert, so the field goes inside the dialog, or nothing would be selected and copied.
  const focused = document.activeElement;
  (focused?.closest?.('dialog[open]') || document.querySelector('dialog[open]') || document.body).append(input);
  input.focus();
  input.select();
  // An inert field takes no focus, and copying would succeed with nothing in it.
  const copied = document.activeElement === input && document.execCommand('copy');
  input.remove();
  focused?.focus?.({ preventScroll: true });
  if (!copied) throw new Error('クリップボードへコピーできませんでした。');
}

// Broadcast notes around a title: [字], ＜字幕＞, 【独占】 and the like. Only a leading 【】 is a note;
// a trailing one often holds what is searched for (an artist on a music programme).
const LEADING_NOTE = /^(?:【[^】]*】|[＜<][^＞>]*[＞>]|[［\[][^］\]]*[］\]])\s*/u;
const TRAILING_NOTE = /\s*(?:[＜<][^＞>]*[＞>]|[［\[][^］\]]*[］\]])$/u;

function stripNotes(value) {
  let title = value.trim();
  for (let previous = null; previous !== title;) {
    previous = title;
    const stripped = title.replace(LEADING_NOTE, '').replace(TRAILING_NOTE, '').trim();
    if (stripped) title = stripped;
  }
  return title;
}

/** The words to search a programme by: its series' title when linked, else its title without broadcast notes. */
export function programSearchTitle(model, seriesContext = null) {
  const series = seriesContext?.seriesId && seriesContext.seriesTitle !== '作品名未取得' ? seriesContext.seriesTitle : model?.seriesTitle;
  if (typeof series === 'string' && series.trim()) return series.trim();
  const original = String(model?.shortTitle || model?.title || '');
  let title = stripNotes(original.replace(/[\u{1F100}-\u{1F2FF}\uE000-\uF8FF]/gu, ''));
  // ▽ ▼ ◆ ◇ start the episode's contents; a short part before one is a genre mark (韓◆).
  const parts = title.split(/[▽▼◆◇]/u).map(part => part.trim());
  while (parts.length > 1 && parts[0].length <= 2) parts.shift();
  if (parts[0]) title = stripNotes(parts[0]);
  title = title.replace(/\s+(?:#\s*\d|第\s*\d+\s*話).*$/u, '')
    .replace(/[（(](?:字幕|吹替|日本語吹替|二か国語)(?:版|スーパー)?[）)]$/u, '')
    .replace(/\s+出演[：:].*$/u, '')
    .replace(/\s+/gu, ' ').trim();
  return validTitle(title || original);
}

/** Downloads a recording or MP4 (media from the detail model). A recording's name comes from the server. */
export function downloadProgramFile(media) {
  if (!media?.downloadUrl) return;
  const anchor = document.createElement('a');
  anchor.href = media.downloadUrl;
  anchor.download = media.downloadName || '';
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

export function programSearchUrl(title) {
  return `https://www.google.com/search?q=${encodeURIComponent(validTitle(title))}`;
}

// One list of what can be done with a programme, recording or library MP4, built from the
// same model the detail dialog shows. The dialog and every context menu draw their items
// from it, so a label or a condition is written once. Menus add only their own items
// (detail, filters). Reservation and live items are listed for the menus that will follow.
export const PROGRAM_ACTION_GROUPS = ['primary', 'manage', 'series', 'search', 'other', 'danger'];

const ACTION_LABELS = {
  live: 'LIVE視聴', chase: '追っかけ再生', play: '再生', download: 'ダウンロード',
  rule: 'ルール', maintenance: 'メンテナンス',
  'series-view': 'シリーズを見る', 'series-change': 'シリーズ・話数を修正', 'series-link': 'シリーズに紐づけ',
  'series-episode': '話数を修正', 'series-remove': '手動指定を解除',
  'copy-title': 'タイトルをコピー', 'copy-path': 'ファイルパスをコピー', 'search-google': 'Google検索',
  stop: '録画中止', delete: '録画ファイルを削除…', 'remove-record': '台帳から削除…'
};

// What makes a programme be recorded leads the list; what stops that sits at the end, where deleting is.
export const reservationActionGroup = action => ['skip', 'unreserve'].includes(action) ? 'danger' : 'primary';

export function programActionLabel(action) {
  return ACTION_LABELS[action] || reservationActionLabel(action) || action;
}

/**
 * The actions for one target, in display order.
 * target: { model, seriesContext, mp4 } where model is buildProgramDetailModel or
 * buildMp4DetailModel output and mp4 the library's series state for an MP4
 * ({ file, series, manualGeneration }). Where the screen does not know the series, seriesContext or
 * mp4 is marked unresolved: viewing and correcting are listed, and looked up when chosen.
 * Each item: { action, label, group, disabled, danger, title, pcOnly }. pcOnly items are left out
 * on touch screens: a path on the server is for work on a PC.
 * Without a model (an event known only to the series view) only series items are listed.
 */
export function programActionItems({ model = null, seriesContext = null, mp4 = null } = {}) {
  const items = [];
  const add = (action, group, extra = {}) => items.push({ action, label: programActionLabel(action), group,
    disabled: false, danger: group === 'danger' || action === 'series-remove', title: '', ...extra });
  const actions = model?.actions || {};
  const media = model?.media || {};
  const normalProgram = model?.phase?.key === 'program';
  const reservationGroup = reservationActionGroup(actions.reservation);

  if (actions.reservation && reservationGroup === 'primary') add(actions.reservation, 'primary');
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
      if (mp4.file?.linkSource === 'manual') add('series-remove', 'series');
    } else if (mp4.unresolved) {
      add('series-view', 'series');
      add('series-change', 'series');
    }
  } else if (seriesContext?.unresolved) {
    add('series-view', 'series');
    add('series-change', 'series');
  } else {
    if (seriesContext?.seriesId) add('series-view', 'series');
    for (const { action, label } of seriesCorrectionActions(seriesContext)) add(action, 'series', { label });
  }

  if (typeof model?.title === 'string' && model.title.trim()) {
    add('copy-title', 'search');
    if (model.recordingPath?.copyValue || model.recordingPath?.pending) add('copy-path', 'search', { pcOnly: true });
    add('search-google', 'search');
  }

  // Both can be undone, so they are not marked as dangerous.
  if (actions.reservation && reservationGroup === 'danger') add(actions.reservation, 'danger', { danger: false });
  if (actions.stopRecording) add('stop', 'danger', { disabled: actions.stopRecording.requested === true });
  if (actions.deleteRecording) add('delete', 'danger');
  if (actions.removeRecord) add('remove-record', 'danger');
  return items;
}
