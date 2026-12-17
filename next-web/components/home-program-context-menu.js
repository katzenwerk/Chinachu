// 番組・予約・録画中の操作。項目は詳細モーダルと同じ共通の操作一覧から作る。
import { createActionContextMenu } from './action-context-menu.js';
import { openProgramDetailDialog } from './program-detail-dialog.js';
import { programMenuItems, runProgramAction } from './program-action-runner.js';
import { invalidateResources, loadResource } from '../services/api-client.js';
import { loadProgramActionContext, programActionTitle } from '../services/program-actions.js';
import { reservationActionLabel, ruleAction } from '../services/program-detail-model.js';
import { canonicalProgramKey } from '../services/program-title.js';
import { openChasePlaybackOverlay, openRecordedPlaybackOverlay, openRecordingLiveOverlay } from '../services/live-player-adapter.js';
import { reserveProgram, setReserveSkip, unreserveProgram } from '../services/timetable-client.js';

const RESERVATION_ACTIONS = ['reserve', 'reserve-now', 'unreserve', 'skip', 'unskip'];
const pendingReservations = new Set();
// A reservation this close to its start may already be recording; read its full state then.
const QUICK_MARGIN = 60 * 1000;

// A reservation that has not started offers the same actions every time: decide them from the
// reservation and rule lists the screens already hold, without reading the programme again.
async function quickReservationContext(item) {
  if (!item.id || item.kind === 'recording') return null;
  const [reserves, rules] = await Promise.all([loadResource('reserves'), loadResource('rules').catch(() => [])]);
  const row = (Array.isArray(reserves) ? reserves : []).find(value => value?.id != null && String(value.id) === String(item.id));
  if (!row || !(Number(row.start) > Date.now() + QUICK_MARGIN)) return null;
  const list = Array.isArray(rules) ? rules : [];
  const skipped = row.isSkip === true;
  const model = {
    programId: String(row.id),
    eventKey: canonicalProgramKey(row),
    title: programActionTitle(row),
    phase: { key: skipped ? 'skipped' : 'reserved' },
    media: {},
    actions: { reservation: skipped ? 'unskip' : row.isManualReserved === true ? 'unreserve' : 'skip', rule: ruleAction(row, list) }
  };
  return { detail: { program: row, rules: list }, model, seriesContext: item.seriesContext ?? null };
}

async function runReservationAction(item) {
  const action = item.actionContext?.model.actions.reservation;
  if (!action || pendingReservations.has(item.id)) return;
  pendingReservations.add(item.id);
  let applied = false;
  try {
    if (action === 'reserve' || action === 'reserve-now') {
      if (!await reserveProgram(item.id, { confirmReservation: true })) return;
    } else {
      // The server refuses the change if the reservation is no longer in this state.
      const title = item.actionContext.model.title;
      if (!window.confirm(`${title}\n\n「${reservationActionLabel(action)}」を実行しますか？`)) return;
      if (action === 'unreserve') await unreserveProgram(item.id);
      else if (action === 'skip' || action === 'unskip') await setReserveSkip(item.id, action === 'skip');
    }
    applied = true;
    invalidateResources(['reserves']);
    await item.refresh?.(true);
  } catch (error) {
    window.alert(`${applied ? '操作は完了しましたが、表示の更新に失敗しました: ' : '操作できませんでした: '}${String(error?.message || error)}`);
  } finally {
    pendingReservations.delete(item.id);
  }
}

function reservationFilters(item) {
  const hasTitle = typeof item.title === 'string' && item.title.trim() !== '';
  const channelId = item.program?.channel?.id;
  const uid = item.program?.ruleUid || item.program?.reservationMeta?.ruleUid;
  return [
    { action: 'filter-title', label: 'このタイトルで検索', disabled: !hasTitle },
    { action: 'filter-channel', label: 'この放送局で絞り込み', disabled: channelId == null || channelId === '' },
    { action: 'filter-rule', label: 'このルールで絞り込み', disabled: !uid },
    { separator: true },
    { action: 'filter-clear', label: '絞り込みを解除' }
  ];
}

/**
 * item: { id, title, program, seriesContext, refresh }. After opening, item.actionContext
 * holds { detail, model, seriesContext } and item.ruleAction the rule action resolveRule chose.
 * onAction receives rule, copy-title, search-* and filter-* actions.
 */
export function createHomeProgramContextMenu({ onAction, resolveRule, enableFilter = false }) {
  async function prepareItem(item) {
    item.actionContext = null;
    item.ruleAction = null;
    try {
      const context = await quickReservationContext(item).catch(() => null) ??
        await loadProgramActionContext(item.id, item.seriesContext);
      let rule = context.model.actions.rule;
      if (typeof resolveRule === 'function' && rule?.mode !== 'unavailable') rule = await resolveRule(item, context);
      item.actionContext = context;
      item.ruleAction = rule;
      return { item, model: context.model, seriesContext: context.seriesContext, rule, recordedId: context.model.media?.recordedId ?? null };
    } catch (error) {
      // Without the programme's state only the title and the detail dialog can be offered.
      return { item, error, model: { title: item.title || '', phase: { key: 'program' }, media: {}, actions: {} } };
    }
  }

  function itemsFor(target) {
    const items = programMenuItems(target, { filters: enableFilter ? reservationFilters(target.item) : null })
      .map(entry => entry.action === 'detail' ? { ...entry, disabled: !target.item.id } : entry);
    if (target.error) {
      items.push({ action: 'rule', label: 'ルールを取得できません', group: 'manage', disabled: true,
        title: String(target.error?.message || target.error) });
      return items;
    }
    // The rule the page resolves (an existing rule for this programme, or a new one) decides the item.
    return items.map(entry => entry.action !== 'rule' ? entry : { ...entry,
      label: target.model.phase.key === 'program' && target.rule?.mode === 'create' ? 'ルール作成' : 'ルール',
      disabled: entry.disabled || target.rule?.mode === 'unavailable', title: target.rule?.label || '' });
  }

  const menu = createActionContextMenu({
    label: '番組の操作',
    prepareItem,
    prefetchKey: item => item?.id ? `${item.kind || 'program'}:${item.id}` : null,
    itemsFor,
    onAction(action, target) {
      const { item, model } = target;
      const fail = error => window.alert(String(error?.message || error));
      if (RESERVATION_ACTIONS.includes(action)) return void runReservationAction(item);
      if (action === 'detail') return void openProgramDetailDialog({ id: item.id, onChanged: item.refresh });
      if (action === 'live') return void openRecordingLiveOverlay(model.media.liveModel).catch(fail);
      if (action === 'chase') return void openChasePlaybackOverlay(model.media.chaseModel).catch(fail);
      if (action === 'play') {
        return void openRecordedPlaybackOverlay({ playable: true, recordedId: model.media.recordedId, title: model.title }).catch(fail);
      }
      if (action === 'download') {
        const anchor = document.createElement('a');
        anchor.href = model.media.downloadUrl;
        anchor.download = '';
        anchor.hidden = true;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        return;
      }
      if (action === 'rule' || action.startsWith('filter-') || action === 'copy-title' || action.startsWith('search-')) {
        return onAction(action, item);
      }
      runProgramAction(action, { ...target, recordedId: target.recordedId ?? item.id }, { onChanged: item.refresh, onError: fail });
    }
  });
  return menu;
}
