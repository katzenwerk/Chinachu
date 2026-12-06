'use strict';

// Private child of Operator. No network listener and no independent job queue.
const fs = require('node:fs');
const path = require('node:path');
const { createFiles, fail } = require('./recorded-maintenance-files');
process.once('message', async input => {
  try {
    const beforeCommit = () => new Promise((resolve, reject) => {
      process.once('message', message => {
        if (message.commit === true || input.action === 'import-register' && message.commit === false) resolve(message.commit);
        else reject(new Error('反映の承認応答が不正です。'));
      });
      process.send({ phase: 'commit' });
    });
    if (['import-extract', 'import-register', 'import-folder-scan', 'import-folder-review'].includes(input.action)) {
      const { extractTs, registerTsBatch, readImportChannels, reviewTsFolder } = require('./recorded-ts-import');
      const { scanFolder, checkFolder } = require('./recorded-ts-folder-import');
      const config = input.folder && JSON.parse(fs.readFileSync(path.join(input.root, 'config.json'), 'utf8'));
      let result;
      if (input.action === 'import-folder-scan') {
        result = await scanFolder(input.root, config, input.folder);
      } else if (input.action === 'import-folder-review') {
        result = reviewTsFolder(input.root, input.receipts);
      } else if (input.action === 'import-extract') {
        if (input.folder) {
          const { checked } = await checkFolder(input.root, config, input.folder, input.identity);
          if (path.dirname(input.filename) !== checked.absolute) fail('一覧に含まれる直下のTSを指定してください。');
        }
        const channels = input.channels ?? readImportChannels(input.root);
        let receipt;
        try { receipt = await extractTs(input.root, input.filename, channels, input.identity); }
        catch (error) { receipt = { status: 'failed', reason: (error.publicMessage || error.message).slice(0, 240) }; }
        result = { receipt, channels: input.channels === undefined ? channels : undefined };
      } else {
        if (input.folder) await checkFolder(input.root, config, input.folder, input.identity);
        result = await registerTsBatch(input.root, input.receipts, { beforeCommit, retryStale: input.retryStale });
      }
      process.send({ ok: true, result }, () => process.disconnect());
      return;
    }
    const files = createFiles(input.root, input.config);
    const target = files.target(input.id);
    if (target.identity !== input.identity) fail('受付後に録画履歴が変わりました。状態確認をやり直してください。');
    let result;
    switch (input.action) {
      case 'inspect': result = await files.inspect(target); break;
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
      default: fail('個別確認の操作が不正です。', 'invalid_request');
    }
    process.send({ ok: true, result }, () => process.disconnect());
  } catch (error) {
    process.send({ ok: false, message: error.publicMessage || error.message }, () => process.disconnect());
  }
});
