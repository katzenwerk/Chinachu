import { openRecordedPlaybackOverlay } from './live-player-adapter.js';

export async function playLibraryFile(file, title = file.title || file.name) {
  if (file.kind === 'ts') {
    await openRecordedPlaybackOverlay({ playable: true, recordedId: file.recordedId || file.id,
      title, channelName: file.channelName || file.channel || '' });
    return;
  }
  const { openLibraryPlayer } = await import('../lib/library-player.js');
  openLibraryPlayer({ id: file.id, title, detail: file.name });
}

export function downloadLibraryFile(file) {
  const id = encodeURIComponent(file.id);
  const anchor = document.createElement('a');
  anchor.href = file.kind === 'ts' ? `/api/recorded/${id}/file.m2ts` : `/api/library/${id}/file.mp4`;
  anchor.download = file.name;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
