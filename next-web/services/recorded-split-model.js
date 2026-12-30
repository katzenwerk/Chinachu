// What the split dialog works out by itself: the times as typed, and the parts to begin with.

/** Seconds from "13:03", "75:30" or "1:15:30" (a fraction may follow), or null. */
export function parseSplitTime(value) {
  const match = /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(\.\d+)?$/.exec(String(value ?? '').normalize('NFKC').trim());
  if (!match || match[1] !== undefined && Number(match[2]) > 59) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4] || 0);
}

export function formatSplitTime(seconds) {
  const tenths = Math.floor(seconds * 10 + 1e-6);
  const whole = Math.floor(tenths / 10), hours = Math.floor(whole / 3600);
  const pad = value => String(value).padStart(2, '0');
  return `${hours ? `${hours}:${pad(Math.floor(whole / 60) % 60)}` : Math.floor(whole / 60)}:${pad(whole % 60)}${tenths % 10 ? `.${tenths % 10}` : ''}`;
}

/** Parts a title names besides its numbered episodes: "Ex.01", "特別編", "#6.5". */
export function extraParts(fullTitle, title) {
  const rest = String(fullTitle ?? '').normalize('NFKC').replace(String(title ?? '').normalize('NFKC'), ' ');
  const range = /[#第]\s*\d|\d+\s*話/u.exec(rest);
  if (!range) return [];
  return [...rest.slice(range.index).matchAll(/#?\s*(\d+\.5)|((?:Ex|OVA|OAD|SP)\.?\s*\d*)|(特別編|総集編|番外編)/giu)]
    .map(match => ({ label: (match[1] ? `#${match[1].padStart(4, '0')}` : match[2] || match[3]).trim(),
      after: match[1] ? Math.floor(Number(match[1])) : null }));
}

/**
 * The parts to begin with. The times are filled in only for the common case, every part the same
 * multiple of five minutes; otherwise they are left to the viewer.
 */
export function initialSplitRows({ program, title, episodes }) {
  const rows = episodes.map(number => ({ kind: 'episode', number, label: '' }));
  for (const { label, after } of extraParts(program.fullTitle, title)) {
    const index = after === null ? -1 : rows.findIndex(row => row.number === after);
    rows.splice(index < 0 ? rows.length : index + 1, 0, { kind: 'named', number: null, label });
  }
  if (!rows.length) rows.push({ kind: 'named', number: null, label: '' });
  const each = Number(program.seconds) / rows.length;
  const regular = rows.length > 1 && each >= 300 && each % 300 === 0;
  // A recording usually starts a moment after the broadcast, so an episode comes that much earlier in the file.
  const recordingStart = Number(program.operatorRecordingStart);
  const offset = recordingStart > 0 ? Math.floor((Number(program.start) - recordingStart) / 1000) : 0;
  return { regular, rows: rows.map((row, index) => ({ ...row,
    start: index === 0 ? 0 : regular ? Math.max(0, index * each + offset) : null })) };
}
