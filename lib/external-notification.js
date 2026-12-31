'use strict';

const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./wui-config');
const reservationStore = require('./reservation-store');
const notification = require('./notification');
const { formatStorageGB } = require('../next-web/services/storage-thresholds');
const { tailBoundaryOnly } = require('../next-web/services/ts-analysis-review');
let commandTransport = null;

const EVENTS = Object.freeze({ conflict: '予約競合の可能性', failure: '録画失敗', abort: '録画中止', autoSkip: '自動スキップ',
  storageWarning: 'ストレージ容量低下', storage: 'ストレージ容量不足', destination: '録画先の異常', disk: 'ディスクの異常', analysis: 'TS解析異常・DROP疑い', start: '録画開始', complete: '録画完了' });
const DEFAULT_EVENTS = Object.fromEntries(Object.keys(EVENTS).map(key => [key, !['start', 'complete'].includes(key)]));
const FIELDS = { command: ['command'], slack: ['webhook'], pushover: ['token', 'user'], mail: ['host', 'port', 'encryption', 'username', 'password', 'from', 'to'] };
const SECRETS = { command: [], slack: ['webhook'], pushover: ['token', 'user'], mail: ['password'] };
const TIMEOUT = 10000;

function invalid() { const error = new Error('通知設定の入力を確認してください。'); error.statusCode = 400; throw error; }
function fileFor(root) { return path.join(root, 'data', 'external-notification.json'); }
function read(root) {
  try {
    const file = fileFor(root);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('Notification settings must be private');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !value.routes || typeof value.routes !== 'object' || Array.isArray(value.routes) ||
        !value.events || typeof value.events !== 'object' || Array.isArray(value.events)) throw new Error('Invalid notification settings');
    if (value.commandManaged !== undefined && typeof value.commandManaged !== 'boolean') throw new Error('Invalid command ownership');
    for (const [name, route] of Object.entries(value.routes)) {
      if (!Object.hasOwn(FIELDS, name) || !route || typeof route.enabled !== 'boolean') throw new Error('Invalid notification route');
      try { validate(name, route); } catch (error) { error.route = name; throw error; }
    }
    for (const [name, enabled] of Object.entries(value.events)) {
      if (!Object.hasOwn(DEFAULT_EVENTS, name) || typeof enabled !== 'boolean') throw new Error('Invalid notification event');
    }
    return { ...value, events: { ...DEFAULT_EVENTS, ...value.events } };
  } catch (error) {
    if (error.code === 'ENOENT') return { routes: {}, events: { ...DEFAULT_EVENTS } };
    throw error;
  }
}
function publicSettings(value) {
  const routes = {};
  for (const name of Object.keys(FIELDS)) {
    const route = value.routes[name];
    routes[name] = { configured: !!route, enabled: !!route?.enabled };
    if (route) for (const key of FIELDS[name]) if (!SECRETS[name].includes(key)) routes[name][key] = route[key];
  }
  return { routes, events: { ...DEFAULT_EVENTS, ...value.events }, commandManaged: value.commandManaged === true || !!value.routes.command };
}
function validate(name, route) {
  if (name === 'command') {
    if (!notification.normalizeCommand(route.command)) invalid();
    return;
  }
  for (const key of FIELDS[name]) if (typeof route[key] !== 'string' || !route[key].trim() || route[key].length > 2048 || /[\r\n\0]/.test(route[key])) invalid();
  if (name === 'slack') {
    let url;
    try { url = new URL(route.webhook); } catch (_) { invalid(); }
    if (url.protocol !== 'https:' || !['hooks.slack.com', 'hooks.slack-gov.com'].includes(url.hostname) ||
        !url.pathname.startsWith('/services/') || url.username || url.password || url.port || url.search || url.hash) invalid();
  }
  if (name === 'mail') {
    const port = Number(route.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !['starttls', 'tls'].includes(route.encryption) ||
        port === 587 && route.encryption !== 'starttls' || port === 465 && route.encryption !== 'tls') invalid();
    if (!/^[^\s<>@]+@[^\s<>@]+$/.test(route.from) || !/^[^\s<>@]+@[^\s<>@]+$/.test(route.to) || /[\s/:]/.test(route.host)) invalid();
  }
}
function applyPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) invalid();
  if (patch.events !== undefined) {
    if (!patch.events || typeof patch.events !== 'object' || Array.isArray(patch.events)) invalid();
    for (const [key, value] of Object.entries(patch.events)) {
      if (!Object.hasOwn(DEFAULT_EVENTS, key) || typeof value !== 'boolean') invalid();
      current.events[key] = value;
    }
  }
  if (patch.route !== undefined) {
    const name = patch.route;
    if (!Object.hasOwn(FIELDS, name)) invalid();
    if (name === 'command') current.commandManaged = true;
    if (patch.remove === true) delete current.routes[name];
    else {
      const previous = current.routes[name];
      const route = { ...(previous || {}), enabled: previous?.enabled === true };
      if (patch.values !== undefined) {
        if (!patch.values || typeof patch.values !== 'object' || Array.isArray(patch.values)) invalid();
        for (const key of FIELDS[name]) {
          if (patch.values[key] === undefined || SECRETS[name].includes(key) && patch.values[key] === '') continue;
          route[key] = patch.values[key];
        }
      }
      if (patch.enabled !== undefined) {
        if (!previous || typeof patch.enabled !== 'boolean') invalid();
        route.enabled = patch.enabled;
      }
      validate(name, route);
      current.routes[name] = route;
    }
  }
}
function update(root, patch, commit) {
  const file = fileFor(root);
  const lock = reservationStore.acquire(file);
  try {
    const current = read(root);
    const previous = JSON.parse(JSON.stringify(current));
    const existed = fs.existsSync(file);
    if (patch?.settings !== undefined) {
      const settings = patch.settings;
      if (!settings || !settings.routes || !settings.events) invalid();
      applyPatch(current, { events: settings.events });
      for (const name of Object.keys(FIELDS)) {
        const route = settings.routes[name];
        // Older clients do not know the command route. An untouched empty route
        // must not claim ownership of a still-active legacy configuration.
        if (name === 'command' && !route) continue;
        if (!route || typeof route.configured !== 'boolean' || typeof route.enabled !== 'boolean') invalid();
        if (name === 'command' && !route.configured && !current.commandManaged && !current.routes.command) continue;
        if (!route.configured) applyPatch(current, { route: name, remove: true });
        else {
          applyPatch(current, { route: name, values: route });
          applyPatch(current, { route: name, enabled: route.enabled });
        }
      }
    } else applyPatch(current, patch);
    writeAtomic(file, current);
    try { if (commit) commit(); }
    catch (error) {
      if (existed) writeAtomic(file, previous); else fs.unlinkSync(file);
      throw error;
    }
    return publicSettings(current);
  } finally { lock.release(); }
}
function saveSettings(root, settings, commit) { return update(root, { settings }, commit); }
const JST_FORMATTER = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const time = value => Number.isFinite(value) && value > 0 ? JST_FORMATTER.format(value) + ' JST' : '不明';
function message(event, program, detail, timestamp = Date.now(), heading = null) {
  const missed = event === 'failure' && program?.status === 'MISSED';
  const title = 'Chinachu thorn — ' + (heading || (missed ? '未録画を検出しました' : EVENTS[event] || 'テスト通知'));
  const channel = program?.channel;
  return { title, text: [title, (missed ? '検出日時: ' : '通知日時: ') + time(timestamp),
    (program?.fullTitle || program?.title) && '番組: ' + (program.fullTitle || program.title),
    program && 'チャンネル: ' + (channel?.name || (channel?.id ? 'ID: ' + channel.id : '不明')),
    program && '放送予定: ' + time(program.start) + ' ～ ' + time(program.end), detail].filter(Boolean).join('\n') };
}
async function deliver(name, route, payload, dependencies = {}) {
  const fetcher = dependencies.fetch || globalThis.fetch;
  const post = async (url, body, type) => {
    const response = await fetcher(url, { method: 'POST', headers: { 'Content-Type': type }, body,
      redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Delivery failed'); }
    if (name === 'pushover') {
      const result = await response.json();
      if (result.status !== 1) throw new Error('Delivery failed');
    } else await response.body?.cancel();
  };
  if (name === 'command') {
    const signature = JSON.stringify(route.command);
    if (!commandTransport || commandTransport.signature !== signature) {
      commandTransport = { signature, send: notification.createNotificationQueue(notification.createNotificationSender(route.command)) };
    }
    const result = await (dependencies.commandSender || commandTransport.send)(payload);
    if (!result.ok) throw new Error('Command delivery failed');
  } else if (name === 'slack') {
    const text = Array.from(payload.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')).slice(0, 39000).join('');
    await post(route.webhook, JSON.stringify({ text, mrkdwn: false }), 'application/json');
  } else if (name === 'pushover') {
    await post('https://api.pushover.net/1/messages.json', new URLSearchParams({ token: route.token, user: route.user,
      priority: '0', title: Array.from(payload.title).slice(0, 250).join(''), message: Array.from(payload.text).slice(0, 1024).join('') }), 'application/x-www-form-urlencoded');
  } else {
    const mailer = dependencies.mailer || require('nodemailer');
    const transport = mailer.createTransport({ host: route.host, port: Number(route.port), secure: route.encryption === 'tls',
      requireTLS: route.encryption === 'starttls', auth: { user: route.username, pass: route.password },
      tls: { rejectUnauthorized: true }, connectionTimeout: TIMEOUT, greetingTimeout: TIMEOUT, socketTimeout: TIMEOUT,
      logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true });
    try { await transport.sendMail({ from: route.from, to: route.to, subject: payload.title, text: payload.text, signal: AbortSignal.timeout(TIMEOUT) }); }
    finally { transport.close(); }
  }
}
// The WUI shows these as toasts at the same moment they are sent outside, whatever the external
// settings are. Written to a small file because TS analysis may run in a child process of the Operator,
// and disk warnings come from smartd (tools/smartd-notify.js).
const WUI_EVENTS = new Set(['failure', 'abort', 'autoSkip', 'analysis', 'disk', 'destination']);
const WUI_EVENTS_LIMIT = 50;
function eventsFile(root) { return path.join(root, 'data', 'notification-events.jsonl'); }
function recordWuiEvent(root, event, program, detail) {
  const file = eventsFile(root);
  const entry = { id: require('crypto').randomUUID(), at: Date.now(), event,
    missed: event === 'failure' && program?.status === 'MISSED',
    programId: typeof program?.id === 'string' ? program.id : null,
    title: String(program?.fullTitle || program?.title || '').slice(0, 200),
    channel: String(program?.channel?.name || '').slice(0, 100),
    detail: String(detail || '').split('\n').filter(Boolean).slice(0, 3).join('\n').slice(0, 400) };
  // One short append is atomic between processes; the file is trimmed now and then.
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  if (fs.statSync(file).size > 64 * 1024) {
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, readWuiEvents(root).map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
}
function readWuiEvents(root) {
  let text;
  try { text = fs.readFileSync(eventsFile(root), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').filter(Boolean).slice(-WUI_EVENTS_LIMIT).flatMap(line => {
    try { return [JSON.parse(line)]; } catch (_) { return []; }
  });
}
async function send(root, event, program, detail, options = {}) {
  if (!options.testRoute && WUI_EVENTS.has(event)) {
    try { recordWuiEvent(root, event, program, detail); }
    catch (_) { options.log?.('WARNING: WUI notification event could not be saved.'); }
  }
  const settings = read(root);
  if (options.testRoute && options.testValues !== undefined) {
    applyPatch(settings, { route: options.testRoute, values: options.testValues });
  }
  if (!options.testRoute && !settings.events[event]) return [];
  const payload = { ...message(event, program, detail, undefined, options.title), event, timestamp: new Date().toISOString(), program: program || null, detail: detail || '' };
  const names = options.testRoute ? [options.testRoute] : Object.keys(FIELDS).filter(name => settings.routes[name]?.enabled);
  return Promise.all(names.map(async name => {
    try {
      if (!settings.routes[name]) throw new Error('Not configured');
      await deliver(name, settings.routes[name], payload, options);
      return { route: name, ok: true };
    } catch (_) {
      options.log?.('WARNING: External notification failed (' + name + ').');
      return { route: name, ok: false };
    }
  }));
}
function testConnection(root, route, values, options = {}) {
  if (!Object.hasOwn(FIELDS, route)) return Promise.reject(Object.assign(new Error('Invalid route'), { statusCode: 400 }));
  return send(root, 'test', null, '外部通知のテスト送信です。', { ...options, testRoute: route, testValues: values });
}
function isCommandManaged(root) {
  const settings = read(root);
  return settings.commandManaged === true || !!settings.routes.command;
}
function createNotifier(root, log, dependencies = {}) {
  const stateFile = path.join(root, 'data', 'external-notification-state.json');
  const notify = (event, program, detail, extra) => {
    // Defer settings I/O and delivery beyond the recording callback; never propagate failure.
    setImmediate(() => { send(root, event, program, detail, { ...dependencies, log, ...extra }).catch(() => log('WARNING: External notification settings unavailable.')); });
  };
  function transition(change) {
    setImmediate(() => {
      try {
        let state;
        try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; state = { conflicts: [], storage: {} }; }
        const before = JSON.stringify(state);
        const events = change(state);
        if (JSON.stringify(state) !== before) writeAtomic(stateFile, state);
        for (const args of events) notify(...args);
      } catch (_) { log('WARNING: External notification state unavailable; transition skipped.'); }
    });
  }
  const notifier = { notify,
    refreshOutcomes() {
      setImmediate(() => {
        try { notifier.outcomes(reservationStore.readArray(path.join(root, 'data', 'match.json'))); }
        catch (_) { log('WARNING: External notification match read failed.'); }
      });
    },
    finish(event, program, detail) {
      const key = require('./match-detail-resolver').makeCanonicalKey(program);
      if (!key) return notify(event, program, detail);
      transition(state => {
        state.outcomes ||= {};
        if (state.outcomes[key]) return [];
        state.outcomes[key] = event;
        return [[event, program, detail]];
      });
    },
    outcomes(rows) {
      const resolver = require('./match-detail-resolver');
      const current = rows.filter(row => row?.importSource !== 'ts')
        .map(row => ({ ...resolver.normalizeMatchEntry(row), channel: row.channel || row.program?.channel }));
      transition(state => {
        const initial = !state.outcomes;
        const previous = state.outcomes || {};
        const candidates = current.filter(row => row.key && row.status === 'MISSED' && !previous[row.key]);
        let recordingKeys;
        if (candidates.length) {
          try {
            // The recording row is removed only after the recorded row is saved.
            const recording = reservationStore.readArray(path.join(root, 'data', 'recording.json'));
            const recorded = reservationStore.readArray(path.join(root, 'data', 'recorded.json'));
            recordingKeys = new Set(recording.concat(recorded).filter(row => row?.importSource !== 'ts')
              .map(resolver.makeCanonicalKey).filter(Boolean));
          } catch (_) {
            log('WARNING: External notification recording ledger read failed; outcomes deferred.');
            return [];
          }
        }
        state.outcomes = {};
        const events = [];
        for (const row of current) {
          if (previous[row.key]) state.outcomes[row.key] = previous[row.key];
        }
        for (const row of candidates) {
          if (recordingKeys.has(row.key) || state.outcomes[row.key]) continue;
          state.outcomes[row.key] = 'failure';
          if (!initial) events.push(['failure', {
            status: row.status, title: row.fullTitle, start: row.start, end: row.end,
            channel: { ...row.channel, id: resolver.parseCanonicalKey(row.key)?.channelId || row.channel?.id }
          }, '録画結果: 未録画（MISSED）']);
        }
        if (events.some(([, program]) => !program.channel.name)) {
          try {
            const channels = new Map(reservationStore.readArray(path.join(root, 'data', 'schedule.json'))
              .map(channel => [channel.id, channel]));
            for (const [, program] of events) {
              if (!program.channel.name) program.channel.name = channels.get(program.channel.id)?.name;
            }
          } catch (_) { log('WARNING: External notification channel lookup failed; channel IDs will be used.'); }
        }
        return events;
      });
    },
    recordingResult(program) {
      // Reuse the display's pure result interpretation, without probing files.
      import('../next-web/services/recorded-result-warnings.js').then(model => {
        const warnings = model.recordedResultWarnings({ ...program, status: 'RECORDED' }).filter(item =>
          ['drop', 'head-shortage', 'tail-shortage', 'duration-shortage'].includes(item.key) || item.key.startsWith('ts-'));
        if (warnings.length) notify('analysis', program, '異常・DROPの疑い\n' + warnings.map(item => item.label + ': ' + item.description).join('\n'));
      }).catch(() => log('WARNING: External notification result interpretation failed.'));
    },
    conflicts(rows) {
      const current = rows.filter(row => row.isConflict && !row.isSkip && !row.isDuplicate);
      transition(state => {
        const keys = current.map(row => row.id + ':' + row.start);
        const events = current.filter((row, i) => !state.conflicts.includes(keys[i])).map(row =>
          ['conflict', row, '既存の予約評価で競合と判定されました。チューナー競合の可能性があります。']);
        state.conflicts = keys;
        return events;
      });
    },
    // A recording destination found abnormal by the periodic check (lib/storage-presence.js): told
    // when it starts, again every renotifyMs while it lasts, and once when it is back.
    destination(destination, result, { upcoming = null, renotifyMs = 24 * 60 * 60 * 1000 } = {}) {
      const lines = content => ['内容: ' + content, '録画先: ' + (destination.configuredPath || destination.path),
        result.mountPoint && 'マウント先: ' + result.mountPoint,
        upcoming && upcoming.count > 0 && `直近の予約: ${upcoming.count}件（最初の開始: ${time(upcoming.firstStart)}）`].filter(Boolean).join('\n');
      transition(state => {
        state.destinations ||= {};
        const key = destination.path;
        const previous = state.destinations[key];
        if (result.status === 'ok') {
          if (!previous) return [];
          delete state.destinations[key];
          return [['destination', null, lines('復旧しました。'), { title: '録画先が復旧しました' }]];
        }
        const now = dependencies.now ? dependencies.now() : Date.now();
        if (previous?.status === result.status && now - previous.notifiedAt < renotifyMs) return [];
        state.destinations[key] = { status: result.status, notifiedAt: now };
        return [['destination', null, lines(require('./storage-presence').ABNORMAL[result.status] || result.status)]];
      });
    },
    // Recordings not started because the disk would fall below its threshold before they end.
    storageRefused({ group, thresholdMB, items }) {
      const size = bytes => formatStorageGB(bytes / 1024 / 1024, 1);
      notify('storage', null, items.map(({ program, bytes }) =>
        `番組: ${program.fullTitle || program.title}\n${program.channel?.name || ''} ${time(program.start)} ～（最大 約${size(bytes)}）\n`).join('') +
        `空き容量: ${size(group.availableBytes)}\n残しておく空き容量: ${formatStorageGB(thresholdMB)}\n録画先: ${(group.destinations || []).join(', ')}\n` +
        '録り終えるまでの容量が足りない見込みです（概算）。録画中の番組は続けます。放送中に空きが増えれば、そこから録画を始めます。',
      { title: '空き容量が足りないため、録画を見送りました' });
    },
    storage(group, { warningIntervalMs = 180 * 60 * 1000, warningThresholdMB, cleanupThresholdMB, shortageDays, forecast, roomiest } = {}) {
      group = { ...group, destinations: [...(group.destinations || [])] };
      transition(state => {
        const key = group.filesystemKey;
        state.storageWarnings ||= {};
        // Apart from the low space warning: an outlook may come and go around the limit of days.
        state.storageShortages ||= {};
        if (group.phase === 'warning') {
          delete state.storage[key];
          const now = dependencies.now ? dependencies.now() : Date.now();
          const sent = group.shortage ? state.storageShortages : state.storageWarnings;
          if (group.shortage) delete state.storageWarnings[key];
          const previous = sent[key];
          if (previous !== undefined && now - previous < warningIntervalMs) return [];
          state.storageShortages[key] = sent[key] = now;
          let outlook = group.shortage || '', other = '';
          try {
            outlook ||= forecast?.() || '';
            other = roomiest?.() || '';
          } catch (error) { log('WARNING: Storage forecast failed: ' + error.message); }
          return [['storageWarning', null, (outlook && outlook + '\n') +
            `空き容量: ${formatStorageGB(group.availableBytes / 1024 / 1024, 2)}\n` +
            (group.shortage ? `警告の条件: ${shortageDays}日以内に容量不足になる見込み\n` :
              Number.isFinite(warningThresholdMB) ? `警告閾値: ${formatStorageGB(warningThresholdMB)}\n` : '') +
            `録画先: ${(group.destinations || []).join(', ')}\n` + (other && `空きの多い録画先: ${other}\n`) + `容量低下の警告です。この段階では録画停止・削除は行いません。`]];
        }
        delete state.storageWarnings[key];
        const previous = state.storage[key];
        if (group.phase === 'cleanup') state.storage[key] = true;
        else delete state.storage[key];
        return !previous && group.phase === 'cleanup' ? [['storage', null,
          `空き容量: ${formatStorageGB(group.availableBytes / 1024 / 1024, 2)}\n` +
          (Number.isFinite(cleanupThresholdMB) ? `容量不足閾値: ${formatStorageGB(cleanupThresholdMB)}\n` : '') +
          `録画先: ${(group.destinations || []).join(', ')}`]] : [];
      });
    }
  };
  return notifier;
}
function analysisSignature(result) {
  if (!result) return '';
  return JSON.stringify([result.status, result.completed, result.error || result.stopReason,
    ...['ccErrorEvents', 'teiPackets', 'syncErrorEvents', 'invalidHeaderPackets', 'pcrGapEvents', 'pcrBackwards', 'scrambledPackets'].map(key => result[key]),
    Object.entries(result.ccErrorsByPid || {}).sort(([a], [b]) => a.localeCompare(b))]);
}
function notifyAnalysis(root, program, result, previous, dependencies = {}) {
  if (program?.importSource === 'ts') return Promise.resolve([]);
  const log = dependencies.log || (line => console.warn(line));
  return new Promise(resolve => setImmediate(resolve)).then(async () => {
    const model = await import('../next-web/services/recorded-result-warnings.js');
    const info = model.savedTsResultInfo({ result });
    // CC jumps only at the closing boundary read as OK on the screens, so they are normal here too.
    const findings = info.findings && !tailBoundaryOnly({ ...program, savedTsAnalysis: { result } });
    if (!findings && result?.status !== 'ERROR' && result?.completed !== false) return [];
    if (analysisSignature(result) === analysisSignature(previous)) return [];
    return send(root, 'analysis', program, '解析結果: ' + info.label + (findings ? '（異常・DROPの疑い）' : '') +
      (info.description ? '\n' + info.description : ''), { ...dependencies, log });
  }).catch(() => { log('WARNING: External analysis notification failed.'); return []; });
}
module.exports = { readWuiEvents, isCommandManaged, EVENTS, DEFAULT_EVENTS, read, publicSettings, update, saveSettings, message, deliver, send, testConnection, createNotifier, notifyAnalysis };
