// Where an episode starts in one recording of several. The broadcast is divided evenly among the
// episodes, so this is an estimate from the schedule, not a scene or chapter marker.

import { recordedBroadcastTime } from './recorded-result-warnings.js';

/** episodes: the numbers in the recording, in order ("#06.5" counts as one too). Returns seconds, 0 when unknown. */
export function episodeStartSeconds(episodes, selected, recording = {}) {
  const index = Array.isArray(episodes) ? episodes.indexOf(selected) : -1;
  if (index < 1 || !episodes.every((number, at) => Number.isFinite(number) && number > 0 && (at === 0 || number > episodes[at - 1])) ||
      Number(recording.operatorInterruptionCount) > 0) return 0;
  const start = Number(recording.start);
  const end = Number(recording.end);
  if (!(start > 0) || !Number.isFinite(end) || end <= start) return 0;
  const minutes = Math.floor((end - start) / 60000 / episodes.length);
  if (minutes < 1) return 0;
  const recordingStart = Number(recording.operatorRecordingStart);
  // The first broadcast time in the file tells where it starts. Operator stamps the output setup
  // instead, a few seconds later than the first picture, so that is used only without the former.
  const fileStart = recordedBroadcastTime(recording).start ?? recordingStart;
  const offset = fileStart > 0 ? (start - fileStart) / 1000 : 0;
  const seconds = index * minutes * 60 + offset;
  const recordingEnd = Number(recording.operatorRecordingEnd);
  const actual = Number(recording.operatorActualSeconds) ||
    (recordingStart > 0 && recordingEnd > recordingStart ? (recordingEnd - recordingStart) / 1000 : 0);
  const limits = [Number(recording.recordedDurationSeconds), actual].filter(value => Number.isFinite(value) && value > 0);
  return Number.isFinite(seconds) && seconds > 0 && limits.every(limit => seconds < limit) ? seconds : 0;
}
