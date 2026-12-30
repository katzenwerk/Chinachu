// Names shown for post-processing work. The header task panel and the
// post-processing page read this one table, so a kind of work is called the
// same thing wherever it appears.
export const POSTPROCESS_TYPES = [
  ['match', '録画情報の反映'],
  ['ffprobe', '録画時間の取得'],
  ['thumbnail', 'サムネイル'],
  ['ts', 'TS解析'],
  ['folder-import', 'ファイル取り込み'],
  ['split', '分割'],
  ['rename', 'リネーム'],
  ['move', '移動']
];

export function postprocessTypeName(type) {
  return POSTPROCESS_TYPES.find(([key]) => key === type)?.[1] || type;
}

// The Operator-wide hold: running work finishes, nothing new starts.
export function postprocessHoldLabel(held) {
  return held ? '後処理を再開' : '後処理をすべて一時停止';
}
export const POSTPROCESS_HOLD_HINT = '実行中の処理は完了まで続け、新しい処理を始めません。再起動後も停止を保ちます。';
