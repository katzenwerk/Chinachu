// DROP/TS findings that need no attention: CC jumps confined to the file's final
// seconds (broadcast-side switching at the programme boundary) and findings a
// person reviewed by playback. Shared by the WUI and the match API; the saved
// analysis result itself is never rewritten.

export const TAIL_BOUNDARY_SECONDS = 3;

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function analysisResult(item) {
  const result = item?.savedTsAnalysis?.result;
  return result && typeof result === 'object' ? result : null;
}

export function mirakurunDropTotal(item) {
  return count(item?.mirakurunDrop?.dropTotal);
}

// Raw DROP/TS predicate, matching the existing DROP/TS filter.
export function hasRawTsIssues(item) {
  if (mirakurunDropTotal(item) > 0) return true;
  const result = analysisResult(item);
  if (result?.completed === true && result.status === 'SUSPECT') return true;
  return ['ccErrorEvents', 'teiPackets', 'scrambledPackets', 'syncErrorEvents'].some(key => count(item?.tsDrop?.[key]) > 0);
}

// Identity of what a reviewer saw. Any change (re-analysis with other findings,
// a replaced file, new DROP counts) invalidates the review.
export function reviewFingerprint(item) {
  const analysis = item?.savedTsAnalysis;
  const result = analysisResult(item);
  if (!result) return null;
  return JSON.stringify([
    analysis.file?.ino ?? null, analysis.file?.size ?? result.fileSizeBytes ?? null,
    count(result.ccErrorEvents), count(result.pcrGapEvents), count(result.teiPackets), count(result.syncErrorEvents),
    count(result.invalidHeaderPackets), count(result.pcrBackwards),
    (Array.isArray(result.ccSamples) ? result.ccSamples : []).map(sample => [sample.byteOffset, sample.pid]),
    mirakurunDropTotal(item)
  ]);
}

function durationSeconds(item) {
  for (const value of [item?.recordedDurationSeconds, item?.seconds]) if (count(value)) return Number(value);
  const start = Number(item?.start), end = Number(item?.end);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? (end - start) / 1000 : 0;
}

// Only CC counter jumps, every one located, at most one per PID, all within the
// last TAIL_BOUNDARY_SECONDS of the file, and no Mirakurun DROP or live TS findings.
export function tailBoundaryOnly(item) {
  const result = analysisResult(item);
  if (result?.completed !== true || result.status !== 'SUSPECT') return false;
  if (mirakurunDropTotal(item) > 0 || ['ccErrorEvents', 'teiPackets', 'scrambledPackets', 'syncErrorEvents'].some(key => count(item?.tsDrop?.[key]) > 0)) return false;
  if (['teiPackets', 'syncErrorEvents', 'invalidHeaderPackets', 'pcrGapEvents', 'pcrBackwards'].some(key => count(result[key]) > 0)) return false;
  const events = count(result.ccErrorEvents);
  const samples = Array.isArray(result.ccSamples) ? result.ccSamples : [];
  if (!events || result.ccSamplesTruncated === true || samples.length !== events) return false;
  const size = count(result.fileSizeBytes);
  const seconds = durationSeconds(item);
  if (!size || !seconds) return false;
  const tailBytes = size / seconds * TAIL_BOUNDARY_SECONDS;
  const pids = new Set();
  for (const sample of samples) {
    const offset = Number(sample?.byteOffset);
    if (!Number.isFinite(offset) || offset < 0 || size - offset > tailBytes || pids.has(sample.pid)) return false;
    pids.add(sample.pid);
  }
  return true;
}

export function reviewedOk(item) {
  const review = item?.savedTsAnalysis?.review;
  return review?.verdict === 'ok' && typeof review.fingerprint === 'string' && review.fingerprint === reviewFingerprint(item);
}

// { state: 'boundary' | 'reviewed' | 'issue' } for items with raw findings, else null.
export function tsIssueState(item) {
  if (!hasRawTsIssues(item)) return null;
  if (reviewedOk(item)) return { state: 'reviewed', review: item.savedTsAnalysis.review };
  if (tailBoundaryOnly(item)) return { state: 'boundary' };
  return { state: 'issue' };
}

export function hasOpenTsIssues(item) {
  return tsIssueState(item)?.state === 'issue';
}
