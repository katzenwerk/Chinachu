// Gerbera の一覧用スクリプト。Chinachu が data/gerbera に書き出す（ここを直しても、WUI の起動で元に戻る）。
//   フォルダ：録画先の名前 → フォルダ → 動画（config.xml に足した別のフォルダは、そのフォルダの名前）
//   ライブ：地デジ・BS・CS → 局（data/gerbera/live の局ファイル。番組名は WUI が後から書く）
//   シリーズ：作品名 → 動画（data/dlna-table.tsv にある作品名・話数）
// 動画のあるところには、変換して再生する [トランスコード] も出す。

// 録画先：パスの先頭と、一覧に出す名前。長いパスを先に見る
const CHINACHU_ROOTS = __CHINACHU_ROOTS__;
// PS3 などで出ない文字と、代わりに出す文字（🈑 → [字]、ㇼ → リ）
const CHINACHU_MARKS = __CHINACHU_MARKS__;
function cShown(text) {
  var out = '';
  for (var i = 0; i < text.length; i++) {
    const start = i;
    var code = text.charCodeAt(i);
    if (code >= 0xD800 && code < 0xDC00) code = 0x10000 + (code - 0xD800) * 0x400 + (text.charCodeAt(++i) - 0xDC00);
    out += CHINACHU_MARKS[code] || text.substring(start, i + 1);
  }
  return out.replace(/フ\u309A/g, 'プ');
}
function cMeta(obj, key) { const v = obj.metaData[key]; return v && v[0] ? String(v[0]) : ''; }
function cBox(title, sortKey) {
  const b = { title: cShown(title), objectType: OBJECT_TYPE_CONTAINER, searchable: true, upnpclass: UPNP_CLASS_CONTAINER, metaData: {} };
  if (sortKey) b.sortKey = sortKey;
  return b;
}
// 放送そのままの TS は TS、ほかは映像の形式。TS に入った H.264 などは両方書く
function cKind(obj) {
  const ts = /\.(ts|m2ts|mts)$/i.test(obj.location), codec = obj.res['sec:vcodec'] || '';
  const name = { h264: 'H264', hevc: 'H265' }[codec] || codec.toUpperCase();
  if (ts) return !name || codec === 'mpeg2video' ? 'TS' : 'TS ' + name;
  return name || obj.location.substring(obj.location.lastIndexOf('.') + 1).toUpperCase();
}
// 表：場所 ファイル名（同じ名前がほかにないときだけ） サムネイル名 そろったら1 作品名 並び順 題名（同じ録画が複数の作品に入るときは、作品名からの3列をくり返す）
function importMetadata(meta, cont, rootPath, autoscanId, containerType) {
  // 局ファイルは一度読めば終わり。読み直すと番号が変わり、開いたままの一覧から再生できなくなる
  if (/\.chlive$/.test(meta.location)) return [meta.id];
  const name = meta.location.substring(meta.location.lastIndexOf('/') + 1);
  // found：表がそろっていて、もう読み直さなくてよい
  var line, found = false;
  while ((line = readln())) {
    if (line.indexOf(name) < 0) continue;
    const c = line.replace(/[\r\n]+$/, '').split('\t');
    // 外で移動された録画は場所が合わないので、名前で合わせる
    if (c[0] !== meta.location && c[1] !== name) continue;
    meta.metaData[M_COMPOSER] = [c[2]];
    if (c.length > 4) meta.metaData['upnp:seriesTitle'] = [c.slice(4).join('\t')];
    updateCdsObject(meta);
    found = c[3] === '1';
    break;
  }
  // 表にまだないか、サムネイルや作品名がこれから付く新しい録画は、次の見直しでもう一度読む
  if (!found && Date.now() / 1000 - meta.mtime < 86400) { meta.mtime = meta.mtime - 1; updateCdsObject(meta); }
  return [meta.id];
}
function importLive(obj, rootPath, service, type, name) {
  const group = { GR: ['地デジ', '1'], BS: ['BS', '2'], CS: ['CS', '3'], SKY: ['SKY', '4'] }[type] || [type, '5'];
  const path = [cBox('ライブ', '0'), cBox(group[0], group[1])];
  obj.upnpclass = 'object.item.videoItem'; obj.title = cShown(name); obj.sortKey = obj.location.substring(obj.location.lastIndexOf('/') + 1);
  obj.metaData[M_COMPOSER] = [service];
  obj.mimetype = 'video/x-chinachu-live';
  const live = addCdsObject(obj, addContainerTree(path), rootPath);
  obj.mimetype = 'video/x-chinachu-live-h264';
  return [live, addCdsObject(obj, addContainerTree(path.concat([cBox('[トランスコード]', '!')])), rootPath)];
}
function importChinachu(obj, cont, rootPath, autoscanId, containerType) {
  const channel = /\/\d+ (\d+) (\S+) ([^/]*)\.chlive$/.exec(obj.location);
  if (channel) return importLive(obj, rootPath, channel[1], channel[2], channel[3]);
  var root = CHINACHU_ROOTS.filter(function (r) { return obj.location.indexOf(r[0]) === 0; })[0];
  if (!root) {
    // 録画先でないフォルダ。config.xml に足した場所の名前で出す
    const top = String(rootPath).replace(/\/+$/, '');
    if (obj.location.indexOf(top + '/') !== 0) return [];
    root = [top + '/', top.substring(top.lastIndexOf('/') + 1)];
  }
  // 録画中のファイル。録画が終わって名前が変わると、次の見直しで出る
  if (/\/【録画中】[^/]*$/.test(obj.location)) return [];
  const result = [], mime = obj.mimetype, kind = cKind(obj);
  obj.upnpclass = 'object.item.videoItem';
  // 選ぶ前に種類が分かるよう、題名の先頭に印を付ける（並び順には入れない）
  function put(path, title, key) {
    obj.title = '[' + kind + '] ' + cShown(title); obj.sortKey = key;
    obj.mimetype = mime; result.push(addCdsObject(obj, addContainerTree(path), rootPath));
    obj.mimetype = 'video/x-chinachu-transcode';
    result.push(addCdsObject(obj, addContainerTree(path.concat([cBox('[トランスコード]', '!')])), rootPath));
  }
  const parts = obj.location.substring(root[0].length).split('/'), file = parts.pop();
  put([cBox('フォルダ', '1'), cBox(root[1])].concat(parts.map(function (n) { return cBox(n); })), file, file);
  const s = cMeta(obj, 'upnp:seriesTitle').split('\t');
  for (var i = 0; i + 2 < s.length; i += 3) put([cBox('シリーズ', '2'), cBox(s[i])], s[i + 2], s[i + 1]);
  return result;
}
function importNothing() { return []; }
