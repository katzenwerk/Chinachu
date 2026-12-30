'use strict';

// File checks for single-record maintenance and automatic post-processing.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./reservation-store');
const resolver = require('./match-detail-resolver');
const health = require('./storage-health');
const savedTs = require('./saved-ts-analysis');
const historyCsv = require('./recording-history-csv');
const { notifyAnalysis } = require('./external-notification');

function fail(message, code = 'maintenance_conflict') {
  const error = new Error(message);
  error.publicMessage = message;
  error.code = code;
  error.statusCode = code === 'invalid_request' ? 400 : 409;
  throw error;
}
const errorText = error => error.publicMessage || error.message;
function within(root, value) {
  const rel = path.relative(root, value);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function fingerprint(stat, filename) {
  return { path: filename, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}
function sameFile(a, b) {
  return !!a && !!b && ['path', 'dev', 'ino', 'size', 'mtimeMs'].every(key => a[key] === b[key]);
}
// readRecorded returns the recorded rows the caller holds, or null when the file differs from them.
// They are only looked at: what is changed and written back is always read again under the lock.
function createFiles(root, config, { readRecorded = () => null } = {}) {
  root = path.resolve(root);
  const recordedFile = path.join(root, 'data/recorded.json');
  const matchFile = path.join(root, 'data/match.json');
  const recordingFile = path.join(root, 'data/recording.json');
  // This resolver is private to server-loaded ledger/config values. User-entered
  // candidates still go straight to file(), which requires an absolute path.
  function ledgerPath(value) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) fail('台帳の保存パスが不正です。');
    return path.resolve(root, value);
  }
  function readLedgers(held) {
    try {
      return { recorded: held || store.readArray(recordedFile), match: store.readArray(matchFile),
        recording: store.readArray(recordingFile) };
    } catch (_) { fail('録画・台帳データを読み取れません。形式・読み取り権限を確認してください。', 'ledger_read_failed'); }
  }
  function target(id, snapshot, { lookup, includeIdentity = true } = {}) {
    if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') fail('録画IDが不正です。', 'invalid_request');
    const { recorded, match: matches, recording } = snapshot || readLedgers(readRecorded());
    const { program, recordedEntry, linked: linkedEntries, key: canonicalKey } =
      resolver.findRecordedProgram(id, matches, recorded, lookup);
    if (!program) fail('対象録画を一意に特定できません。');
    if (program._recordedDeleted) fail('削除済みの録画は確認・捜索・復帰できません。', 'recorded_deleted');
    if (String(program.id) !== id) fail('別名IDから対象録画を確定できません。録画IDを指定してください。');
    const key = canonicalKey || program._matchKey;
    if (linkedEntries.some(({ normalized }) => normalized.recording?.recordedId && normalized.recording.recordedId !== id)) {
      fail('別の録画IDと台帳の対応が競合しています。');
    }
    const finishedAt = Number(program.operatorRecordingEnd) || Number(program.end);
    if (program.operatorResumePending || program.pid || !program.recorded || !finishedAt || finishedAt > Date.now() ||
        recording.some(item => String(item.id) === id || typeof item.recorded === 'string' && item.recorded.trim() &&
          ledgerPath(item.recorded) === ledgerPath(program.recorded))) {
      fail('録画中・再開待ち、または終了済みと確認できない対象です。');
    }
    const fileMissing = linkedEntries.length === 1 ? linkedEntries[0].normalized.fileMissing : null;
    const registeredPath = ledgerPath(program.recorded);
    const linked = linkedEntries.map(({ row }) => row);
    return { id, program, key, recorded, matches, recordedEntry, linked, linkedEntries, fileMissing, registeredPath, historical: false,
      identity: includeIdentity ? JSON.stringify([id, key, program.recorded, program.start, program.end,
        linked.map(entry => JSON.stringify(entry))]) : undefined };
  }
  function roots() {
    const configured = [{ path: config.recordedDir }, ...(Array.isArray(config.recordedDirs) ? config.recordedDirs : [])]
      .filter(destination => destination && typeof destination.path === 'string' && destination.path.trim());
    const absolute = value => typeof value === 'string' && value.trim() ? ledgerPath(value) : value;
    const resolvedConfig = { ...config, recordedDir: absolute(config.recordedDir),
      recordedDirs: Array.isArray(config.recordedDirs) ? config.recordedDirs.map(destination =>
        destination && typeof destination === 'object' ? { ...destination, path: absolute(destination.path) } : destination) : config.recordedDirs };
    return health.getDestinations(resolvedConfig).map(destination => ({ ...destination,
      // Keep the existing configuredPath contract used when a repair is explicitly approved.
      configuredPath: configured.find(item => ledgerPath(item.path) === destination.path)?.path || destination.configuredPath }));
  }
  function checkedRoot(filename) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) fail('サーバー上の絶対パスを指定してください。', 'invalid_request');
    const absolute = path.resolve(filename);
    const destination = roots().filter(item => within(item.path, absolute)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!destination) fail('登録済み録画先の配下ではありません。');
    const inspection = health.inspectDestination(destination, { checkCapacity: false });
    if (inspection.status !== 'ok') fail('録画先を安全に確認できません: ' + inspection.status + ' / ' + (inspection.detail || ''));
    return { destination, inspection, absolute };
  }
  async function resolvedPath(filename) {
    const checked = checkedRoot(filename);
    const base = checked.destination.path;
    let current = base;
    // Root aliases are resolved by storage-health; links below that root are rejected.
    for (const segment of path.relative(base, checked.absolute).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      const stat = await fs.promises.lstat(current);
      if (stat.isSymbolicLink()) fail('録画先内のシンボリックリンクは指定できません。');
    }
    const real = await fs.promises.realpath(checked.absolute);
    if (!within(checked.inspection.resolvedPath, real)) fail('実体が録画先の範囲外です。');
    const stat = await fs.promises.stat(real);
    if (checked.inspection.filesystemId && health.linuxDeviceId(stat.dev) !== checked.inspection.filesystemId) fail('ファイルが確認済み録画先と別のファイルシステムにあります。');
    return { checked, real, stat };
  }
  async function file(filename, { mp4 = false } = {}) {
    const { checked, real, stat } = await resolvedPath(filename);
    if (!stat.isFile() || stat.size <= 0 || !(mp4 ? /\.mp4$/i : /\.(ts|m2ts)$/i).test(real)) {
      fail(mp4 ? '空でない通常のMP4ファイルを指定してください。' : '空でない通常のTSファイルを指定してください。');
    }
    await fs.promises.access(real, fs.constants.R_OK);
    return { ...checked, real, fingerprint: fingerprint(stat, real), size: stat.size, linkCount: stat.nlink,
      ...(mp4 && stat.birthtimeMs > 0 ? { createdAt: stat.birthtimeMs } : {}) };
  }
  async function directory(filename) {
    const { checked, real, stat } = await resolvedPath(filename);
    if (!stat.isDirectory()) fail('録画フォルダを指定してください。');
    return { ...checked, real, dev: stat.dev, ino: stat.ino };
  }
  async function inspect(t, { saveMissing = false, beforeCommit } = {}) {
    let before;
    try { before = checkedRoot(ledgerPath(t.program.recorded)); }
    catch (error) { return { state: 'failed', checkedAt: Date.now(), message: errorText(error) }; }
    try { return { state: 'present', checkedAt: Date.now(), ...(await file(ledgerPath(t.program.recorded))) }; }
    catch (error) {
      // ENOENT below a healthy, verified root is absence. Mount/I/O/permission failures are not.
      if (error.code === 'ENOENT') {
        try {
          const after = checkedRoot(ledgerPath(t.program.recorded));
          if (before.inspection.mountFingerprint !== after.inspection.mountFingerprint || before.inspection.rootIdentity !== after.inspection.rootIdentity) fail('確認中に録画先のマウントが変わりました。');
          const checkedAt = Date.now();
          if (saveMissing) {
            if (beforeCommit) await beforeCommit();
            const current = checkedRoot(ledgerPath(t.program.recorded));
            if (after.inspection.mountFingerprint !== current.inspection.mountFingerprint || after.inspection.rootIdentity !== current.inspection.rootIdentity) fail('保存前に録画先のマウントが変わりました。');
            await store.withLockAsync(recordedFile, () => store.withLockAsync(matchFile, () => {
              const latest = readLedgers();
              markMissing([t], latest, checkedAt, error => { throw error; });
              store.writeArrayAtomic(matchFile, latest.match);
            }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
          }
          return { state: 'missing', checkedAt, message: '登録パスにファイルがありません。' };
        } catch (cause) { return { state: 'failed', checkedAt: Date.now(), message: errorText(cause) }; }
      }
      return { state: 'failed', checkedAt: Date.now(), message: error.publicMessage || error.message };
    }
  }
  // Notes the absence of each target in the match rows given, leaving out what onError accepts.
  function markMissing(targets, ledgers, checkedAt, onError) {
    const lookup = resolver.createRecordedLookup(ledgers.recorded, ledgers.match);
    const tally = values => values.reduce((counts, value) => counts.set(value, (counts.get(value) || 0) + 1), new Map());
    const ids = tally(ledgers.recorded.map(item => String(item?.id)));
    const paths = tally(ledgers.recorded.filter(item => item?.recorded).map(item => ledgerPath(item.recorded)));
    const keys = tally(ledgers.match.map(item => resolver.normalizeMatchEntry(item).key));
    return targets.filter(t => {
      try {
        const latest = target(t.id, ledgers, { lookup });
        if (latest.identity !== t.identity) fail('録画ID・パス・台帳が変更されています。状態確認をやり直してください。');
        if (ids.get(t.id) !== 1 || latest.linked.length !== 1 || latest.linked[0].schemaVersion !== 2 || !latest.key) {
          fail('matchの対象を一意に特定できないため不在を保存しません。');
        }
        if (paths.get(t.registeredPath) !== 1) fail('他の録画にも同じ保存パスが登録されています。');
        const row = latest.linked[0], n = resolver.normalizeMatchEntry(row);
        if (n.key !== latest.key || (n.recording || n.fileMissing)?.recordedId !== t.id || keys.get(latest.key) !== 1) {
          fail('録画ID・番組キーの対応が一意ではありません。');
        }
        row.fileMissing = { recordedId: t.id, checkedAt };
        return true;
      } catch (error) { onError(error); return false; }
    });
  }
  // Notes recordings found absent, all in one write. Each file is looked for once more
  // below a healthy root. Returns the IDs saved.
  async function saveMissing(targets) {
    const absent = [];
    for (const t of targets) {
      try { await file(t.registeredPath); }
      catch (error) { if (error.code === 'ENOENT') absent.push(t); }
    }
    if (!absent.length) return [];
    return store.withLockAsync(recordedFile, () => store.withLockAsync(matchFile, () => {
      const ledgers = readLedgers();
      const saved = markMissing(absent, ledgers, Date.now(), () => {});
      if (saved.length) store.writeArrayAtomic(matchFile, ledgers.match);
      return saved.map(t => t.id);
    }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
  }
  function assertTarget(t, snapshot) {
    const latest = target(t.id, snapshot);
    if (latest.identity !== t.identity) fail('録画ID・パス・台帳が変更されています。状態確認をやり直してください。');
    return latest;
  }
  async function assertFile(t, f) {
    assertTarget(t);
    const latest = await file(ledgerPath(t.program.recorded));
    if (!sameFile(f.fingerprint, latest.fingerprint)) fail('確認後に録画ファイルが変更されています。');
    return latest;
  }
  async function save(t, fields) {
    return store.withLockAsync(recordedFile, () => store.withLockAsync(matchFile, () => {
      const latest = assertTarget(t, readLedgers());
      const updates = typeof fields === 'function' ? fields(latest) : fields;
      if (updates === null) return latest;
      const originals = { recorded: JSON.parse(JSON.stringify(latest.recorded)), matches: JSON.parse(JSON.stringify(latest.matches)) };
      const entry = latest.recorded.find(item => String(item.id) === t.id);
      if (entry) Object.assign(entry, updates);
      for (const row of latest.linked) {
        // Supplemental analysis is retained; match recording locations are not.
        if (row.schemaVersion === 2) {
          Object.assign(row, updates);
        } else {
          const container = row.recordingResult || row.recorded || row.program;
          if (!container || typeof container !== 'object') fail('履歴の保存形式を安全に更新できません。');
          Object.assign(container, updates);
        }
      }
      if (!entry && !latest.linked.length) fail('結果の保存先がありません。');
      try {
        if (entry) store.writeArrayAtomic(recordedFile, latest.recorded);
        if (latest.linked.length) store.writeArrayAtomic(matchFile, latest.matches.map(resolver.withoutRecordingPaths));
      } catch (error) {
        // Same two-ledger rollback contract as Cleaner; never replace invalid JSON with defaults.
        try {
          if (entry) store.writeArrayAtomic(recordedFile, originals.recorded);
          if (latest.linked.length) store.writeArrayAtomic(matchFile, originals.matches);
        } catch (rollback) { error.message += '; ledger rollback failed: ' + rollback.message; }
        throw error;
      }
      return target(t.id);
    }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
  }
  async function saveAnalysis(t, analysis, external = false, source = null) {
    const normalized = { ...analysis, result: savedTs.normalizeResult(analysis.result) };
    // Check the file before acquiring ledger locks. HDD/mount waits must not
    // hold the recording ledgers; save() rechecks ledger identity under locks.
    if (external) await assertFile(t, source);
    let status = 'registered';
    let previousResult;
    const latest = await save(t, current => {
      const recordedRow = current.recorded.find(row => String(row.id) === current.id && row.recorded === current.program.recorded);
      const rows = [recordedRow, current.program, ...current.linked.flatMap(row => [row, row.recordingResult, row.program, row.recorded])].filter(Boolean);
      if (external) {
        registrationTarget(current);
        if (rows.some(row => savedTs.completed(row.savedTsAnalysis?.result))) {
          status = 'unchanged';
          return null; // Existing completed results always win, including retries.
        }
      }
      const previous = rows.find(row => Object.prototype.hasOwnProperty.call(row, 'savedTsAnalysis'))?.savedTsAnalysis;
      previousResult = previous?.lastAttempt ? { status: previous.lastAttempt.status, completed: false, error: previous.lastAttempt.reason } : previous?.result;
      return { savedTsAnalysis: normalized.result.completed || !previous?.result?.completed ? normalized :
        { ...previous, lastAttempt: { checkedAt: normalized.checkedAt, status: normalized.result.status,
          reason: normalized.result.stopReason || normalized.result.error } } };
    });
    if (status !== 'unchanged') {
      notifyAnalysis(root, latest.program, normalized.result, previousResult);
      if (normalized.result.completed) void historyCsv.refreshAnalysis(root, config, latest.program);
    }
    return { target: latest, status };
  }
  // Automatic TS analysis is keyed only by the recorded ledger. Match is not an
  // eligibility condition and is never updated here.
  async function saveAutoAnalysis(program, analysis) {
    const normalized = { ...analysis, result: savedTs.normalizeResult(analysis.result) };
    const saved = await store.withLockAsync(recordedFile, () => {
      const rows = store.readArray(recordedFile);
      const current = rows.find(row => row && String(row.id) === String(program.id) &&
        row.recorded === program.recorded && Number(row.start) === Number(program.start) &&
        Number(row.operatorRecordingStart || 0) === Number(program.operatorRecordingStart || 0));
      if (!current || current.operatorResumePending === true) return false;
      if (savedTs.completed(current.savedTsAnalysis?.result) || current.savedTsAnalysis?.result?.status === 'ERROR') return false;
      current.savedTsAnalysis = normalized;
      store.writeArrayAtomic(recordedFile, rows);
      notifyAnalysis(root, current, normalized.result);
      return true;
    }, { timeoutMs: 2000 });
    if (saved && normalized.result.completed) void historyCsv.refreshAnalysis(root, config, program);
    return saved;
  }
  function registrationTarget(t) {
    if (t.fileMissing) fail('行方不明の録画には登録できません。');
    if (t.linked.length !== 1 || t.recorded.filter(item => String(item.id) === t.id).length !== 1) fail('対象録画を一意に特定できません。');
    const row = t.linked[0], n = resolver.normalizeMatchEntry(row);
    if (row.schemaVersion !== 2 || !['RECORDED', 'RECORDED_UNTRACKED'].includes(n.status) ||
        n.recording?.recordedId !== t.id || !n.key || n.key !== t.key) {
      fail('対応するmatch v2録画ID・番組キーを確定できません。');
    }
    const registered = ledgerPath(t.program.recorded);
    if (t.recorded.some(item => String(item.id) !== t.id && item.recorded && ledgerPath(item.recorded) === registered) ||
        t.matches.some(other => other !== row && resolver.normalizeMatchEntry(other).key === t.key)) {
      fail('同じ録画パスまたは番組キーに別の履歴が対応しています。');
    }
  }
  async function registerAnalysis(id, input) {
    const analysis = savedTs.externalAnalysis(input);
    const t = target(id);
    registrationTarget(t);
    const registered = ledgerPath(t.registeredPath);
    if (analysis.file.path !== registered) fail('解析対象とrecordedの登録パスが一致しません。');
    const source = await file(registered);
    for (const key of ['size', 'dev', 'ino', 'mtimeMs']) {
      if (analysis.file[key] !== undefined && analysis.file[key] !== source.fingerprint[key]) fail('解析時のファイル情報と現在の対象が一致しません。');
    }
    // Missing historical identity fields stay missing. Do not turn a current
    // stat into a claimed analysis-time fingerprint or invent an analysis date.
    analysis.registeredPath = t.registeredPath;
    const outcome = await saveAnalysis(t, analysis, true, source);
    return { status: outcome.status, id, reason: outcome.status === 'unchanged' ? 'completed-result-exists' : undefined };
  }
  function claimedByOther(t, candidate) {
    const aliases = value => {
      if (typeof value !== 'string' || !value.trim()) return '';
      const absolute = ledgerPath(value);
      const r = roots().find(item => within(item.path, absolute));
      return r && r.path === candidate.destination.path ? path.join(candidate.inspection.resolvedPath, path.relative(r.path, absolute)) : absolute;
    };
    const conflicting = value => aliases(value) === candidate.real || typeof value === 'string' && path.basename(value) === path.basename(candidate.real);
    return t.recorded.some(item => String(item.id) !== t.id && conflicting(item.recorded));
  }
  function correspondence(t, candidate) {
    const name = path.basename(candidate.real);
    const original = path.basename(t.program.recorded);
    const previous = t.program.savedTsAnalysis?.file;
    if (candidate.absolute === t.registeredPath && t.key && t.linked.length === 1 &&
        t.recorded.filter(item => String(item.id) === t.id).length === 1) {
      const entry = t.linked[0];
      const normalized = resolver.normalizeMatchEntry(entry);
      if (normalized.key === t.key && (normalized.recording || normalized.fileMissing)?.recordedId === t.id &&
          !t.matches.some(other => other !== entry && resolver.normalizeMatchEntry(other).key === t.key)) {
        return 'recorded台帳の登録パス・録画ID・番組キーが一致';
      }
    }
    if (previous && previous.size === candidate.size && name === original) return '元のファイル名と保存済み解析のサイズが一致';
    const date = new Date(Number(t.program.start));
    const pad = n => String(n).padStart(2, '0');
    const day = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
    const time = pad(date.getHours()) + pad(date.getMinutes());
    const sid = String(t.program.channel?.sid || '');
    const idInName = name.split(/[^A-Za-z0-9._-]+/).includes(t.id);
    if (name === original && name.includes(day) && name.includes(time) && sid && name.includes(sid)) return '元のファイル名・放送開始日時・サービスIDが一致';
    if (idInName && name.includes(day) && name.includes(time)) return 'ファイル名内の録画ID・放送開始日時が一致';
    fail('対応関係を確定できません。同名だけでは反映しません。録画ID・日時・サービスIDまたは保存済みサイズとの照合が必要です。');
  }
  async function verify(t, filename) {
    assertTarget(t);
    const candidate = await file(filename);
    if (candidate.linkCount > 1) fail('ハードリンクがあるため、別履歴との重複参照を安全に除外できません。');
    if (claimedByOther(t, candidate)) fail('別履歴に同じパスまたはファイル名の参照があり、対応関係を確定できません。');
    const evidence = correspondence(t, candidate);
    const token = crypto.randomBytes(24).toString('hex');
    const ticket = { token, identity: t.identity, candidate, evidence, expiresAt: Date.now() + 5 * 60 * 1000 };
    return { token, path: candidate.absolute, oldPath: t.program.recorded, size: candidate.size, evidence, expiresAt: ticket.expiresAt, _ticket: ticket };
  }
  async function apply(t, ticket, beforeCommit) {
    if (!ticket || ticket.expiresAt < Date.now() || ticket.identity !== t.identity) fail('候補の確認期限が切れたか、録画履歴が変わりました。再確認してください。');
    const candidate = await file(ticket.candidate.absolute);
    if (!sameFile(candidate.fingerprint, ticket.candidate.fingerprint)) fail('確認後に候補ファイルが変更されています。');
    if (claimedByOther(assertTarget(t), candidate)) fail('候補が別の履歴に関連付けられています。');
    correspondence(t, candidate);
    const newPath = candidate.absolute;
    const samePath = ledgerPath(t.program.recorded) === newPath;
    const dir = candidate.destination;
    if (beforeCommit) await beforeCommit();
    // Path and supplemental-file results are saved in one locked transaction.
    const latest = await store.withLockAsync(recordedFile, () => store.withLockAsync(matchFile, () => {
      const current = assertTarget(t, readLedgers());
      // Disk verification above is outside ledger locks: a slow data disk must
      // not hold up recording finalization. Re-read ledger identity under both locks.
      if (candidate.linkCount > 1 || claimedByOther(current, candidate)) fail('反映直前に別の参照・候補の競合が検出されました。');
      const oldRecorded = JSON.parse(JSON.stringify(current.recorded));
      const oldMatches = JSON.parse(JSON.stringify(current.matches));
      const entry = current.recorded.find(item => String(item.id) === t.id);
      if (!entry) fail('recorded台帳に対象がないため復元できません。');
      const fields = { recorded: newPath, recordedDirId: dir.id, recordedDir: dir.configuredPath,
        ...(samePath ? {} : { savedTsAnalysis: null, recordedDurationSeconds: null, recordedBroadcastTime: null }) };
      Object.assign(entry, fields); delete entry.fileMissing;
      if (Object.hasOwn(entry, 'path')) entry.path = newPath;
      for (const row of current.linked) {
        delete row.fileMissing;
        if (row.schemaVersion === 2) row.recording = { recordedId: t.id };
        if (!samePath) Object.assign(row, { savedTsAnalysis: null, recordedDurationSeconds: null, recordedBroadcastTime: null });
      }
      try {
        store.writeArrayAtomic(recordedFile, current.recorded);
        if (current.linked.length) store.writeArrayAtomic(matchFile, current.matches.map(resolver.withoutRecordingPaths));
      } catch (error) {
        try { store.writeArrayAtomic(recordedFile, oldRecorded); store.writeArrayAtomic(matchFile, oldMatches); }
        catch (rollback) { error.message += '; rollback failed: ' + rollback.message; }
        throw error;
      }
      return target(t.id);
    }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
    return latest;
  }
  async function search(t, selectedIds, check, beforeCommit) {
    const selected = roots().filter(r => !selectedIds?.length || selectedIds.includes(r.id || 'default'));
    if (!selected.length) fail('捜索先を選択してください。');
    const candidates = [];
    const failures = [];
    const observedRoots = [];
    let visited = 0, excluded = false;
    const name = path.basename(t.program.recorded);
    for (const root of selected) {
      try {
        check();
        assertTarget(t);
        const inspection = health.inspectDestination(root, { checkCapacity: false });
        if (inspection.status !== 'ok') fail('録画先の確認失敗: ' + root.name + ' / ' + inspection.status);
        observedRoots.push({ root, inspection });
        const dirs = [root.path];
        while (dirs.length) {
          check();
          assertTarget(t);
          const dir = dirs.pop();
          const dirStat = await fs.promises.lstat(dir);
          if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) fail('捜索中にディレクトリの種類が変わりました。');
          const realDir = await fs.promises.realpath(dir);
          if (!within(inspection.resolvedPath, realDir) || inspection.filesystemId && health.linuxDeviceId(dirStat.dev) !== inspection.filesystemId) fail('捜索先に録画先範囲外のディレクトリがあります。');
          const entries = await fs.promises.readdir(dir, { withFileTypes: true });
          for (const item of entries) {
            check();
            if (++visited > 100000) fail('捜索上限に達しました。録画先を絞って再実行してください。');
            if (item.isSymbolicLink()) { excluded = true; continue; }
            const filename = path.join(dir, item.name);
            if (item.isDirectory()) dirs.push(filename);
            else if (item.isFile() && item.name === name) {
              try { candidates.push(await verify(t, filename)); }
              catch (error) { candidates.push({ path: filename, rejected: true, message: error.publicMessage || error.message }); }
              if (candidates.length >= 20) fail('候補が20件に達しました。捜索先を絞ってください。');
            }
          }
        }
      } catch (error) { failures.push(error.publicMessage || error.message); }
    }
    const complete = failures.length === 0;
    const allRoots = roots();
    const fullScope = selected.length === allRoots.length && allRoots.every(root => selected.some(item => item.path === root.path)) &&
      selected.some(root => within(root.path, ledgerPath(t.program.recorded))) && !excluded;
    let persisted = false;
    if (complete && fullScope && !candidates.length) {
      check();
      for (const observed of observedRoots) {
        check();
        const current = health.inspectDestination(observed.root, { checkCapacity: false });
        if (current.status !== 'ok' || current.mountFingerprint !== observed.inspection.mountFingerprint || current.rootIdentity !== observed.inspection.rootIdentity) fail('捜索中に録画先のマウント状態が変わりました。不在を保存しません。');
      }
      const currentFile = await inspect(t);
      if (currentFile.state !== 'missing') fail(currentFile.message || '登録パスの不在を確定できません。再捜索してください。');
      if (beforeCommit) await beforeCommit();
      await store.withLockAsync(recordedFile, () => store.withLockAsync(matchFile, () => {
        const latest = assertTarget(t, readLedgers());
        if (latest.linked.length !== 1 || latest.linked[0].schemaVersion !== 2 || !latest.key) fail('matchの対象を一意に特定できないため不在を保存しません。');
        if (latest.recorded.some(item => String(item.id) !== t.id && item.recorded &&
            ledgerPath(item.recorded) === ledgerPath(t.program.recorded))) fail('他の録画にも同じ保存パスが登録されています。');
        const row = latest.linked[0], n = resolver.normalizeMatchEntry(row);
        if (n.key !== latest.key || (n.recording || n.fileMissing)?.recordedId !== t.id ||
            latest.matches.some(other => other !== row && resolver.normalizeMatchEntry(other).key === latest.key)) {
          fail('録画ID・番組キーの対応が一意ではありません。');
        }
        row.fileMissing = { recordedId: t.id, checkedAt: Date.now() };
        store.writeArrayAtomic(matchFile, latest.matches.map(resolver.withoutRecordingPaths)); persisted = true;
      }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
    }
    return { candidates, failures, complete, fullScope, persisted, visited };

  }
  return { target, roots, checkedRoot, file, directory, inspect, saveMissing, assertTarget, assertFile, save, saveAnalysis, saveAutoAnalysis, registerAnalysis, verify, apply, search };
}
module.exports = { createFiles, sameFile, fail };
