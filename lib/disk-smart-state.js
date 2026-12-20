'use strict';

// The disks smartd has warned about, one entry per device, so the WUI can show them on the home
// and storage pages after the moment has passed. tools/smartd-notify.js writes it; smartd never
// says a disk has recovered, so an entry stays until the user marks it as seen. A later warning
// about the same disk shows it again.

const fs = require('node:fs');
const path = require('node:path');
const { writeAtomic } = require('./wui-config');

const MAX_ENTRIES = 64;
const text = (value, limit) => String(value || '').slice(0, limit);

function stateFile(root) { return path.join(root, 'data', 'disk-smart-state.json'); }

function read(root) {
  let value;
  try { value = JSON.parse(fs.readFileSync(stateFile(root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return []; throw error; }
  return Array.isArray(value?.disks) ? value.disks.filter(entry => typeof entry?.device === 'string' && entry.device) : [];
}

function write(root, disks) {
  writeAtomic(stateFile(root), { disks: disks.slice(0, MAX_ENTRIES) });
}

// warning: { device, deviceInfo, failType, label, message, destinations } from smartd's variables.
function record(root, warning, now = Date.now()) {
  const device = text(warning.device, 200);
  if (!device) return null;
  const disks = read(root);
  const previous = disks.find(entry => entry.device === device);
  const entry = {
    device,
    deviceInfo: text(warning.deviceInfo, 200),
    failType: text(warning.failType, 60),
    label: text(warning.label, 200),
    message: text(warning.message, 400),
    destinations: (Array.isArray(warning.destinations) ? warning.destinations : []).slice(0, 16).map(value => text(value, 400)),
    firstAt: previous?.firstAt || now,
    lastAt: now,
    count: (previous?.count || 0) + 1,
    seenAt: null
  };
  write(root, [entry, ...disks.filter(other => other !== previous)]);
  return entry;
}

// Marks a disk's warning as seen; it stays in the list until smartd warns about it again.
function acknowledge(root, device, now = Date.now()) {
  const disks = read(root);
  const entry = disks.find(item => item.device === device);
  if (!entry) return false;
  entry.seenAt = now;
  write(root, disks);
  return true;
}

module.exports = { read, record, acknowledge, stateFile };
