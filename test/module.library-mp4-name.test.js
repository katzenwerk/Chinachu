'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseMp4Name } = require('../lib/library-mp4-name');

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
