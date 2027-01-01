import { loadResource } from './api-client.js';
import { createLiveProgramController } from './live-program-controller.js';
import { subscribeScheduleNotifications } from './realtime-client.js';
import { isTranscodeAvailable } from '../lib/player-device.js';
import { prefetchPlaybackPreferences } from '../lib/playback-preferences.js';

const livePlayerModuleUrl = new URL('../lib/live-player.js', import.meta.url).href;
const recordedPlayerModuleUrl = new URL('../lib/recorded-player.js', import.meta.url).href;

prefetchPlaybackPreferences();

let activeOverlay = null;
let requestGeneration = 0;

export function recordedPlaybackErrorText(error) {
  const detail = String(error?.message || error || '原因不明');
  const status = Number(error?.status || error?.statusCode || /(?:HTTP|status(?: code)?[=: ]+)\s*(\d{3})\b/i.exec(detail)?.[1]);
  // The server answers 410 for a recording whose file is gone, and marks it as missing (行方不明).
  if (status === 410) return '録画ファイルが見つかりません。移動・削除されたか、保存先のHDDが外れている可能性があります。';
  if (status === 404) return 'この録画は見つかりません。';
  return `再生エラー: ${detail}`;
}

export function isRecordedCompatPlaybackAvailable(nav = typeof navigator === 'undefined' ? null : navigator) {
  return isTranscodeAvailable(nav);
}

export function closeActiveLiveOverlay() {
  requestGeneration += 1;
  const overlay = activeOverlay;
  activeOverlay = null;
  if (overlay) overlay.close();
}

export async function openRecordingLiveOverlay(model) {
  if (!model.liveChannel) throw new Error('ライブ視聴に必要なチャンネル情報がありません');
  closeActiveLiveOverlay();
  const generation = ++requestGeneration;
  const module = await import(livePlayerModuleUrl);
  if (generation !== requestGeneration) return null;

  let overlay = null;
  let programController = null;
  overlay = module.openLiveOverlay(model.liveChannel.id, {
    apiBaseUrl: '/api/',
    channelName: model.liveChannel.name,
    managedProgramInfo: true,
    onClose: () => {
      programController?.dispose();
      if (activeOverlay === overlay) activeOverlay = null;
    }
  });
  if (generation !== requestGeneration) {
    overlay.close();
    return null;
  }
  programController = createLiveProgramController({
    channelId: model.liveChannel.id,
    initialSchedule: Array.isArray(model.liveSchedule) ? model.liveSchedule : [{
      id: model.liveChannel.id,
      programs: model.liveProgram ? [model.liveProgram] : []
    }],
    loadSchedule: () => loadResource('schedule', { force: true }),
    subscribeSchedule: subscribeScheduleNotifications,
    onProgram: (program, update) => overlay.setProgramInfo(program, update)
  });
  if (!Array.isArray(model.liveSchedule)) programController.refreshSchedule();
  activeOverlay = overlay;
  return overlay;
}

export function openChasePlaybackOverlay(model) {
  if (!model?.id) throw new Error('追っかけ再生に必要な番組情報がありません');
  return openRecordedPlaybackOverlay({ ...model, playable: true, recordedId: model.id, chase: true });
}

export async function openRecordedPlaybackOverlay(model) {
  if (!model?.playable || !model.recordedId) throw new Error('この録画は再生できません');
  closeActiveLiveOverlay();
  const generation = ++requestGeneration;
  const module = await import(recordedPlayerModuleUrl);
  if (generation !== requestGeneration) return null;

  const status = document.createElement('span');
  let player = null;
  let closed = false;
  const host = module.createPlayerOverlay({
    ariaLabel: `${model.title}の${model.chase ? '追っかけ再生' : '録画再生'}`,
    onClose: () => {
      closed = true;
      if (activeOverlay?.overlay === host.overlay) activeOverlay = null;
      player?.destroy();
    }
  });
  const { overlay } = host;
  const close = () => host.close();
  activeOverlay = { close, overlay };

  const encodedId = encodeURIComponent(model.recordedId);
  const chaseQuery = new URLSearchParams();
  if (model.recordingStart) chaseQuery.set('recordingStart', String(model.recordingStart));
  if (model.programStart) chaseQuery.set('programStart', String(model.programStart));
  const chaseBase = `/api/recording/${encodedId}/chase`;
  const chaseSuffix = chaseQuery.size ? `?${chaseQuery}` : '';
  const chaseStatusUrl = model.chase ? new URL(`${chaseBase}.json${chaseSuffix}`, document.baseURI).href : undefined;
  player = module.createRecordedPlayer(host.panel, {
    variant: 'overlay',
    programInfo: {
      title: model.title || model.fullTitle || 'タイトル未取得',
      channelName: model.channelName || model.channel?.name || '',
      logoUrl: model.channelLogoUrl || (model.channel?.id && model.channel.hasLogoData === true
        ? `/api/channel/${encodeURIComponent(model.channel.id)}/logo.png` : ''),
      detail: model.detail || model.description || '',
      badge: model.chase ? '追っかけ' : ''
    },
    onClose: close,
    viewing: model.viewing || null,
    onEpisode: (file, title, viewing) => {
      close();
      void import('./library-playback.js').then(({ playLibraryFile }) => playLibraryFile(file, title, { startSeconds: file.startSeconds, viewing }))
        .catch(error => window.alert(recordedPlaybackErrorText(error)));
    },
    statusElement: status,
    chaseStatusUrl,
    startSeconds: model.chase ? 0 : model.startSeconds,
    resume: model.resume !== false,
    recordedId: model.chase ? undefined : model.recordedId,
    category: model.category || null,
    compatUrl: model.chase ? undefined : `/api/recorded/${encodedId}/watch.mp4?profile=compat`,
    compatHlsUrl: model.chase
      ? `/api/recording/${encodedId}/chase-hls.json?profile=compat${chaseQuery.size ? `&${chaseQuery}` : ''}`
      : `/api/recorded/${encodedId}/watch-hls.json?profile=compat`,
    onStatus: text => { if (!closed) status.textContent = text; },
    onEnded: () => { if (!closed) status.textContent = '再生が終了しました'; },
    onError: error => { if (!closed) status.textContent = recordedPlaybackErrorText(error); }
  });
  try {
    await player.load(model.chase ? new URL(`${chaseBase}.m2ts${chaseSuffix}`, document.baseURI).href : `/api/recorded/${encodedId}/file.m2ts`);
  } catch (error) {
    if (!closed) status.textContent = recordedPlaybackErrorText(error);
  }
  return { close, player, overlay };
}

export async function mountRecordedPlayback(frame, model, { mode = 'standard', onEnded, onError } = {}) {
  if (!model?.playable || !model.recordedId) throw new Error('この録画は再生できません');
  const module = await import(recordedPlayerModuleUrl);
  const encodedId = encodeURIComponent(model.recordedId);
  const player = module.createRecordedPlayer(frame, {
    variant: 'inline',
    // Without an ID the player neither uses nor changes where the viewer left off.
    recordedId: model.rememberPosition === false ? undefined : model.recordedId,
    category: model.category || null,
    startSeconds: model.startSeconds,
    compatUrl: `/api/recorded/${encodedId}/watch.mp4?profile=compat`,
    compatHlsUrl: `/api/recorded/${encodedId}/watch-hls.json?profile=compat`,
    onEnded: typeof onEnded === 'function' ? onEnded : () => {},
    onError: typeof onError === 'function' ? onError : () => {}
  });
  try {
    const url = `/api/recorded/${encodedId}/file.m2ts`;
    if (mode === 'compat') await player.loadCompat(url);
    else await player.load(url);
    return player;
  } catch (error) {
    player.destroy();
    throw error;
  }
}
