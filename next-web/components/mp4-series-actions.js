import { saveMp4SeriesOverride } from '../services/series-client.js';
import { openMp4SeriesCorrection } from './series-correction-dialog.js';

export function createMp4SeriesActions({ onChanged, refresh, onError }) {
  let correction;
  const controller = new AbortController();

  // report receives a failure; by default the onError given above.
  async function prepare(file, report = onError) {
    if (file.kind !== 'mp4') return { file };
    try {
      const response = await fetch('/api/library/' + encodeURIComponent(file.id) + '/series.json',
        { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('シリーズ情報を取得できませんでした。');
      const { series, episode, subtitle, linkSource, program, manualGeneration } = await response.json();
      if (!Number.isSafeInteger(manualGeneration)) throw new Error('シリーズ情報を取得できませんでした。');
      return { file: { ...file, linkSource }, series, episode, subtitle, program, manualGeneration };
    } catch (error) {
      // Playback and download remain available while the series worker is offline.
      if (!controller.signal.aborted) report(error);
      return { file };
    }
  }

  function show(seriesId, id) {
    const href = '#series?' + new URLSearchParams({ tab: 'all', id: seriesId, mp4: id });
    if (window.location.hash === href) refresh();
    else window.location.hash = href;
  }

  async function handle(action, item) {
    // A list of files does not know their series: look it up now. prepare reports a failure.
    if (item.unresolved) item = await prepare(item.file);
    const { file, series, manualGeneration } = item;
    if (controller.signal.aborted || !Number.isSafeInteger(manualGeneration)) return;
    const onSave = async selection => {
      await saveMp4SeriesOverride({ id: file.id, manualGeneration, ...selection });
      if (!controller.signal.aborted) onChanged(selection, file);
    };
    if (action === 'series-view') {
      if (!series) return onError(new Error('このMP4はシリーズに紐づいていません。'));
      item.card?.scrollIntoView({ block: 'center' });
      show(series.id, file.id);
    }
    if (action === 'series-change' || action === 'series-episode') {
      correction = openMp4SeriesCorrection({ ...item, focusEpisode: action === 'series-episode', onSave });
    }
    if (action === 'series-remove' && window.confirm('このMP4の手動指定を解除し、自動判定へ戻しますか？')) {
      void onSave({ remove: true }).catch(onError);
    }
  }

  return { prepare, handle, show, dispose() { controller.abort(); correction?.close(); } };
}
