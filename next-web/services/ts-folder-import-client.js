export async function requestTsFolderImport(input, signal) {
  const response = await fetch('/api/recorded-folder-import.json', {
    method: input ? 'POST' : 'GET',
    headers: { Accept: 'application/json', ...(input ? { 'Content-Type': 'application/json' } : {}) },
    ...(input ? { body: JSON.stringify(input) } : {}),
    signal,
    cache: 'no-store'
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result?.message || `取り込みを操作できませんでした（HTTP ${response.status}）。`);
  return result;
}
