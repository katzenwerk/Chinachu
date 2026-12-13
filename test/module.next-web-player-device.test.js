'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { describe, it } = require('node:test');

const load = () => import(pathToFileURL(path.join(__dirname, '../next-web/lib/player-device.js')).href);

const IPHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', vendor: 'Apple Computer, Inc.', platform: 'iPhone', maxTouchPoints: 5 };
const IPAD_CHROME = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1', vendor: 'Apple Computer, Inc.', platform: 'MacIntel', maxTouchPoints: 5 };
const WINDOWS_CHROME = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', vendor: 'Google Inc.', platform: 'Win32', maxTouchPoints: 0 };
const MAC_SAFARI = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', vendor: 'Apple Computer, Inc.', platform: 'MacIntel', maxTouchPoints: 0 };
const ANDROID = { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36', vendor: 'Google Inc.', platform: 'Linux armv8l', maxTouchPoints: 5 };

const FIRE_TV = { userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTKA Build/PS7633; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36', vendor: 'Google Inc.', platform: 'Linux armv7l', maxTouchPoints: 0 };
const FIRE_TV_SILK = { userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM) AppleWebKit/537.36 (KHTML, like Gecko) Silk/120.1 like Chrome/120.0 Safari/537.36', vendor: 'Google Inc.', platform: 'Linux armv7l', maxTouchPoints: 0 };
const TIZEN = { userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) Version/6.5 TV Safari/537.36', vendor: '', platform: 'Linux', maxTouchPoints: 0 };
const KINDLE_FIRE = { userAgent: 'Mozilla/5.0 (Linux; Android 11; KFTRWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/120.1 like Chrome/120.0 Safari/537.36', vendor: 'Google Inc.', platform: 'Linux', maxTouchPoints: 10 };

describe('next-web player device rules', () => {
	it('classifies PC, iPhone/iPad, Android and TV browsers', async () => {
		const { detectDeviceClass } = await load();
		assert.equal(detectDeviceClass(WINDOWS_CHROME), 'pc');
		assert.equal(detectDeviceClass(MAC_SAFARI), 'pc');
		assert.equal(detectDeviceClass(IPHONE), 'ios');
		assert.equal(detectDeviceClass(IPAD_CHROME), 'ios');
		assert.equal(detectDeviceClass(ANDROID), 'android');
		assert.equal(detectDeviceClass(KINDLE_FIRE), 'android');
		assert.equal(detectDeviceClass(FIRE_TV), 'tv');
		assert.equal(detectDeviceClass(FIRE_TV_SILK), 'tv');
		assert.equal(detectDeviceClass(TIZEN), 'tv');
		assert.equal(detectDeviceClass(null), 'pc');
	});

	it('tries the configured engine first, then the others in a fixed order', async () => {
		const { choosePlaybackEngines } = await load();
		assert.deepEqual(choosePlaybackEngines({ kind: 'live', nav: IPHONE }), ['lotsumi', 'mpeg2toh264', 'transcode']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'recorded', nav: WINDOWS_CHROME }), ['lotsumi', 'mpeg2toh264', 'transcode']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'recorded', nav: ANDROID }), ['lotsumi', 'mpeg2toh264', 'transcode']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'live', nav: FIRE_TV }), ['transcode', 'lotsumi', 'mpeg2toh264']);
		const preferences = { pc: 'mpeg2toh264', android: 'lotsumi', tv: 'unknown' };
		assert.deepEqual(choosePlaybackEngines({ kind: 'recorded', nav: WINDOWS_CHROME, preferences }), ['mpeg2toh264', 'lotsumi', 'transcode']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'recorded', nav: ANDROID, preferences }), ['lotsumi', 'mpeg2toh264', 'transcode']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'recorded', nav: FIRE_TV, preferences }), ['transcode', 'lotsumi', 'mpeg2toh264']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'recorded', nav: ANDROID, transcode: false }), ['lotsumi', 'mpeg2toh264']);
	});

	it('plays chase recordings with the configured engine first, like recordings', async () => {
		const { choosePlaybackEngines } = await load();
		assert.deepEqual(choosePlaybackEngines({ kind: 'chase', nav: IPHONE, preferences: { ios: 'transcode' } }), ['transcode', 'lotsumi', 'mpeg2toh264']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'chase', nav: FIRE_TV }), ['transcode', 'lotsumi', 'mpeg2toh264']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'chase', nav: WINDOWS_CHROME }), ['lotsumi', 'mpeg2toh264', 'transcode']);
		assert.deepEqual(choosePlaybackEngines({ kind: 'chase', nav: FIRE_TV, transcode: false }), ['lotsumi', 'mpeg2toh264']);
	});

	it('offers transcoding and asks Chromium-based browsers for MPEG-TS HLS segments', async () => {
		const { isTranscodeAvailable, transcodeHlsSegment } = await load();
		assert.equal(isTranscodeAvailable(WINDOWS_CHROME), true);
		assert.equal(isTranscodeAvailable(null), false);
		assert.equal(transcodeHlsSegment(IPHONE), 'fmp4');
		assert.equal(transcodeHlsSegment(MAC_SAFARI), 'fmp4');
		assert.equal(transcodeHlsSegment(WINDOWS_CHROME), 'ts');
		assert.equal(transcodeHlsSegment(ANDROID), 'ts');
		assert.equal(transcodeHlsSegment(FIRE_TV_SILK), 'ts');
	});

	it('hints film for anime and cinema programmes and leaves the others to the standard rules', async () => {
		const { telecineHintForCategory } = await load();
		assert.equal(telecineHintForCategory('anime'), 'film');
		assert.equal(telecineHintForCategory('cinema'), 'film');
		for (const category of ['drama', 'news', 'sports', 'hobby', 'variety', 'etc', '', null, undefined]) {
			assert.equal(telecineHintForCategory(category), null, String(category));
		}
	});
});
