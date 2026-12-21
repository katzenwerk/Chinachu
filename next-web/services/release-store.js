import { pushSystemActivity } from './notification-store.js';
import { openReleaseDialog } from '../components/release-dialog.js';

const NOTIFIED_KEY = 'chinachu-next-notified-release';
const INTERVAL_MS = 60 * 60 * 1000;

// The notice shows once for each version in this browser; the sidebar mark stays until the update.
function announce(report) {
  const latest = report.releases[0];
  try {
    if (localStorage.getItem(NOTIFIED_KEY) === latest.version) return;
    localStorage.setItem(NOTIFIED_KEY, latest.version);
  } catch (_) { return; }
  const heading = 'Chinachuの更新が利用可能です';
  const title = `${latest.version}${latest.prerelease ? '（プレリリース）' : ''}`;
  const onOpen = () => openReleaseDialog(report);
  pushSystemActivity('release', `${heading}：${title}`, '#home', heading, {
    onOpen, toastObject: { heading, title, subtitle: '押すと変更内容を表示します', onOpen }
  });
}

export async function loadRelease(signal) {
  const response = await fetch('/api/release.json', { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export function watchReleases(listener) {
  async function check() {
    try {
      const report = await loadRelease();
      listener(report);
      if (report.releases.length) announce(report);
    } catch (_) {}
  }
  check();
  const timer = window.setInterval(check, INTERVAL_MS);
  return () => window.clearInterval(timer);
}
