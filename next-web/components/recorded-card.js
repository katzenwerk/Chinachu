import { applyResultWarningTooltip } from './storage-warning.js';
import { createChannelLogo } from './channel-logo.js';
import { appendMobileContextButton } from './mobile-layout.js';
import { createSeriesIdentificationIcon } from './series-identification-tag.js';
import { programDetailUrl } from '../services/program-detail-client.js';
import { channelDetailText } from '../services/recording-model.js';
import { isRecordedResultPlayable, recordedResultWarnings, recordedFileState, savedTsResultInfo, tsAnalysisState } from '../services/recorded-result-warnings.js';
import { getAutoTsStatus } from '../services/auto-ts-analysis-client.js';
import { tsIssueState } from '../services/ts-analysis-review.js';
import { epgProgramTitle } from '../services/program-title.js';
import { showSeriesTitles } from '../services/wui-config-client.js';
import { createProgramHover, programHoverInfo, setProgramHover } from './program-hover.js';
import { recordedThumbnailImageUrl, subscribeRecordedThumbnailReady } from '../services/recorded-thumbnail-client.js';
import { recordedStorageStatus } from '../services/recorded-result-model.js';
import { formatRecordedCardDateTime, formatRecordedCardDuration, recordedChannelLogoUrl } from '../services/recorded-display.js';

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function text(value, fallback = '') {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function thumbnailUrl(recordedId) {
  return recordedThumbnailImageUrl(recordedId);
}

function detailUrl(item, recordedId) {
  const key = text(item?.key);
  return programDetailUrl(key !== '' ? { key, id: recordedId } : { id: recordedId });
}

function cardState(item) {
  if (recordedFileState(item) === 'deleted') return { key: 'deleted', label: '削除済み' };
  if (recordedFileState(item) === 'missing') return { key: 'file-missing', label: '行方不明' };
  if (item?.status === 'MISSED') return { key: 'missed', label: '未録画' };
  if (item?.status === 'SKIPPED_ONLY') return { key: 'skipped', label: 'スキップ' };
  return { key: 'recorded', label: null };
}

function savedTsCardSummary(item) {
  const saved = item?.savedTsAnalysis;
  const result = saved?.result;
  // Not analysed yet: say when automatic analysis will take it, so it is not read as checked.
  // The same recordings it takes: a recorded file in place, finished, not waiting to resume.
  const analysable = isRecordedResultPlayable(item) && recordedFileState(item) === 'normal' &&
    !item.operatorResumePending && Number(item.operatorRecordingEnd || item.end) <= Date.now();
  const state = analysable ? tsAnalysisState(item, getAutoTsStatus()) : null;
  if (state?.key === 'running' || state?.key === 'waiting') {
    return { label: state.key === 'running' ? '解析:実行中' : '解析:待ち', findings: false, pending: true,
      description: `${state.label}${state.description ? '\n' + state.description : ''}` };
  }
  if (!result) return null;
  const info = savedTsResultInfo(saved);
  const parts = [];
  for (const [key, label] of [['ccErrorEvents', 'DROP疑い'], ['pcrGapEvents', '時間飛び疑い'],
    ['teiPackets', 'TEI'], ['syncErrorEvents', '同期異常疑い'], ['invalidHeaderPackets', 'ヘッダー異常'], ['pcrBackwards', 'PCR逆行']]) {
    if (Number.isFinite(result[key]) && result[key] > 0) parts.push(`${label} ${result[key].toLocaleString('ja-JP')}件`);
  }
  const labels = { NO_FINDINGS: '解析:OK', SUSPECT: '解析:異常', ERROR: '解析:失敗' };
  const label = result.completed === false && result.status !== 'ERROR' ? '解析:途中で停止' : labels[result.status];
  if (!label) return null;
  // No room on a card for the reason: show OK; the list and detail say why.
  const review = tsIssueState(item)?.state;
  if (review === 'boundary' || review === 'reviewed') {
    return { label: '解析:OK', findings: false, description: `TS解析：${parts.join(' / ')}\n${review === 'boundary'
      ? '録画末尾の番組境界だけで検出された異常のため、問題なしとして扱います。' : '再生で確認し、問題なしにしました。'}` };
  }
  return { label, findings: info.findings || result.status === 'ERROR' || result.completed === false,
    description: `TS解析：${parts.length ? parts.join(' / ') : info.label}${info.description ? '\n' + info.description : ''}` };
}

function toRecordedCardModel(item, index, { seriesTitleIndex, seriesIdentificationIndex } = {}) {
  const recordedId = text(item?.recordedId);
  const state = cardState(item);
  const recordedDuration = finitePositive(item?.recordedDurationSeconds);
  const operatorDuration = finitePositive(item?.operatorActualSeconds);
  const channelName = text(item?.channel?.name, '放送局未取得');
  const logo = recordedChannelLogoUrl(item?.channel);
  const seriesTitle = seriesTitleIndex?.get(item?.key) || null;
  return {
    key: text(item?.key, recordedId || `recorded-card-${index}`),
    recordedId,
    detailUrl: detailUrl(item, recordedId),
    thumbnailUrl: recordedId && (item?.status === 'RECORDED' || item?.status === 'RECORDED_UNTRACKED')
      ? thumbnailUrl(recordedId)
      : null,
    fileState: state.key,
    stateLabel: state.label,
    playable: isRecordedResultPlayable(item),
    channelLogoUrl: logo,
    channelTooltip: channelDetailText(item?.channel),
    title: showSeriesTitles('recorded') && seriesTitle || epgProgramTitle(item),
    detail: text(item?.detail, text(item?.description)),
    hover: programHoverInfo(item, { channelLogoUrl: logo, statuses: [state.label, ...recordedResultWarnings(item), recordedStorageStatus(item)], seriesTitle }),
    channelName,
    channelLabel: [channelName, text(item?.channel?.type)].filter(Boolean).join(' / '),
    broadcastText: formatRecordedCardDateTime(item?.start, item?.end),
    durationText: formatRecordedCardDuration(recordedDuration || operatorDuration),
    series: seriesIdentificationIndex?.get(item?.key) || null,
    recordingWarnings: recordedResultWarnings(item),
    savedTsSummary: recordedFileState(item) === 'deleted' ? null : savedTsCardSummary(item)
  };
}

export function buildRecordedCardModels(items, options = {}) {
  return (Array.isArray(items) ? items : []).map((item, index) => toRecordedCardModel(item, index, options));
}

export function buildRecentRecordedModels(items, limit = 10, options = {}) {
  return (Array.isArray(items) ? items : [])
    .filter(item => (item?.status === 'RECORDED' || item?.status === 'RECORDED_UNTRACKED') &&
      text(item.recordedId) !== '')
    .sort((left, right) => {
      const leftEnd = finitePositive(left.operatorRecordingEnd) || finitePositive(left.end) || 0;
      const rightEnd = finitePositive(right.operatorRecordingEnd) || finitePositive(right.end) || 0;
      if (leftEnd !== rightEnd) return rightEnd - leftEnd;
      return String(left.key || '').localeCompare(String(right.key || ''));
    })
    .slice(0, limit)
    // Home and recorded results must use the same card model for identical entries.
    .map((item, index) => toRecordedCardModel(item, index, options));
}

export function createRecordedCard(initialModel, { onWatch, onOpenDetail, detailButton = false } = {}) {
  const article = document.createElement('article');
  article.className = 'recorded-card';
  article.innerHTML = `
    <button class="recorded-card-thumbnail" type="button">
      <div class="recorded-card-placeholder" aria-hidden="true"><svg class="icon"><use href="#icon-film"></use></svg></div>
      <img class="recorded-card-preview" loading="lazy" decoding="async" alt="">
      <span class="recorded-card-header">
        <span class="recorded-card-channel-logo-slot"></span>
        <span class="recorded-card-title-overlay"></span>
      </span>
      <span class="recorded-card-play" aria-hidden="true"><span></span></span>
      <span class="recorded-card-duration-badge" aria-label="" hidden></span>
    </button>
    <div class="recorded-card-meta">
      <strong class="mobile-card-title"></strong>
      <span class="recorded-card-description" hidden></span>
      <span class="recorded-card-timing"><span class="recorded-card-broadcast"></span><span class="recorded-card-results"><span class="recorded-card-observations"></span>
      <span class="recorded-card-actions">
        <span class="recorded-result-warning storage-warning is-align-right" hidden>
          <svg class="icon card-action-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-alert"/><path d="m6 6 12 12M18 6 6 18"/></svg>
          <span class="storage-warning-tip" role="tooltip"></span>
        </span>
        ${detailButton ? '<button type="button" class="recorded-card-detail">詳細</button>' : '<a class="recorded-card-detail" href="">詳細</a>'}
      </span></span></span>
    </div>`;

  const mobileMenu = appendMobileContextButton(article);
  mobileMenu.classList.add('mobile-card-title');
  article.querySelector('.recorded-card-meta .mobile-card-title').replaceWith(mobileMenu);
  const thumbnail = article.querySelector('.recorded-card-thumbnail');
  const preview = article.querySelector('.recorded-card-preview');
  const placeholder = article.querySelector('.recorded-card-placeholder');
  const channelLogo = createChannelLogo({}, { variant: 'thumbnail' });
  article.querySelector('.recorded-card-channel-logo-slot').replaceWith(channelLogo.element);
  const title = article.querySelector('.recorded-card-title-overlay');
  const duration = article.querySelector('.recorded-card-duration-badge');
  const play = article.querySelector('.recorded-card-play');
  const detailLink = article.querySelector('.recorded-card-detail');
  const seriesIcon = createSeriesIdentificationIcon();
  detailLink.before(seriesIcon.element);
  const warning = article.querySelector('.recorded-result-warning');
  applyResultWarningTooltip(warning, '');
  let currentModel = initialModel;
  const programHover = createProgramHover(article);
  article.querySelectorAll('.recorded-card-title-overlay,.mobile-card-title').forEach(target => setProgramHover(target, () => currentModel.hover));
  setProgramHover(detailLink, () => ({ ...currentModel.hover, seriesLabel: currentModel.series?.label }));
  let currentThumbnailUrl = null;
  let signature = null;
  // The notice has already recorded the new version, so the card's next model gives this URL too.
  const unsubscribeThumbnail = subscribeRecordedThumbnailReady(({ recordedId }) => {
    if (String(currentModel.recordedId) !== String(recordedId) || !currentModel.thumbnailUrl) return;
    currentThumbnailUrl = recordedThumbnailImageUrl(recordedId);
    preview.src = currentThumbnailUrl;
  });

  preview.addEventListener('load', () => {
    if (preview.getAttribute('src') !== currentThumbnailUrl) return;
    preview.classList.add('is-ready');
    placeholder.hidden = true;
  });
  preview.addEventListener('error', () => {
    if (preview.getAttribute('src') !== currentThumbnailUrl) return;
    preview.classList.remove('is-ready');
    placeholder.hidden = false;
  });
  function update(model) {
    const nextSignature = JSON.stringify(model);
    if (signature === nextSignature) return false;
    signature = nextSignature;
    currentModel = model;
    article.dataset.recordedKey = model.key;
    article.dataset.fileState = model.fileState;
    article.className = `recorded-card is-${model.fileState}`;
    const canOpenDetail = !model.playable && (detailButton || model.detailUrl) && typeof onOpenDetail === 'function';
    thumbnail.disabled = !model.playable && !canOpenDetail;
    thumbnail.setAttribute('aria-label', model.playable ? `${model.title}を再生` : `${model.title}の詳細`);
    thumbnail.title = model.playable ? '録画を再生' : (canOpenDetail ? '番組詳細を表示' : '再生できません');
    play.hidden = !model.playable;
    title.textContent = model.title;
    article.querySelector('.mobile-card-title').textContent = model.title;
    const description = article.querySelector('.recorded-card-description');
    description.textContent = model.detail || '';
    description.hidden = !model.detail;
    mobileMenu.title = model.title;
    mobileMenu.setAttribute('aria-label', `${model.title}の操作メニュー`);
    if (!detailButton) detailLink.href = model.detailUrl;
    detailLink.setAttribute('aria-label', `${model.title}の詳細`);
    seriesIcon.update(model.series);
    const observations = (model.recordingWarnings || []).filter(item => item.key === 'drop');
    if (model.savedTsSummary) observations.push({ ...model.savedTsSummary, key: 'saved-ts' });
    const observationHost = article.querySelector('.recorded-card-observations');
    const existingObservations = new Map(Array.from(observationHost.children).map(tag => [tag.dataset.observationKey, tag]));
    const observationElements = observations.map(item => {
      const signature = JSON.stringify(item);
      const retained = existingObservations.get(item.key);
      if (retained?.dataset.observationSignature === signature) return retained;
      const tag = document.createElement('span'); tag.textContent = item.label;
      tag.dataset.observationKey = item.key;
      tag.dataset.observationSignature = signature;
      if (item.key === 'saved-ts') tag.className = `recorded-card-analysis${item.findings ? ' is-warning' : ''}`;
      applyResultWarningTooltip(tag, item.description || item.label); return tag;
    });
    const wantedObservations = new Set(observationElements);
    for (const tag of Array.from(observationHost.children)) if (!wantedObservations.has(tag)) tag.remove();
    let observationCursor = observationHost.firstChild;
    for (const tag of observationElements) {
      if (tag === observationCursor) observationCursor = observationCursor.nextSibling;
      else observationHost.insertBefore(tag, observationCursor);
    }
    const otherWarnings = (model.recordingWarnings || []).filter(item => !['drop', 'saved-ts'].includes(item.key));
    const warningLabels = otherWarnings.map(item => item.label);
    const warningDescriptions = otherWarnings.map(item => item.description || item.label);
    warning.hidden = warningLabels.length === 0;
    warning.classList.toggle('is-deleted', model.fileState === 'deleted');
    warning.setAttribute('aria-label', warningLabels.length === 0 ? '' : warningDescriptions.join('\n'));
    warning.querySelector('.storage-warning-tip').textContent = warningDescriptions.join('\n');
    if (warningLabels.length === 0) warning.removeAttribute('tabindex');
    else warning.tabIndex = 0;
    article.querySelector('.recorded-card-broadcast').textContent = model.broadcastText;
    const badgeText = model.stateLabel || model.durationText;
    duration.textContent = badgeText || '';
    duration.setAttribute('aria-label', model.stateLabel || (model.durationText === null ? '' :
      `${model.durationLabel || '実録画時間'} ${model.durationText}`));
    duration.hidden = badgeText === null || badgeText === undefined;

    if (currentThumbnailUrl !== model.thumbnailUrl) {
      currentThumbnailUrl = model.thumbnailUrl;
      preview.classList.remove('is-ready');
      placeholder.hidden = false;
      preview.alt = `${model.title}のサムネイル`;
      if (model.thumbnailUrl === null) preview.removeAttribute('src');
      else preview.src = model.thumbnailUrl;
    }
    channelLogo.update({
      url: model.channelLogoUrl,
      name: model.channelName,
      fallbackText: model.channelFallbackText ?? model.channelName,
      tooltip: model.channelTooltip,
      badge: model.channelBadge === true
    });
    return true;
  }

  thumbnail.addEventListener('click', async () => {
    if (!currentModel.playable) {
      if ((detailButton || currentModel.detailUrl) && typeof onOpenDetail === 'function') onOpenDetail(currentModel);
      return;
    }
    if (typeof onWatch !== 'function') return;
    thumbnail.disabled = true;
    try {
      await onWatch(currentModel);
    } catch (error) {
      thumbnail.title = `再生を開始できませんでした: ${error?.message || error}`;
    } finally {
      thumbnail.disabled = !currentModel.playable && typeof onOpenDetail !== 'function';
    }
  });
  detailLink.addEventListener('click', event => {
    if (typeof onOpenDetail !== 'function') return;
    event.preventDefault();
    onOpenDetail(currentModel);
  });

  update(initialModel);
  return {
    element: article,
    update,
    dispose() {
      programHover.dispose();
      unsubscribeThumbnail();
      preview.removeAttribute('src');
      channelLogo.dispose();
    }
  };
}
