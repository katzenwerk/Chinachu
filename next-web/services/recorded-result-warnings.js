import { tsIssueState } from './ts-analysis-review.js';
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function recordedStatus(item) {
  return item?.status === 'RECORDED' || item?.status === 'RECORDED_UNTRACKED';
}

// Where the saved file starts and ends on the broadcast clock (TOT), when the Operator could read it.
export function recordedBroadcastTime(item) {
  const value = item?.recordedBroadcastTime;
  return { start: finitePositive(value?.start), end: finitePositive(value?.end) };
}

// Operator process timestamps, not TS packet or tuner acquisition/release times.
// fileStart/fileEnd are the saved file's ends on the broadcast clock (TOT), when known.
export function operatorRecordingInfo(program) {
  const drop = program?.mirakurunDrop;
  const tunerName = text(drop?.tunerName) === null ? null : drop.tunerName;
  const tunerIndex = Number.isInteger(drop?.tunerIndex) && drop.tunerIndex >= 0 ? drop.tunerIndex : null;
  const start = finitePositive(program?.operatorRecordingStart);
  const end = finitePositive(program?.operatorRecordingEnd);
  const format = timestamp => {
    if (timestamp === null) return '未取得';
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return '未取得';
    const label = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(date);
    return timestamp % 1000 ? `${label}.${String(date.getMilliseconds()).padStart(3, '0')}` : label;
  };
  const file = recordedBroadcastTime(program);
  return { tunerName, tunerIndex, start, end, fileStart: file.start, fileEnd: file.end,
    tunerLabel: tunerName ?? (tunerIndex === null ? '割当不明' : `チューナー #${tunerIndex}`),
    startLabel: format(start), endLabel: format(end),
    fileStartLabel: file.start === null ? null : format(file.start), fileEndLabel: file.end === null ? null : format(file.end) };
}

export const STORAGE_AWAY_TEXT = '保存先のHDDが外れています。つなぐと元に戻ります。';

// storageAway: the disk is unplugged. Shown as missing, though the ledger does not say so.
export function recordedFileState(item) {
  if (item?.deletionKind === 'explicit' || item?.deletion && item.deletion.reason !== 'recorded-missing') return 'deleted';
  if (item?.fileMissing || item?.storageAway || item?.deletionKind === 'file-missing') return 'missing';
  if (item?.deletionKind === 'missing' || item?.deletion?.reason === 'recorded-missing') return 'ledger';
  return 'normal';
}

export function isRecordedResultPlayable(item) {
  return recordedStatus(item) && !['deleted', 'missing'].includes(recordedFileState(item)) &&
    item?.recordingPathMissing !== true && text(item?.recordedId) !== null;
}

export function formatRecordingSeconds(value, precise = false) {
  const seconds = finitePositive(value);
  if (seconds === null) return null;
  const normalized = precise ? Math.round(seconds * 10) / 10 : Math.floor(seconds);
  const hours = Math.floor(normalized / 3600);
  const minutes = Math.floor((normalized - hours * 3600) / 60);
  const rest = normalized - hours * 3600 - minutes * 60;
  const restText = precise && !Number.isInteger(rest) ? rest.toFixed(1) : String(Math.floor(rest));
  return `${hours > 0 ? `${hours}時間` : ''}${minutes > 0 || hours > 0 ? `${minutes}分` : ''}${restText}秒`;
}

export function recordingDurationInfo(item) {
  const fileSeconds = finitePositive(item?.recordedDurationSeconds);
  if (fileSeconds !== null) {
    return {
      seconds: fileSeconds,
      source: 'file',
      sourceLabel: '実ファイル長',
      label: `${formatRecordingSeconds(fileSeconds, true)}（実ファイル長）`
    };
  }
  let operatorSeconds = finitePositive(item?.operatorActualSeconds);
  const recordingStart = finitePositive(item?.operatorRecordingStart);
  const recordingEnd = finitePositive(item?.operatorRecordingEnd);
  if (operatorSeconds === null && recordingStart !== null && recordingEnd !== null && recordingEnd > recordingStart) {
    operatorSeconds = Math.floor((recordingEnd - recordingStart) / 1000);
  }
  return operatorSeconds === null ? null : {
    seconds: operatorSeconds,
    source: 'operator',
    sourceLabel: 'Operator録画実績',
    label: `${formatRecordingSeconds(operatorSeconds)}（Operator録画実績）`
  };
}

export function tsDropPidSummary(item) {
  const tsDrop = item?.tsDrop && typeof item.tsDrop === 'object' ? item.tsDrop : null;
  if (tsDrop === null) return null;

  const ccErrorTotalValue = Number(tsDrop.ccErrorEvents);
  const ccErrorTotal = Number.isInteger(ccErrorTotalValue) && ccErrorTotalValue >= 0
    ? ccErrorTotalValue : null;
  const ccErrorsByPid = tsDrop.ccErrorsByPid && typeof tsDrop.ccErrorsByPid === 'object'
    ? tsDrop.ccErrorsByPid : {};
  const pids = Object.entries(ccErrorsByPid).map(([key, value]) => {
    const pid = Number(key);
    const count = Number(value);
    if (!Number.isInteger(pid) || pid < 0 || pid > 0x1fff || !Number.isInteger(count) || count <= 0) return null;
    return {
      pid,
      label: `0x${pid.toString(16).toUpperCase().padStart(4, '0')}`,
      count
    };
  }).filter(Boolean).sort((left, right) => left.pid - right.pid);
  const pidTotal = pids.reduce((total, entry) => total + entry.count, 0);

  return {
    ccErrorTotal,
    pidTotal,
    totalsMatch: ccErrorTotal === null ? null : ccErrorTotal === pidTotal,
    pids
  };
}

function warning(key, label, description, kind = 'confirmed', tone = 'warning') {
  return { key, label, description: description || label, kind, tone };
}

// Why a TS analysis stopped or failed, in words the user can act on. Unknown text is shown as is.
const TS_STOP_REASONS = {
  'trailing-or-unsynchronized-bytes': '録画の末尾でTSパケットの区切りが合いませんでした。',
  'no-ts-packets': 'TSのパケットが見つかりませんでした。',
  'input-ended-before-analysis-completed': '解析の途中で録画の読み込みが終わりました。',
  'input-stream-not-ended': '録画が最後まで届く前に解析が終わりました。',
  'processing-load-ratio-exceeded': '処理が重くなったため、録画中の解析を止めました。',
  'recording-ng': '録画がNGになりました。',
  'recording-interrupted-for-resume': '録画が中断されました（再開待ち）。',
  'recording-ended-early': '録画が予定より早く終わりました。',
  'recording-aborted': '録画が中止されました。'
};
export function tsStopReasonText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return TS_STOP_REASONS[text] || text;
}

// A file cut partway through its last packet is still analysed in full up to that packet.
function truncatedTailNote(result) {
  const bytes = Number(result?.truncatedTailBytes);
  return Number.isFinite(bytes) && bytes > 0 ? `録画の末尾が途中で切れていたため、最後の${bytes}バイトは解析していません。` : '';
}

export function savedTsResultInfo(saved) {
  const result = saved?.result;
  if (!result) return { label: '未解析', findings: false, description: '' };
  if (result.status === 'ERROR') return { label: '解析失敗', findings: false, description: tsStopReasonText(result.error) };
  if (result.completed !== true) return { label: '途中で停止', findings: false, description: tsStopReasonText(result.stopReason) };
  const parts = [], notes = [];
  if (Number.isFinite(result.ccErrorEvents) && result.ccErrorEvents > 0) {
    parts.push(`CC ${result.ccErrorEvents.toLocaleString('ja-JP')}`);
    notes.push('映像や音声が乱れている可能性があります。');
  }
  if (Number.isFinite(result.pcrGapEvents) && result.pcrGapEvents > 0) {
    parts.push('GAPあり'); notes.push('映像や音声が途切れている可能性があります。');
  }
  for (const [key, name] of [['teiPackets', 'TEI'], ['syncErrorEvents', '同期'], ['invalidHeaderPackets', 'ヘッダー'], ['pcrBackwards', 'PCR逆行']]) {
    if (Number.isFinite(result[key]) && result[key] > 0) { parts.push(`${name} ${result[key].toLocaleString('ja-JP')}`); notes.push('映像や音声に異常がある可能性があります。'); }
  }
  const tail = truncatedTailNote(result);
  if (parts.length) return { label: parts.join(' / '), findings: true,
    description: [notes.length === 1 ? notes[0] : '映像や音声に異常がある可能性があります。', tail].filter(Boolean).join('\n') };
  if (result.status === 'SUSPECT') return { label: '異常検出', findings: true, description: ['映像や音声に異常がある可能性があります。', tail].filter(Boolean).join('\n') };
  return { label: result.status === 'NO_FINDINGS' ? '異常未検出' : '解析結果なし', findings: false, description: tail };
}

export function recordedResultWarnings(item) {
  const warnings = [];
  const analysis = savedTsResultInfo(item?.savedTsAnalysis);
  // Boundary-only or reviewed findings stay visible but read as OK.
  const tsReview = tsIssueState(item)?.state;
  const tsOk = tsReview === 'boundary' || tsReview === 'reviewed';
  if (analysis.findings) {
    warnings.push(tsOk
      ? warning('saved-ts', `Analyze: ${tsReview === 'boundary' ? 'OK（終了境界）' : 'OK（確認済み）'}`,
        `${analysis.label}。${tsReview === 'boundary' ? '録画末尾の番組境界だけで検出された異常です。' : '再生で確認し、問題なしにしました。'}`, 'confirmed', 'muted')
      : warning('saved-ts', `Analyze: ${analysis.label}`, analysis.description));
  }
  if (item?.status === 'MISSED') {
    warnings.push(warning('missed', '未録画', '録画されませんでした', 'confirmed', 'danger'));
  }
  if (recordedFileState(item) === 'deleted') {
    warnings.push(warning('deleted', '削除済み', '削除済みです', 'confirmed', 'danger'));
  } else if (recordedFileState(item) === 'missing') {
    warnings.push(warning('file-missing', '行方不明', item.storageAway ? STORAGE_AWAY_TEXT : '録画フォルダの中にファイルが見つかりません。', 'confirmed', 'warning'));
  }
  if (item?.deletionKind === 'missing' || item?.deletion?.reason === 'recorded-missing') {
    warnings.push(warning('recorded-unknown', '台帳不整合', item?.fileMissing ? '録画ファイルの行方不明に加え、録画管理情報にも対応する項目がありません。' : '録画管理台帳に対応する項目がありません。', 'confirmed', 'muted'));
  } else if (recordedFileState(item) !== 'deleted' && recordedStatus(item) && item?.recordingPathMissing === true) {
    warnings.push(warning('path-unknown', 'パス不明', '録画ファイルの保存パスが台帳にありません', 'confirmed', 'muted'));
  }

  if (item?.operatorAbort === true) {
    const reason = text(item.operatorAbortReason);
    const description = reason === 'LOW STORAGE'
      ? 'Low Storageにより録画が中断されました'
      : reason === null || reason === 'ABORT RECORDING'
        ? '録画が番組終了前に中止されました'
        : `録画が中断されました（${reason}）`;
    warnings.push(warning('recording-abort', '録画中止', description, 'confirmed', 'danger'));
  }
  if (item?.operatorEndLack === true) {
    const recordedEarlySeconds = item.operatorEndLackEarlySeconds == null || item.operatorEndLackEarlySeconds === ''
      ? null : finiteNonNegative(item.operatorEndLackEarlySeconds);
    const recordingEnd = finitePositive(item.operatorRecordingEnd);
    const programEnd = finitePositive(item.end);
    const earlySeconds = recordedEarlySeconds ?? (recordingEnd !== null && programEnd !== null && recordingEnd < programEnd
      ? (programEnd - recordingEnd) / 1000 : null);
    const description = earlySeconds !== null && earlySeconds > 0
      ? `録画が番組終了予定より${formatRecordingSeconds(earlySeconds, true)}早く終了しました`
      : '次の録画へ切り替えるため、録画末尾の不足を許可して終了しました';
    warnings.push(warning('end-lack-allowed', '尻切れ許可', description, 'confirmed', 'muted'));
  }

  if (recordedStatus(item)) {
    const hasConfirmedEarlyEnd = item?.operatorAbort === true || item?.operatorEndLack === true;
    const programStart = finitePositive(item?.start);
    const programEnd = finitePositive(item?.end) || (programStart !== null && finitePositive(item?.seconds) !== null
      ? programStart + Number(item.seconds) * 1000 : null);
    const recordingStart = finitePositive(item?.operatorRecordingStart);
    const recordingEnd = finitePositive(item?.operatorRecordingEnd);
    const fileSeconds = finitePositive(item?.recordedDurationSeconds);
    const interruptionCount = finiteNonNegative(item?.operatorInterruptionCount) || 0;
    // The file's ends on the broadcast clock (TOT) share the clock of the programme's start and end,
    // so they come first. Operator times are the server clock and lag by the stream's buffering.
    const broadcast = recordedBroadcastTime(item);
    let headDelaySeconds = null;
    let tailShortageSeconds = null;

    if (programStart !== null) {
      if (broadcast.start !== null) {
        if (broadcast.start > programStart + 1000) headDelaySeconds = (broadcast.start - programStart) / 1000;
      } else if (fileSeconds !== null && recordingEnd !== null && interruptionCount === 0) {
        const estimatedFileStart = recordingEnd - fileSeconds * 1000;
        if (estimatedFileStart > programStart + 1000) headDelaySeconds = (estimatedFileStart - programStart) / 1000;
      } else if (fileSeconds === null && recordingStart !== null && recordingStart > programStart + 1000) {
        headDelaySeconds = Math.ceil((recordingStart - programStart) / 1000);
      }
    }
    if (!hasConfirmedEarlyEnd && programEnd !== null) {
      if (broadcast.end !== null) {
        if (broadcast.end < programEnd - 1000) tailShortageSeconds = (programEnd - broadcast.end) / 1000;
      } else if (recordingEnd !== null && recordingEnd < programEnd - 1000) {
        tailShortageSeconds = Math.ceil((programEnd - recordingEnd) / 1000);
      }
    }
    if (headDelaySeconds !== null) {
      warnings.push(warning('head-shortage', '頭切れの可能性', broadcast.start !== null
        ? `録画の先頭が番組開始より${formatRecordingSeconds(headDelaySeconds, true)}遅れています（放送時刻）`
        : `推定ファイル先頭が番組開始より${formatRecordingSeconds(headDelaySeconds, true)}遅れています`, 'estimated'));
    }
    if (tailShortageSeconds !== null) {
      warnings.push(warning('tail-shortage', '尻切れの可能性', broadcast.end !== null
        ? `録画の末尾が番組終了より${formatRecordingSeconds(tailShortageSeconds, true)}早く終わっています（放送時刻）`
        : `録画終了が番組終了より${formatRecordingSeconds(tailShortageSeconds)}早い記録です`, 'estimated'));
    }
    const expectedSeconds = finitePositive(item?.seconds) || (programStart !== null && programEnd !== null
      ? (programEnd - programStart) / 1000 : null);
    const measured = recordingDurationInfo(item);
    if (!hasConfirmedEarlyEnd && headDelaySeconds === null && tailShortageSeconds === null && expectedSeconds !== null && measured !== null &&
        measured.seconds < expectedSeconds - 1) {
      warnings.push(warning('duration-shortage', '録画時間不足',
        `予定${formatRecordingSeconds(expectedSeconds)}に対して${measured.sourceLabel}は${formatRecordingSeconds(measured.seconds, measured.source === 'file')}です`, 'estimated'));
    }
  }

  const dropTotal = Number(item?.mirakurunDrop?.dropTotal);
  if (Number.isFinite(dropTotal) && dropTotal > 0) {
    warnings.push(warning('drop', `Mirakurun: ${dropTotal.toLocaleString('ja-JP')}`,
      '録画中にMirakurunが観測したDROP数です。保存TSの詳細解析とは検出方法が異なります。' +
      (tsReview === 'reviewed' ? '再生で確認し、問題なしにしました。' : ''), 'confirmed', tsReview === 'reviewed' ? 'muted' : 'warning'));
  }
  const tsDrop = item?.tsDrop && typeof item.tsDrop === 'object' ? item.tsDrop : null;
  if (tsDrop) {
    const ccEvents = Number(tsDrop.ccErrorEvents);
    const teiPackets = Number(tsDrop.teiPackets);
    const scrambledPackets = Number(tsDrop.scrambledPackets);
    const syncEvents = Number(tsDrop.syncErrorEvents);
    if (tsDrop.completed !== true) {
      warnings.push(warning('ts-drop-incomplete', 'Operator: 監視未完了',
        `OperatorのTS解析は完了していません${tsDrop.stopReason ? `（${tsStopReasonText(tsDrop.stopReason)}）` : ''}`, 'confirmed'));
    }
    if (Number.isFinite(ccEvents) && ccEvents > 0) {
      warnings.push(warning('ts-cc', `Operator: CC ${ccEvents.toLocaleString('ja-JP')}`,
        `録画TSでCC不連続イベントを${ccEvents.toLocaleString('ja-JP')}件検出（欠落パケット数ではありません）`, 'confirmed'));
    }
    if (Number.isFinite(teiPackets) && teiPackets > 0) {
      warnings.push(warning('ts-tei', `Operator: TEI ${teiPackets.toLocaleString('ja-JP')}`,
        `録画TSでTransport Error Indicatorを${teiPackets.toLocaleString('ja-JP')}パケット検出`, 'confirmed'));
    }
    if (Number.isFinite(scrambledPackets) && scrambledPackets > 0) {
      warnings.push(warning('ts-scrambled', `Operator: 未復号 ${scrambledPackets.toLocaleString('ja-JP')}`,
        `録画TSでscrambling制御付きパケットを${scrambledPackets.toLocaleString('ja-JP')}件検出`, 'confirmed'));
    }
    if (Number.isFinite(syncEvents) && syncEvents > 0) {
      warnings.push(warning('ts-sync', `Operator: 同期 ${syncEvents.toLocaleString('ja-JP')}`,
        `録画TS解析で同期喪失イベントを${syncEvents.toLocaleString('ja-JP')}件検出`, 'confirmed'));
    }
  }
  return recordedFileState(item) === 'deleted'
    ? warnings.filter(value => value.key !== 'duration-shortage' && value.key !== 'saved-ts' && !value.key.startsWith('ts-'))
    : warnings;
}

const postProcessingNames = { ffprobe: 'ffprobe', thumbnail: 'サムネイル', ts: 'TS解析' };

// Why automatic TS analysis has not reached a recording yet (the Operator's auto.state), said briefly.
export const AUTO_TS_WAIT_REASONS = {
  held: '後処理を全体停止中',
  paused: 'TS解析を一時停止中',
  'recording-limit': '録画本数・予約のため待機中',
  'recording-transition': '録画切替のため待機中',
  'manual-running': '手動の処理を優先中'
};

// One recording's TS analysis, said the same way on every screen. auto is the Operator's automatic
// analysis status (getAutoTsStatus(), or just { enabled }); task is 'waiting' or 'running' for work
// queued for this recording. Automatic analysis takes every recording without a finished result,
// one at a time, so such a recording is waiting for it, not "incomplete". It skips a failed one.
export function tsAnalysisState(item, auto, task) {
  const result = item?.savedTsAnalysis?.result;
  const id = item?.recordedId ?? item?.id;
  const reason = auto?.enabled ? AUTO_TS_WAIT_REASONS[auto.state] || '順番待ち' : '順番待ち';
  if (task === 'running' || id != null && auto?.current && String(auto.current.id) === String(id)) {
    return { key: 'running', label: 'TS解析中', description: '' };
  }
  if (task === 'waiting') return { key: 'waiting', label: 'TS解析待ち', description: result ? '順番待ち' : reason };
  if (result?.status === 'ERROR') {
    return { key: 'failed', label: 'TS解析失敗', description: [tsStopReasonText(result.error), 'メンテナンスの「再解析」でやり直せます。'].filter(Boolean).join('\n') };
  }
  if (result && result.completed !== true) {
    const stopped = tsStopReasonText(result.stopReason || result.error);
    return auto?.enabled
      ? { key: 'waiting', label: 'TS解析待ち', description: [reason, stopped && `前回は途中で停止：${stopped}`].filter(Boolean).join('\n') }
      : { key: 'stopped', label: 'TS解析が途中で停止', description: stopped };
  }
  if (result) return { key: 'done', label: '', description: '' };
  return auto?.enabled ? { key: 'waiting', label: 'TS解析待ち', description: reason } : { key: 'none', label: '未解析', description: '' };
}

export function recordingPostProcessingStates(snapshot) {
  const recordings = new Map();
  for (const [state, jobs] of [['waiting', snapshot?.waiting], ['running', snapshot?.running]]) {
    for (const { id, type } of jobs || []) {
      if (id == null || !Object.hasOwn(postProcessingNames, type)) continue;
      const key = String(id);
      if (!recordings.has(key)) recordings.set(key, {});
      recordings.get(key)[type] = state;
    }
  }
  return recordings;
}

// auto: the automatic TS analysis status, or true when only known to be on.
export function seriesRecordingStatuses(item, tasks, auto = null, sourceMissing = false) {
  const available = item.current === true && recordedStatus(item) && recordedFileState(item) === 'normal' &&
    !item.deleted && !item.recordingPathMissing && !item.operatorResumePending && !sourceMissing;
  const statuses = recordedResultWarnings(item)
    .filter(value => !['deleted', 'recorded-unknown', 'path-unknown'].includes(value.key))
    .filter(value => value.key !== 'ts-drop-incomplete' || available)
    .map(value => value.key === 'ts-drop-incomplete' ? { ...value, kind: 'post-processing', tone: 'muted' } : value);
  if (!available) return statuses;

  const ts = tsAnalysisState(item, auto === true ? { enabled: true } : auto, tasks?.ts);
  if (ts.key === 'failed') statuses.push(warning('ts-analysis-error', ts.label, ts.description, 'processing-error'));
  else if (ts.key === 'stopped') statuses.push(warning('ts-analysis-stopped', ts.label, ts.description, 'post-processing', 'muted'));
  else if (ts.key === 'waiting' || ts.key === 'running') {
    statuses.push({ ...warning(`ts-${ts.key}`, ts.label, ts.description, 'post-processing', 'muted'), pending: true });
  }

  for (const [type, name] of Object.entries(postProcessingNames)) {
    if (type === 'ts' || !tasks?.[type]) continue;
    statuses.push({ ...warning(`${type}-${tasks[type]}`, `${name}${tasks[type] === 'running' ? '実行中' : '待ち'}`,
      null, 'post-processing', 'muted'), pending: true });
  }
  return statuses;
}

// warning: something about the recording itself; pending: only work still to come; muted: the rest.
// TS findings marked OK (end boundary or reviewed) read as OK, so they put no mark on the logo.
export function seriesRecordingIndicator(allStatuses) {
  const statuses = allStatuses.filter(status => !(status.key === 'saved-ts' && status.tone === 'muted'));
  if (statuses.some(status => status.kind !== 'post-processing')) return 'warning';
  if (statuses.length && statuses.every(status => status.pending)) return 'pending';
  return statuses.length ? 'muted' : null;
}

// The "attention" state: problems of the recording itself. Result kinds (missed,
// missing, deleted) have their own filter, and DROP/TS findings have theirs.
export function hasRecordedResultWarnings(item) {
  if (recordedFileState(item) === 'deleted') return false;
  return recordedResultWarnings(item).some(value =>
    !['saved-ts', 'drop', 'ts-cc', 'ts-tei', 'ts-scrambled', 'ts-sync', 'missed', 'file-missing'].includes(value.key));
}
