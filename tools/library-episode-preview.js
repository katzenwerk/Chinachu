'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDictionaryStore } = require('../lib/series-resolver');
const { createBangumiPreviewDictionary, previewLibraryEpisode } = require('../lib/library-episode-preview');

function run(root, args) {
  const seen = new Set();
  const paths = [];
  const ids = [];
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = args.slice(index, index + 2);
    if (!value || !['--mp4', '--ts-id'].includes(flag)) throw new Error('Use --mp4 <path> or --ts-id <recorded ID>. Repeat flags as needed.');
    if (seen.has(JSON.stringify([flag, value]))) continue;
    seen.add(JSON.stringify([flag, value]));
    if (flag === '--mp4') {
      if (path.extname(value).toLowerCase() !== '.mp4') throw new Error('--mp4 requires an MP4 filename.');
      paths.push(value);
    } else ids.push(value);
  }
  if (!seen.size) throw new Error('Specify at least one --mp4 or --ts-id.');
  const data = path.join(root, 'data');
  const programs = ids.length ? new Map(JSON.parse(fs.readFileSync(path.join(data, 'recorded.json'), 'utf8'))
    .filter(row => /\.(?:ts|m2ts)$/iu.test(row.recorded || ''))
    .map(row => [row.id, row])) : new Map();
  const dictionary = createDictionaryStore({ path: path.join(data, 'dictionary.sqlite3') });
  let bangumi;
  const getBangumi = () => {
    if (bangumi === undefined) bangumi = createBangumiPreviewDictionary(path.join(data, 'drama.sqlite'));
    return bangumi;
  };
  try {
    return [
      ...paths.map(filename => ({ file: filename, ...previewLibraryEpisode({ filename, folder: path.basename(path.dirname(filename)) }, dictionary, getBangumi) })),
      ...ids.map(id => ({ id, ...(programs.has(id)
        ? previewLibraryEpisode({ program: programs.get(id) }, dictionary, getBangumi) : { status: 'not-found' }) }))
    ];
  } finally {
    dictionary.close();
  }
}

if (require.main === module) {
  try {
    console.log(JSON.stringify(run(path.resolve(__dirname, '..'), process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { run };
