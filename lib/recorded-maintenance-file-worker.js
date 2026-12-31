'use strict';

// Private child of Operator. No network listener and no independent job queue.
const fs = require('node:fs');
const path = require('node:path');
const { createFiles, fail } = require('./recorded-maintenance-files');
let scanner;
let channels;
let suspended = false;

// The file name format as it is set now, not as it was when Operator started.
const seriesConfig = root => JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));

process.on('message', async input => {
  if (input.suspend) suspended = true;
  if (!input.action) return;
  suspended = false;
  const reply = message => process.send(message, () => { if (!input.reuse) process.disconnect(); });
  try {
    const beforeCommit = () => new Promise((resolve, reject) => {
      process.once('message', message => {
        if (typeof message.commit === 'boolean') resolve(message.commit);
        else reject(new Error('反映の承認応答が不正です。'));
      });
      process.send({ phase: 'commit' });
    });
    if (input.action === 'import-candidates') {
      if (!scanner) {
        const config = JSON.parse(fs.readFileSync(path.join(input.root, 'config.json'), 'utf8'));
        scanner = require('./recorded-ts-candidate-scan').createTsCandidateScan(input.root, config, input.completed, input.kinds, input.destinations);
      }
      const result = await scanner.next(() => !suspended);
      if (result.done) { await scanner.close(); scanner = undefined; }
      reply({ ok: true, result });
      return;
    }
    if (['import-extract-mp4', 'import-register-mp4', 'import-reconcile-mp4'].includes(input.action)) {
      const { extractMp4, registerMp4Batch, reconcileLibrary } = require('./library-mp4-import');
      let result;
      if (input.action === 'import-extract-mp4') {
        let receipt;
        try { receipt = await extractMp4(input.root, input.filename, input.identity); }
        catch (error) { receipt = { kind: 'mp4', status: 'failed', reason: (error.publicMessage || error.message).slice(0, 240) }; }
        result = { receipt };
      } else if (input.action === 'import-reconcile-mp4') {
        result = await reconcileLibrary(input.root, { destinations: input.destinations, beforeCommit });
      } else {
        result = await registerMp4Batch(input.root, input.receipts, { beforeCommit });
      }
      reply({ ok: true, result });
      return;
    }
    if (['import-extract', 'import-register', 'import-folder-scan', 'import-folder-review', 'import-target-match'].includes(input.action)) {
      const { extractTs, registerTsBatch, reflectTsBatch, readImportChannels, reviewTsFolder } = require('./recorded-ts-import');
      const { scanFolder, checkFolder } = require('./recorded-ts-folder-import');
      const config = input.folder && JSON.parse(fs.readFileSync(path.join(input.root, 'config.json'), 'utf8'));
      let result;
      if (input.action === 'import-folder-scan') {
        result = await scanFolder(input.root, config, input.folder);
      } else if (input.action === 'import-folder-review') {
        // MP4 receipts are reviewed against the library, the rest against the recordings.
        const mp4 = input.receipts.map(receipt => receipt?.kind === 'mp4');
        const ts = await reviewTsFolder(input.root, input.receipts.filter((_, index) => !mp4[index]));
        const library = require('./library-mp4-import').reviewMp4(input.root, input.receipts.filter((_, index) => mp4[index]));
        result = mp4.map(isMp4 => (isMp4 ? library : ts).shift());
      } else if (input.action === 'import-target-match') {
        result = await reflectTsBatch(input.root, input.targets, beforeCommit);
      } else if (input.action === 'import-extract') {
        if (input.folder) {
          const { checked } = await checkFolder(input.root, config, input.folder, input.identity);
          if (path.dirname(input.filename) !== checked.absolute) fail('一覧に含まれる直下のTSを指定してください。');
        }
        channels = input.channels ?? channels ?? readImportChannels(input.root);
        let receipt;
        try { receipt = await extractTs(input.root, input.filename, channels, input.identity, input.mountId); }
        catch (error) { receipt = { status: 'failed', reason: (error.publicMessage || error.message).slice(0, 240) }; }
        result = { receipt, channels: !input.reuse && input.channels === undefined ? channels : undefined };
      } else {
        if (input.folder) await checkFolder(input.root, config, input.folder, input.identity);
        result = await registerTsBatch(input.root, input.receipts, { beforeCommit, retryStale: input.retryStale, ids: input.ids });
      }
      reply({ ok: true, result });
      return;
    }
    const files = createFiles(input.root, input.config);
    const target = files.target(input.id);
    if (target.identity !== input.identity) fail('受付後に録画履歴が変わりました。状態確認をやり直してください。');
    const split = input.action.startsWith('split-') && require('./recorded-split');
    let result;
    switch (input.action) {
      case 'inspect': result = await files.inspect(target); break;
      case 'recordMissing':
      case 'autoThumbnailSource': result = await files.inspect(target, { saveMissing: true, beforeCommit }); break;
      case 'assertFile': {
        result = await files.assertFile(target, { fingerprint: input.fingerprint });
        break;
      }
      case 'verify': result = await files.verify(target, input.path); break;
      case 'apply': {
        const updated = await files.apply(target, input.ticket, beforeCommit);
        result = { path: updated.program.recorded };
        break;
      }
      case 'search': result = await files.search(target, input.selectedIds, () => {
        if (Date.now() > input.deadline) fail('捜索期限に達しました。録画先を絞って再実行してください。');
      }, beforeCommit); break;
      case 'split-check': result = await split.checkSplit(files, target, seriesConfig(input.root), input.split); break;
      case 'split-part':
        await split.removeStale(input.split.directory, input.live);
        result = await split.writeSplitPart(files, target, input.split, bytes => process.send({ phase: 'progress', bytes }));
        break;
      case 'split-finish': result = await split.finishSplit(input.root, files, target, input.split, beforeCommit); break;
      default: fail('個別確認の操作が不正です。', 'invalid_request');
    }
    reply({ ok: true, result });
  } catch (error) {
    reply({ ok: false, message: error.publicMessage || error.message });
  }
});
