'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseMp4Name, readNameAgain } = require('../lib/library-mp4-name');

test('MP4 names give the title, episode, channel and start they state', () => {
  const stamped = parseMp4Name('/r/架空の魔法作品/架空の魔法作品 #01「新作の第一話」 BS99[2026-10-07 2330].mp4');
  assert.equal(stamped.title, '架空の魔法作品');
  assert.equal(stamped.episode, 1);
  assert.equal(stamped.subTitle, '新作の第一話');
  assert.equal(stamped.channelCode, 'BS99');
  assert.equal(stamped.startMs, Date.UTC(2026, 9, 7, 14, 30));
  assert.equal(stamped.folder, '架空の魔法作品');

  const split = parseMp4Name('/r/a/架空の日常作品 #1 CS1[2026-01-02 0100]_CS1(999)-2.mp4');
  assert.equal(split.splitTail, '_CS1(999)-2');
  assert.equal(split.episode, 1);

  assert.deepEqual([parseMp4Name('/r/x/空想の転生作品_#03.mp4')].map(({ title, episode, startMs }) => ({ title, episode, startMs })),
    [{ title: '空想の転生作品', episode: 3, startMs: null }]);
  assert.equal(parseMp4Name('/r/x/ARCH×ARCH E22.mp4').episode, 22);
  for (const [name, title, episode, subTitle] of [
    ['架空作品 - E01 - 副題', '架空作品', 1, '副題'], ['架空作品 e01', '架空作品', 1, ''],
    ['架空作品 S01E05', '架空作品', 5, ''], ['架空作品 - s02e01 - 副題', '架空作品 第2期', 1, '副題'],
    ['架空作品 S00E01', '架空作品 S00E01', null, ''], ['架空作品 S01E01-E02', '架空作品 S01E01-E02', null, ''],
    ['架空作品 01', '架空作品 01', null, '']
  ]) {
    const read = parseMp4Name('/r/x/' + name + '.mp4');
    assert.deepEqual([read.title, read.episode, read.subTitle], [title, episode, subTitle], name);
  }
  assert.deepEqual(readNameAgain({ base: '架空作品 S01E05', folder: 'x', title: '架空作品 S01E05', episode: null }),
    parseMp4Name('/r/x/架空作品 S01E05.mp4'), 'one imported earlier is read the same way');
  // "_" between words with spaces present stays as written.
  assert.equal(parseMp4Name('/r/x/Ab_架空 #5.mp4').title, 'Ab_架空');
  assert.equal(parseMp4Name('/r/x/番組 BS99[2026-13-40 2599].mp4').startMs, null);
  assert.equal(parseMp4Name('/r/x/番組 CS999[2026-02-30 0930].mp4').startMs, null);
  const withoutChannel = parseMp4Name('/r/x/番組 #5 [2026-12-03 09:30].mp4');
  assert.equal(withoutChannel.title, '番組');
  assert.equal(withoutChannel.episode, 5);
  assert.equal(withoutChannel.startMs, Date.UTC(2026, 11, 3, 0, 30));
  assert.equal(withoutChannel.channelCode, null);
  assert.equal(parseMp4Name('/r/x/番組_2026-12-03_0930.mp4').startMs, withoutChannel.startMs);
});
