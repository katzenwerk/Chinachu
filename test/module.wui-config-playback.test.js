'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const wuiConfig = require('../lib/wui-config');

describe('WUI config playback engines', () => {
	const directories = [];
	const temporaryFile = () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-wui-config-'));
		directories.push(directory);
		return path.join(directory, 'wui-config.json');
	};
	after(() => {
		for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
	});

	it('playback settings keep known values and reject the rest', () => {
		// Defaults to LoTSumi on PC, iPhone/iPad and Android, and transcode on TV.
		{
			assert.deepEqual(wuiConfig.read(temporaryFile()).playbackEngines,
				{ pc: 'lotsumi', ios: 'lotsumi', android: 'lotsumi', tv: 'transcode' });
		}
		// Saves a partial update and drops unknown saved values.
		{
			const file = temporaryFile();
			const updated = wuiConfig.update(file, { playbackEngines: { android: 'transcode' } });
			assert.deepEqual(updated.playbackEngines, { pc: 'lotsumi', ios: 'lotsumi', android: 'transcode', tv: 'transcode' });
			assert.equal(wuiConfig.read(file).timetable.channelWidth, 170);
			fs.writeFileSync(file, JSON.stringify({ playbackEngines: { pc: 'flash', tv: 'mpeg2toh264' } }));
			assert.deepEqual(wuiConfig.read(file).playbackEngines, { pc: 'lotsumi', ios: 'lotsumi', android: 'lotsumi', tv: 'transcode' });
		}
		// Rejects unknown device classes and engines.
		{
			const file = temporaryFile();
			assert.throws(() => wuiConfig.update(file, { playbackEngines: { phone: 'lotsumi' } }), /must be/);
			assert.throws(() => wuiConfig.update(file, { playbackEngines: { pc: 'direct' } }), /must be/);
			assert.throws(() => wuiConfig.update(file, { playbackEngines: [] }), /must be/);
		}
		// Defaults to off, saves a boolean and rejects other values.
		{
			const file = temporaryFile();
			assert.equal(wuiConfig.read(file).playbackResume, false);
			assert.equal(wuiConfig.update(file, { playbackResume: true }).playbackResume, true);
			assert.equal(wuiConfig.read(file).playbackResume, true);
			assert.throws(() => wuiConfig.update(file, { playbackResume: 'yes' }), /boolean/);
			fs.writeFileSync(file, JSON.stringify({ playbackResume: 1 }));
			assert.equal(wuiConfig.read(file).playbackResume, false);
		}
	});
});

describe('WUI config playback resume', () => {
	const temporaryFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-wui-config-')), 'wui-config.json');
});
