#!/bin/bash
# Nave's checksum/cache functions are reused without patching Nave.
nave_script="$1" version="$2" mode="$3" action="$4"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
_TESTING_NAVE_NO_MAIN=1 . "$nave_script" || exit 1
unset _TESTING_NAVE_NO_MAIN
mkdir -p -- "$NAVE_ROOT" "$NAVE_SRC" || exit 1
if [ "$action" = download ]; then
  platform=$(osarch) || { echo "この環境向けの公式 Node.js バイナリがありません。" >&2; exit 1; }
  get "v$version/node-v$version-$platform.tar.gz" -#Lf
  exit $?
fi
if [ "$mode" = --allow-source-build ]; then
  echo '公式バイナリを利用できない場合は、指定に従いソースからビルドします（1 ジョブ）。' >&2
  bash "$nave_script" install "$version"
  exit $?
fi
[ -z "$mode" ] || { echo '不明な Node.js インストールオプションです。' >&2; exit 1; }
archive=$(bash "$0" "$nave_script" "$version" '' download) || {
  echo "Node.js v$version の公式バイナリの取得またはチェックサムの確認に失敗しました。再取得するか、ソースからのビルドを許可する場合は --allow-source-build を指定してください。" >&2
  exit 1
}
target="$NAVE_ROOT/$version"
mkdir -p -- "$target" || exit 1
tar xzf "$archive" -C "$target" --strip-components 1 || {
  echo 'Node.js の公式アーカイブを展開できませんでした。アーカイブを確認して再実行してください。' >&2
  exit 1
}
