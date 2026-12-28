import { programDetailUrl } from './program-detail-client.js';
import { programHoverInfo } from '../components/program-hover.js';
import { recordedResultWarnings, recordedFileState } from './recorded-result-warnings.js';
import { epgProgramTitle } from './program-title.js';
import { showSeriesTitles } from './wui-config-client.js';
import { recordedStorageName } from './storage-model.js';
import { currentStorageData } from './storage-store.js';
import { formatRecordedListDateTime, formatRecordedListDuration, recordedChannelLogoUrl } from './recorded-display.js';

function validText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function normalizeDisplayText(value, preserveLineBreaks = false) {
  const text = validText(value);
  if (text === null) return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.replace(/[\t\f\v ]+/g, ' ').trim())
    .filter(Boolean);
  return lines.join(preserveLineBreaks ? '\n' : ' ');
}

function primaryStatus(item) {
  if (recordedFileState(item) === 'deleted') return { key: 'deleted', label: '削除済み' };
  // A missing file is still a recording; the 行方不明 warning tag carries the file state.
  if (item?.status === 'RECORDED' || item?.status === 'RECORDED_UNTRACKED') {
    return { key: 'recorded', label: '録画済' };
  }
  if (item?.status === 'MISSED') return { key: 'missed', label: '未録画' };
  if (item?.status === 'SKIPPED_ONLY') return { key: 'skipped', label: 'スキップ' };
  return { key: 'unknown', label: '状態不明' };
}

function reservationTag(type) {
  if (type === 'manual') return { key: 'manual', label: '手動予約' };
  if (type === 'rule') return { key: 'rule', label: 'ルール予約' };
  return { key: 'unknown', label: '予約種別不明' };
}

// Rule reservations are the norm (nearly every row); tag only the exceptions.
function resultTags(item) {
  return item.reservationType === 'rule' ? [] : [reservationTag(item.reservationType)];
}

function channelTooltip(channel) {
  const values = [validText(channel?.name), validText(channel?.type), validText(channel?.id)].filter(Boolean);
  return values.join(' / ') || 'チャンネル情報未取得';
}

/** For a tooltip: read when it opens. A deleted recording is no longer there. */
export function recordedStorageStatus(item) {
  return () => {
    const name = recordedFileState(item) === 'deleted' ? null : recordedStorageName(currentStorageData(), item);
    return name === null ? null : `録画先：${name}`;
  };
}

export function buildRecordedResultModels(items, options = {}) {
  if (!Array.isArray(items)) throw new Error('Match page items are invalid');
  return items.map((item, index) => {
    const channel = item?.channel && typeof item.channel === 'object' ? item.channel : {};
    const channelName = validText(channel.name);
    const channelId = validText(channel.id);
    const logo = recordedChannelLogoUrl(channel);
    const fullTitle = epgProgramTitle(item);
    const seriesTitle = options.seriesTitleIndex?.get(item?.key) || null;
    const submeta = [
      channelName,
      validText(item?.category),
      formatRecordedListDuration(item?.operatorActualSeconds)
    ].filter(Boolean);
    return {
      key: validText(item?.key) || `recorded-result-${index}`,
      detailUrl: programDetailUrl({ key: validText(item?.key), id: validText(item?.recordedId) }),
      displayTitle: showSeriesTitles('recorded') && seriesTitle || fullTitle,
      fullTitle,
      hover: programHoverInfo(item, { channelLogoUrl: logo, statuses: [primaryStatus(item), ...recordedResultWarnings(item), recordedStorageStatus(item)], seriesTitle }),
      detail: normalizeDisplayText(item?.detail, true),
      category: submeta.join(' · ') || '補足情報未取得',
      ...formatRecordedListDateTime(item?.start, item?.end),
      channelLogoUrl: logo,
      channelFallbackText: channelName || channelId || '不明',
      channelTooltip: channelTooltip(channel),
      primaryStatus: primaryStatus(item),
      recordingWarnings: recordedResultWarnings(item),
      tags: resultTags(item || {}),
      seriesTag: options.seriesIdentificationIndex?.get(item?.key) || null,
      storageTag: null,
      storageNotice: null
    };
  });
}
