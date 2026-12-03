'use strict';

// The legacy repair is deliberately limited to this checkout's Nave references.
// Never use a recursive replacement of another application's configuration.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const names = new Set(['chinachu-operator', 'chinachu-wui']);
const [action, root, ...args] = process.argv.slice(2);
const nave = path.join(root, '.nave');
const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const inside = value => typeof value === 'string' && (value === nave || value.startsWith(nave + '/'));
const resolvedInside = value => {
  if (inside(value)) return true;
  try { return typeof value === 'string' && path.isAbsolute(value) && inside(fs.realpathSync(value)); }
  catch (_) { return false; }
};
const hasPath = value => typeof value === 'string' && value.split(':').some(resolvedInside);
const cleanPath = value => (value || systemPath).split(':').filter(entry => entry && !resolvedInside(entry)).join(':') || systemPath;
const envOf = row => row.pm2_env || row;
const isApp = row => names.has(row.name || envOf(row).name);
const read = () => JSON.parse(fs.readFileSync(0, 'utf8'));
const print = value => process.stdout.write(JSON.stringify(value));
const executable = file => {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile() && !inside(fs.realpathSync(file)); }
  catch (_) { return false; }
};
function runningNode(row) {
  if (!row.pm2_env || !(row.pid > 0)) return '';
  try { return fs.readlinkSync('/proc/' + row.pid + '/exe'); }
  catch (_) { return ''; }
}
function appRefs(row) {
  const env = envOf(row);
  const paths = [env.PATH, env.env?.PATH];
  const fields = [env.exec_interpreter, env.pm_exec_path, env.pm_cwd, env.NODE_PATH, env.env?.NODE_PATH];
  if (isApp(row)) {
    const interpreter = env.exec_interpreter || '';
    return path.resolve(env.pm_cwd || root, interpreter) !== path.join(nave, 'node') ||
      env.autostart === false || paths.some(hasPath);
  }
  return inside(runningNode(row)) || fields.some(value => resolvedInside(value) || hasPath(value)) || paths.some(hasPath);
}
function repairApp(row, externalNode, cli) {
  const env = structuredClone(envOf(row));
  if (!appRefs(row)) return env;
  if (isApp(row)) {
    // The application owns its Nave Node. Do not migrate it to external Node.
    if (path.resolve(env.pm_cwd || root, env.exec_interpreter || '') !== path.join(nave, 'node')) {
      env.exec_interpreter = path.join(nave, 'node');
    }
    if (env.autostart === false) env.autostart = true;
    if (hasPath(env.PATH)) env.PATH = cleanPath(env.PATH);
    if (hasPath(env.env?.PATH)) env.env = {...env.env, PATH: cleanPath(env.env.PATH)};
    return env;
  }
  if ([env.pm_exec_path, env.pm_cwd].some(resolvedInside)) {
    throw new Error(`${env.name}: スクリプトまたは作業ディレクトリが Chinachu の Nave 内です。`);
  }
  // NODE_PATH can also contain an injected legacy module lookup directory.
  const cleanNodePath = value => value.split(':').filter(entry => entry && !resolvedInside(entry)).join(':');
  if (hasPath(env.NODE_PATH)) env.NODE_PATH = cleanNodePath(env.NODE_PATH);
  if (hasPath(env.env?.NODE_PATH)) env.env = {...env.env, NODE_PATH: cleanNodePath(env.env.NODE_PATH)};
  const original = env.PATH || env.env?.PATH || systemPath;
  let cleaned = cleanPath(original);
  const interpreter = env.exec_interpreter || 'node';
  const actual = runningNode(row);
  const oldPath = [env.PATH, env.env?.PATH].filter(Boolean).flatMap(value => value.split(':')).find(resolvedInside);
  const nodeInterpreter = ['node', 'nodejs'].includes(path.basename(interpreter));
  const needsNode = inside(actual) || resolvedInside(interpreter) || (nodeInterpreter && Boolean(oldPath));
  if (needsNode) {
    if (!nodeInterpreter) throw new Error(`${env.name}: 旧 interpreter を自動修正できません。`);
    // Preserve an independent running/explicit interpreter. Otherwise prefer
    // the application's own Nave, not the version imposed by Chinachu.
    const preserved = [actual, interpreter].find(file => file && path.isAbsolute(file) && executable(file));
    const ownNave = env.pm_cwd && path.join(env.pm_cwd, '.nave');
    const ownStable = ownNave && path.join(ownNave, 'node');
    let own = ownStable && executable(ownStable) ? ownStable : undefined;
    if (!own && ownNave) {
      const installed = path.join(ownNave, 'installed');
      let versions = [];
      try { versions = fs.readdirSync(installed).filter(v => /^\d+\.\d+\.\d+$/.test(v)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const candidates = versions.map(v => path.join(installed, v, 'bin/node')).filter(executable);
      // An unambiguous independent installation is usable. Several cached
      // versions alone do not identify the application's selected runtime.
      if (candidates.length === 1) own = candidates[0];
    }
    let engine;
    if (env.pm_cwd) {
      try { engine = JSON.parse(fs.readFileSync(path.join(env.pm_cwd, 'package.json'), 'utf8')).engines?.node; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const satisfies = engine && require('node:module').createRequire(fs.realpathSync(cli))('semver').satisfies;
    const candidates = env.exec_mode === 'cluster_mode' ? [externalNode] : [...new Set([preserved, own, externalNode])];
    const candidate = candidates.find(file => {
      if (!file || !executable(file)) return false;
      const version = spawnSync(file, ['--version'], {encoding: 'utf8', env: {...process.env, PATH: cleaned}});
      return version.status === 0 && (!satisfies || satisfies(version.stdout.trim(), engine));
    });
    if (!candidate) throw new Error(`${env.name}: 動作条件${engine ? ' (' + engine + ')' : ''}を満たす独立した Node.js がありません。`);
    env.exec_interpreter = candidate;
    const directory = path.dirname(candidate);
    cleaned = [directory, ...cleaned.split(':').filter(entry => entry !== directory)].join(':');
  }
  if (hasPath(env.PATH) || needsNode) env.PATH = cleaned;
  if (hasPath(env.env?.PATH) || needsNode) {
    const nested = cleanPath(env.env?.PATH || original);
    const directory = needsNode ? path.dirname(env.exec_interpreter) : '';
    env.env = {...env.env, PATH: directory ? [directory, ...nested.split(':').filter(entry => entry !== directory)].join(':') : nested};
  }
  return env;
}
function dumpRow(row) {
  const env = structuredClone(envOf(row));
  delete env.pm_id;
  delete env.instances;
  delete env.prev_restart_delay;
  // PM2's own dump removes instances. God.prepare honors a stopped status
  // without requiring autostart:false (which also disables later restart).
  if (row.pm2_env && env.status !== 'online') env.status = 'stopped';
  return env;
}
function chinachuApps(cli, home, stopped) {
  process.chdir(root);
  const Common = require(path.resolve(fs.realpathSync(cli), '../../lib/Common.js'));
  const apps = JSON.parse(fs.readFileSync(path.join(root, 'processes.json'), 'utf8')).apps.filter(isApp);
  const verified = Common.verifyConfs(apps);
  if (!Array.isArray(verified) || verified.length !== names.size || new Set(verified.map(app => app.name)).size !== names.size) {
    throw new Error('processes.json の確認に失敗しました。');
  }
  return verified.map(app => {
    const env = Common.resolveAppAttributes({cwd: root, pm2_home: path.join(home, '.pm2')}, app);
    if (env instanceof Error) throw env;
    env.env = {...env.env, PM2_HOME: path.join(home, '.pm2')};
    env.status = stopped.includes(env.name) ? 'stopped' : 'online';
    env.autostart = true;
    return dumpRow(env);
  });
}
function atomic(file, value) {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (stat && !stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  const tmp = fs.mkdtempSync(file + '.chinachu-');
  try {
    const replacement = path.join(tmp, 'value');
    fs.writeFileSync(replacement, value, {mode: stat ? stat.mode & 0o777 : 0o600});
    fs.renameSync(replacement, file);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}
function unitPlan(user, node, cli, contents) {
  const base = `/etc/systemd/system/pm2-${user}.service`;
  const dropin = base + '.d/node26.conf';
  const result = [];
  // systemctl cat identifies the individual source files. Do not overwrite
  // unrelated drop-ins or replace the service's enable/disable policy.
  const sections = contents.split(/^# (?=\/)/m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf('\n');
    const file = section.slice(0, newline).trim();
    if (newline < 0) continue;
    const body = fs.readFileSync(file, 'utf8');
    if (!body.includes(nave)) continue;
    if (file !== base && file !== dropin) throw new Error(`独自の旧 PM2 設定を先に整理してください: ${file}`);
    const lines = body.split('\n');
    const command = /^(ExecStart|ExecReload|ExecStop)=(.*)$/;
    const verbs = {ExecStart: 'resurrect', ExecReload: 'reload all', ExecStop: 'kill'};
    let edits = 0;
    const changed = lines.map(line => {
      if (!line.includes(nave)) return line;
      const match = line.match(command);
      if (match && match[2].endsWith(' ' + verbs[match[1]])) {
        if (!match[2].includes(nave + '/node') && !match[2].includes(nave + '/installed/') && !match[2].includes(nave + '/pm2')) {
          throw new Error(`不明な旧 PM2 起動コマンド: ${file}`);
        }
        edits++;
        const quote = value => JSON.stringify(value.replaceAll('%', '%%'));
        return `${match[1]}=${quote(node)} ${quote(cli)} ${verbs[match[1]]}`;
      }
      const prefix = line.startsWith('Environment="PATH=') ? 'Environment="PATH=' : line.startsWith('Environment=PATH=') ? 'Environment=PATH=' : '';
      if (prefix) {
        edits++;
        const quoted = prefix.includes('"');
        return prefix + cleanPath(line.slice(prefix.length, quoted ? -1 : undefined)) + (quoted ? '"' : '');
      }
      if (line.trimStart().startsWith('#')) return line;
      throw new Error(`不明な旧 PM2 設定: ${file}: ${line}`);
    });
    if (edits) {
      const knownDropin = file === dropin && edits === 3 && lines.every(line => !line.trim() || line.startsWith('#') ||
        line === '[Service]' || /^(ExecStart|ExecReload|ExecStop)=/.test(line));
      result.push({file, value: knownDropin ? null : changed.join('\n')});
    }
  }
  return result;
}
try {
  if (action === 'refs') {
    const lists = read();
    process.exitCode = lists.some(list => list.some(appRefs) ||
      new Set(list.filter(isApp).map(row => row.name)).size !== list.filter(isApp).length) ? 0 : 1;
  } else if (action === 'foreign-refs') {
    process.exitCode = read().some(list => list.some(row => !isApp(row) && appRefs(row))) ? 0 : 1;
  } else if (action === 'plan') {
    const [node, cli] = args;
    const {active, saved, backup} = read();
    const transform = (list, live) => {
      const seen = new Set();
      return list.filter(row => !envOf(row).pmx_module).filter(row => {
        // PM2 restores an application by name. Discard only duplicate saved
        // rows belonging to this checkout (already checked by the caller).
        if (live || !isApp(row)) return true;
        if (seen.has(row.name)) return false;
        seen.add(row.name);
        return true;
      }).map(row => {
        const env = repairApp(row, node, cli);
        return live ? dumpRow({...row, pm2_env: env}) : env;
      });
    };
    const affected = active.filter(appRefs);
    // Module registration comes from PM2's module configuration, not dumps.
    // Restarting the daemon fixes inherited runtime/PATH without reinstalling modules.
    print({active: transform(active, true), saved: transform(saved, false), backup: transform(backup, false),
      restart: affected.length > 0,
      stoppedModules: active.filter(row => envOf(row).pmx_module && envOf(row).status === 'stopped').map(row => row.name),
      expected: active.map(row => ({name: row.name, online: envOf(row).status === 'online'}))});
  } else if (action === 'unit-plan') {
    print(unitPlan(...args, fs.readFileSync(0, 'utf8')));
  } else if (action === 'unit-apply') {
    for (const {file, value} of read()) {
      if (value === null) fs.unlinkSync(file);
      else atomic(file, value);
    }
  } else if (action === 'write') {
    const [home, which] = args;
    const state = read();
    const dump = path.join(home, '.pm2/dump.pm2');
    fs.mkdirSync(path.dirname(dump), {recursive: true, mode: 0o700});
    if (which === 'active') atomic(dump, JSON.stringify(state.active) + '\n');
    else {
      const activeNames = new Set(state.active?.map(row => row.name));
      const saved = which === 'recover' ? [...state.active, ...state.saved.filter(row => !activeNames.has(row.name))] : state.saved;
      atomic(dump, JSON.stringify(saved) + '\n');
      atomic(dump + '.bak', JSON.stringify(state.backup) + '\n');
    }
  } else if (action === 'merge') {
    const [active, saved, backup] = read();
    const own = active.filter(isApp).map(dumpRow);
    print({saved: [...saved.filter(row => !isApp(row)), ...own], backup: [...backup.filter(row => !isApp(row)), ...own]});
  } else if (action === 'verify') {
    const {expected, active} = read();
    const counts = list => {
      const map = new Map();
      for (const row of list) {
        const key = JSON.stringify([row.name, row.online]);
        map.set(key, (map.get(key) || 0) + 1);
      }
      return map;
    };
    const current = counts(active.map(row => ({name: row.name, online: envOf(row).status === 'online'})));
    for (const [key, count] of counts(expected)) {
      if (current.get(key) !== count) throw new Error(`PM2 の再開状態が修復前と一致しません: ${key}`);
    }
  } else if (action === 'stopped') {
    const [cli, home, ...requested] = args;
    print(chinachuApps(cli, home, requested).filter(env => requested.includes(env.name)));
  } else throw new Error('Unknown PM2 repair action: ' + action);
} catch (error) {
  console.error(error.message);
  process.exitCode = ['refs', 'foreign-refs'].includes(action) ? 2 : 1;
}
