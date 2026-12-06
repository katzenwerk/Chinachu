#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { extractTs, registerTs } = require('../lib/recorded-ts-import');
const { resolveRuntimePaths } = require('../lib/runtime-paths');
const ipc = require('../lib/storage-refresh-ipc');

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { root: { type: 'string', default: path.resolve(__dirname, '..') }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage:\n  node tools/ts-import.js extract FILE.ts [--root ROOT]\n  node tools/ts-import.js register RECEIPT.json [--root ROOT]\n  node tools/ts-import.js batch FILE.ts [MORE.ts ...] [--root ROOT]\n  node tools/ts-import.js status [JOB_ID] [--root ROOT]\n  node tools/ts-import.js cancel JOB_ID [--root ROOT]');
    return;
  }
  const [command, input] = positionals;
  if (['batch', 'status', 'cancel'].includes(command)) {
    if (command === 'batch' ? positionals.length < 2 || positionals.length > 17 :
        positionals.length > 2 || command === 'cancel' && !input) throw new Error('Invalid batch arguments (see --help)');
    const { recordedThumbnailSocket } = resolveRuntimePaths(values.root);
    const action = command === 'batch' ? 'import-start' : 'import-' + command;
    const result = await ipc.request({ socketPath: recordedThumbnailSocket, timeoutMs: 5000 }, {
      maintenance: true, maintenanceAction: action,
      ...(command === 'batch' ? { paths: positionals.slice(1).map(filename => path.resolve(filename)) } : { jobId: input })
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (positionals.length !== 2 || !['extract', 'register'].includes(command)) throw new Error('Specify extract FILE.ts or register RECEIPT.json (see --help)');
  const result = command === 'extract' ? await extractTs(values.root, input) :
    await registerTs(values.root, JSON.parse(fs.readFileSync(input, 'utf8')));
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'match-pending') process.exitCode = 2;
  else if (['held', 'repair-candidate'].includes(result.status)) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 2; });
