// 録画結果・実績の操作。項目は詳細モーダルと同じ共通の操作一覧から作る。
import { createActionContextMenu } from './action-context-menu.js';
import { programMenuItems, runProgramAction } from './program-action-runner.js';
import { loadProgramActionContext } from '../services/program-actions.js';

function recordedFilters(item) {
  return [
    { action: 'filter-title', label: 'このタイトルで検索', disabled: !(item.title || item.fullTitle) },
    { action: 'filter-channel', label: 'この放送局で絞り込み', disabled: !item.channel?.id },
    { action: 'filter-rule', label: 'このルールで絞り込み', disabled: !item.ruleUid },
    { separator: true },
    { action: 'filter-clear', label: '絞り込みを解除' }
  ];
}

/**
 * item: a recorded result ({ recordedId, key, title, fullTitle, channel, ruleUid, seriesContext,
 * hideFilter }). prepareItem may add to it first. The menu reads the recording's details for
 * the action list unless prepareItem supplied model. Delete, removing the record, maintenance, download, copying the
 * title and searching run here; onAction
 * receives every other action with the prepared item.
 */
export function createRecordedContextMenu({ onAction, prepareItem }) {
  return createActionContextMenu({
    label: '録画結果の操作',
    prefetchKey: item => item?.key || item?.recordedId || item?.id || null,
    async prepareItem(item) {
      const ready = typeof prepareItem === 'function' ? await prepareItem(item) : item;
      // A detail model has media and actions; list items never do.
      if (ready.model?.media && ready.model?.actions) return ready;
      try {
        const { model, seriesContext } = await loadProgramActionContext(ready.recordedId, ready.seriesContext, ready.key);
        return { ...ready, model, seriesContext: seriesContext || ready.seriesContext };
      } catch (_) {
        // Filters, the title and the detail dialog stay usable without the recording's details.
        return { ...ready, model: { title: ready.fullTitle || ready.title || '', phase: { key: 'recorded' }, media: {}, actions: {} } };
      }
    },
    itemsFor: item => programMenuItems(item, { filters: item.hideFilter ? null : recordedFilters(item) }),
    onAction(action, item) {
      if (['delete', 'remove-record', 'maintenance', 'download', 'copy-title', 'copy-path', 'search-google'].includes(action)) {
        runProgramAction(action, item, { onChanged: item.refresh, onError: error => window.alert(String(error?.message || error)) });
        return;
      }
      onAction(action, item);
    }
  });
}
