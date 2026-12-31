import { openRecordedPlaybackOverlay } from './live-player-adapter.js';

export async function playLibraryFile(file, title = file.title || file.name, { startSeconds = 0, viewing = null } = {}) {
  // An episode picked from a file of several starts at its own place, never where the viewer left the file.
  const resume = !(file.episodes?.length > 1);
  if (file.kind === 'ts') {
    await openRecordedPlaybackOverlay({ playable: true, recordedId: file.recordedId || file.id,
      title, startSeconds, resume, viewing, category: file.category,
      channelName: file.channelName || file.channel || '', channelLogoUrl: file.logoUrl, detail: file.detail });
    return;
  }
  const { openLibraryPlayer } = await import('../lib/library-player.js');
  openLibraryPlayer({ id: file.id, title, detail: file.name || file.detail, startSeconds, resume, viewing,
    onEpisode: (next, name, settings) => void playLibraryFile(next, name, { startSeconds: next.startSeconds, viewing: settings }).catch(error => window.alert(String(error?.message || error))) });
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
