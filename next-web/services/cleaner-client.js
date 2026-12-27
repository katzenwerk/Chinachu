const CLEANER_PATH = '/api/cleaner.json';
const CLEANER_SCAN_PATH = '/api/cleaner/scan.json';

async function readJson(response) {
  if (!response.ok) throw new Error(`台帳整理APIが HTTP ${response.status} を返しました`);
  return response.json();
}

export function loadCleanerState() {
  return fetch(CLEANER_PATH, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store'
  }).then(readJson);
}

export function startCleanerTidy({ removeSkipped, removeMissing, rename }) {
  return fetch(CLEANER_SCAN_PATH, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ tidy: true, removeSkipped, removeMissing, rename })
  }).then(readJson);
}
