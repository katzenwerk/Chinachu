// ルール一覧の操作。右クリック直後は自動フォーカスしない（共通のメニュー部品の動き）。
import { createActionContextMenu } from './action-context-menu.js';

/** The actions for one rule row, in the shared item form. */
export function ruleActionItems(row) {
  const saved = Boolean(row?.uid);
  return [
    { action: 'edit', label: 'ルール編集', group: 'primary' },
    { action: 'toggle', label: row?.enabled ? '無効にする' : '有効にする', group: 'primary', disabled: !saved },
    { action: 'destination', label: '録画先を変更…', group: 'primary', disabled: !saved },
    { action: 'reserves', label: '予約一覧を表示', group: 'manage', disabled: !saved },
    { action: 'recorded', label: '録画実績を表示', group: 'manage', disabled: !saved },
    { action: 'duplicate', label: 'ルールを複製', group: 'other' },
    { action: 'delete', label: 'ルール削除…', group: 'danger', danger: true, disabled: !saved }
  ];
}

export function createRulesContextMenu({ onAction }) {
  const menu = createActionContextMenu({ label: 'ルールの操作', className: 'rules-context-menu', itemsFor: ruleActionItems, onAction });
  return { ...menu, open: (row, point) => row ? menu.open(row, point) : undefined };
}
