'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable, Writable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { it } = require('node:test');
const mediaModule = require('../lib/media-delivery');

function fakeEnvironment(root, options = {}) {
	const calls = { spawns: [], kills: [] };
	const children = [];
	const spawn = (_command, args) => {
		const child = new EventEmitter();
		child.pid = 1000 + children.length;
		child.exitCode = null;
		child.signalCode = null;
		child.stdin = new PassThrough();
		child.stderr = new PassThrough();
		child.kill = signal => {
			calls.kills.push(signal);
			child.signalCode = signal;
			setImmediate(() => child.emit('exit', null, signal));
			return true;
		};
		calls.spawns.push(args);
		children.push(child);
		const output = args.at(-1);
		if (output.endsWith('ffmpeg.m3u8')) {
			// VOD run: write the first three segments from -start_number.
			const directory = path.dirname(output);
			const start = Number(args[args.indexOf('-start_number') + 1]);
			const ts = args[args.indexOf('-hls_segment_type') + 1] === 'mpegts';
			if (!ts) fs.writeFileSync(path.join(directory, 'init.mp4'), Buffer.from('init'));
			for (let index = start; index < start + 3; index++) {
				fs.writeFileSync(path.join(directory, 'segment' + String(index).padStart(6, '0') + (ts ? '.ts' : '.m4s')), Buffer.from('segment'));
			}
		} else if (output.endsWith('index.m3u8')) {
			const directory = path.dirname(output);
			fs.writeFileSync(path.join(directory, 'init.mp4'), Buffer.from('init'));
			const ts = args[args.indexOf('-hls_segment_type') + 1] === 'mpegts';
			const names = [0, 1, 2].map(index => 'segment00000' + index + (ts ? '.ts' : '.m4s'));
			for (const name of names) fs.writeFileSync(path.join(directory, name), Buffer.from('segment'));
			fs.writeFileSync(output, '#EXTM3U\n' + (ts ? '' : '#EXT-X-MAP:URI="init.mp4"\n') + names.join('\n') + '\n');
		} else if (options.recordedCompletes !== false) {
			fs.writeFileSync(output, Buffer.from('0123456789abcdef'));
			setImmediate(() => {
				child.exitCode = 0;
				child.emit('exit', 0, null);
			});
		}
		return child;
	};
	const mirakurun = { getServiceStream: async () => Readable.from([Buffer.from('ts')]) };
	const manager = mediaModule.createMediaDelivery({
		root, spawn, mirakurun, killTimeoutMs: 10,
		probeDuration: options.probeDuration || (async () => null),
		now: options.now
	});
	return { manager, calls, children };
}

async function send(manager, filename, range, method = 'GET') {
	const chunks = [];
	const headers = {};
	let status;
	const response = new Writable({ write(chunk, _encoding, next) { chunks.push(chunk); next(); } });
	response.setHeader = (name, value) => { headers[name.toLowerCase()] = String(value); };
	response.head = code => { status = code; };
	manager.sendFile({ method, headers: range ? { range } : {} }, response, filename);
	await finished(response);
	return { status, headers, body: Buffer.concat(chunks) };
}

it('creates isolated live HLS sessions of either segment type and cleans up', async () => {
	// Creates isolated fMP4 HLS sessions, restricts assets, and cleans up explicitly or after failure.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-live-'));
		const { manager, calls, children } = fakeEnvironment(root);
		try {
			const first = await manager.createLiveSession('gr011');
			const second = await manager.createLiveSession('gr011');
			assert.match(first.id, /^[a-f0-9]{48}$/);
			assert.notEqual(first.id, second.id);
			const args = calls.spawns[0];
			assert.deepEqual(args.slice(args.indexOf('-hls_time'), args.indexOf('-hls_time') + 2), ['-hls_time', '2']);
			assert.equal(args[args.indexOf('-hls_list_size') + 1], '6');
			assert.equal(args[args.indexOf('-hls_segment_type') + 1], 'fmp4');
			assert.match(args[args.indexOf('-hls_flags') + 1], /delete_segments/);
			assert.match(args[args.indexOf('-hls_flags') + 1], /independent_segments/);
			assert.equal(manager.getLiveAsset('gr011', first.id, 'index.m3u8').size > 0, true);
			assert.equal(manager.getLiveAsset('gr011', first.id, 'init.mp4').size, 4);
			assert.equal(manager.getLiveAsset('other', first.id, 'index.m3u8'), null);
			assert.equal(manager.getLiveAsset('gr011', first.id, '../index.m3u8'), null);
			assert.equal(manager.getLiveAsset('gr011', first.id, 'secret.txt'), null);
			const firstDirectory = path.join(root, 'live', first.id);
			assert.equal(manager.stopLiveSession(first.id, 'test close'), true);
			assert.equal(fs.existsSync(firstDirectory), false);
			assert.equal(calls.kills.includes('SIGTERM'), true);

			const secondDirectory = path.join(root, 'live', second.id);
			children[1].exitCode = 1;
			children[1].emit('exit', 1, null);
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(fs.existsSync(secondDirectory), false, 'abnormal FFmpeg exit removes the session directory');
			await assert.rejects(manager.createLiveSession('../bad'));
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	// Creates MPEG-TS HLS sessions on request and rejects unknown segment types.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-ts-hls-'));
		const source = path.join(root, 'source.m2ts');
		fs.writeFileSync(source, Buffer.from('source-ts'));
		const { manager, calls } = fakeEnvironment(path.join(root, 'cache'));
		try {
			const session = await manager.createRecordedHlsSession('recorded-id', source, { segmentType: 'mpegts' });
			const args = calls.spawns[0];
			assert.equal(args[args.indexOf('-hls_segment_type') + 1], 'mpegts');
			assert.equal(args.includes('-hls_fmp4_init_filename'), false);
			assert.match(args[args.indexOf('-hls_segment_filename') + 1], /segment%06d\.ts$/);
			assert.equal(manager.getRecordedHlsAsset('recorded-id', session.id, 'segment000002.ts').size, 7);
			assert.equal(manager.stopRecordedHlsSession('recorded-id', session.id, 'test close'), true);
			await assert.rejects(manager.createRecordedHlsSession('recorded-id', source, { segmentType: 'webm' }), /segment type/);
			await assert.rejects(manager.createLiveSession('gr011', { segmentType: 'webm' }), /segment type/);
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
});

it('builds a reusable faststart recording and serves exact HEAD and single byte ranges', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-recorded-'));
	const source = path.join(root, 'source.m2ts');
	fs.writeFileSync(source, Buffer.from('source-ts'));
	const { manager, calls } = fakeEnvironment(path.join(root, 'cache'));
	try {
		const handle = manager.acquireRecorded(source);
		const mp4 = await handle.promise;
		handle.release();
		const args = calls.spawns[0];
		assert.equal(args.includes('-re'), false);
		assert.equal(args[args.indexOf('-movflags') + 1], '+faststart');
		assert.equal(args[args.indexOf('-profile:v') + 1], 'high');
		assert.equal(args[args.indexOf('-level:v') + 1], '4.0');

		const head = await send(manager, mp4, undefined, 'HEAD');
		assert.equal(head.status, 200);
		assert.equal(head.headers['content-length'], '16');
		assert.equal(head.headers['accept-ranges'], 'bytes');
		assert.equal(head.body.length, 0);
		const full = await send(manager, mp4);
		assert.equal(full.status, 200);
		assert.equal(full.body.toString(), '0123456789abcdef');
		for (const [range, expected, contentRange] of [
			['bytes=0-1', '01', 'bytes 0-1/16'],
			['bytes=5-', '56789abcdef', 'bytes 5-15/16'],
			['bytes=-4', 'cdef', 'bytes 12-15/16']
		]) {
			const result = await send(manager, mp4, range);
			assert.equal(result.status, 206, range);
			assert.equal(result.headers['content-range'], contentRange);
			assert.equal(result.body.toString(), expected);
		}
		const invalid = await send(manager, mp4, 'bytes=20-30');
		assert.equal(invalid.status, 416);
		assert.equal(invalid.headers['content-range'], 'bytes */16');
		assert.equal(invalid.body.length, 0);

		const cached = manager.acquireRecorded(source);
		assert.equal(await cached.promise, mp4);
		cached.release();
		assert.equal(calls.spawns.length, 1, 'the completed cache is reused');
	} finally {
		manager.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it('creates recorded HLS sessions and ends the conversion with its last client', async () => {
	// Creates progressive recorded fMP4 HLS sessions and cleans them up without changing live HLS.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-recorded-hls-'));
		const source = path.join(root, 'source.m2ts');
		fs.writeFileSync(source, Buffer.from('source-ts'));
		const { manager, calls, children } = fakeEnvironment(path.join(root, 'cache'));
		try {
			const session = await manager.createRecordedHlsSession('recorded-id', source);
			assert.match(session.id, /^[a-f0-9]{48}$/);
			const args = calls.spawns[0];
			assert.equal(args.includes('-re'), false, 'recorded HLS converts without realtime input throttling');
			assert.equal(args[args.indexOf('-hls_time') + 1], '2');
			assert.equal(args[args.indexOf('-hls_list_size') + 1], '0');
			assert.equal(args[args.indexOf('-hls_playlist_type') + 1], 'event');
			assert.equal(args[args.indexOf('-hls_segment_type') + 1], 'fmp4');
			assert.match(args[args.indexOf('-hls_flags') + 1], /independent_segments/);
			assert.doesNotMatch(args[args.indexOf('-hls_flags') + 1], /delete_segments/);
			assert.equal(manager.getRecordedHlsAsset('recorded-id', session.id, 'index.m3u8').size > 0, true);
			assert.equal(manager.getRecordedHlsAsset('recorded-id', session.id, 'init.mp4').size, 4);
			assert.equal(manager.getRecordedHlsAsset('other', session.id, 'index.m3u8'), null);
			assert.equal(manager.getRecordedHlsAsset('recorded-id', session.id, '../index.m3u8'), null);
			const directory = path.join(root, 'cache', 'recorded-hls', session.id);
			assert.equal(manager.stopRecordedHlsSession('recorded-id', session.id, 'test close'), true);
			assert.equal(fs.existsSync(directory), false);
			assert.equal(calls.kills.includes('SIGTERM'), true);

			const failed = await manager.createRecordedHlsSession('recorded-id', source);
			const failedDirectory = path.join(root, 'cache', 'recorded-hls', failed.id);
			children[1].exitCode = 1;
			children[1].emit('exit', 1, null);
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(fs.existsSync(failedDirectory), false, 'abnormal FFmpeg exit removes recorded HLS assets');

			const completed = await manager.createRecordedHlsSession('recorded-id', source);
			const completedDirectory = path.join(root, 'cache', 'recorded-hls', completed.id);
			children[2].exitCode = 0;
			children[2].emit('exit', 0, null);
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(fs.existsSync(completedDirectory), true, 'normal FFmpeg completion keeps HLS assets available');
			assert.equal(manager.getRecordedHlsAsset('recorded-id', completed.id, 'segment000000.m4s').size, 7);
			assert.equal(manager.stopRecordedHlsSession('recorded-id', completed.id, 'playback ended'), true);
			assert.equal(fs.existsSync(completedDirectory), false);
			await assert.rejects(manager.createRecordedHlsSession('../bad', source));
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	// Terminates an unfinished recorded conversion when its last client disconnects.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-disconnect-'));
		const source = path.join(root, 'source.m2ts');
		fs.writeFileSync(source, Buffer.from('source-ts'));
		const { manager, calls } = fakeEnvironment(path.join(root, 'cache'), { recordedCompletes: false });
		try {
			const handle = manager.acquireRecorded(source);
			handle.promise.catch(() => {});
			handle.release();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(calls.kills[0], 'SIGTERM');
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
});

it('rejects a symlink as the temporary media root', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-root-'));
	const real = path.join(root, 'real');
	const link = path.join(root, 'link');
	fs.mkdirSync(real);
	fs.symlinkSync(real, link, 'dir');
	try {
		assert.throws(() => mediaModule.createMediaDelivery({ root: link }), /not a real directory/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it('plays finished and growing recordings as a seekable playlist', async () => {
	// Serves finished recordings as a VOD playlist and converts a far segment on request.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-vod-'));
		const source = path.join(root, 'source.m2ts');
		fs.writeFileSync(source, Buffer.from('source-ts'));
		const old = new Date(Date.now() - 120000);
		fs.utimesSync(source, old, old);
		const { manager, calls } = fakeEnvironment(path.join(root, 'cache'), { probeDuration: async () => 61.5 });
		try {
			const session = await manager.createRecordedHlsSession('recorded-id', source, { segmentType: 'mpegts' });
			const playlist = fs.readFileSync(manager.getRecordedHlsAsset('recorded-id', session.id, 'index.m3u8').path, 'utf8');
			assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
			assert.match(playlist, /#EXT-X-ENDLIST\n$/);
			assert.equal((playlist.match(/^segment\d{6}\.ts$/gm) || []).length, 31);
			assert.match(playlist, /#EXTINF:1\.500000,\nsegment000030\.ts/);
			const first = calls.spawns[0];
			assert.equal(first[first.indexOf('-ss') + 1], '0');
			assert.equal(first.at(-1).endsWith('ffmpeg.m3u8'), true);

			assert.equal((await manager.resolveRecordedHlsAsset('recorded-id', session.id, 'segment000002.ts')).size, 7);
			assert.equal(calls.spawns.length, 1, 'a converted segment needs no new run');
			assert.equal((await manager.resolveRecordedHlsAsset('recorded-id', session.id, 'segment000020.ts')).size, 7);
			assert.equal(calls.spawns.length, 2, 'a far segment restarts the conversion there');
			const second = calls.spawns[1];
			assert.equal(second[second.indexOf('-ss') + 1], '40');
			assert.equal(second[second.indexOf('-output_ts_offset') + 1], '40');
			assert.equal(second[second.indexOf('-start_number') + 1], '20');
			assert.equal(calls.kills.includes('SIGKILL'), true, 'the previous run is killed outright');
			assert.equal(await manager.resolveRecordedHlsAsset('recorded-id', session.id, 'segment000031.ts'), null);
			assert.equal(await manager.resolveRecordedHlsAsset('recorded-id', session.id, 'segment000001.m4s'), null);
			assert.equal(manager.stopRecordedHlsSession('recorded-id', session.id, 'test close'), true);
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	// Follows a growing recording through FFmpeg stdin until it is complete.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-follow-'));
		const source = path.join(root, 'recording.m2ts');
		fs.writeFileSync(source, Buffer.from('first-'));
		let complete = false;
		const { manager, calls, children } = fakeEnvironment(path.join(root, 'cache'));
		try {
			const session = await manager.createRecordedHlsSession('recording-id', source, {
				segmentType: 'mpegts', follow: { isComplete: async () => complete }
			});
			const args = calls.spawns[0];
			assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
			assert.equal(args[args.indexOf('-hls_playlist_type') + 1], 'event');
			const received = [];
			children[0].stdin.on('data', chunk => received.push(chunk));
			const ended = new Promise(resolve => children[0].stdin.once('finish', resolve));
			await new Promise(resolve => setTimeout(resolve, 300));
			fs.appendFileSync(source, 'second');
			complete = true;
			await ended;
			assert.equal(Buffer.concat(received).toString(), 'first-second', 'bytes written after the start are followed');
			assert.equal(manager.stopRecordedHlsSession('recording-id', session.id, 'test close'), true);
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	// Gives a recording in progress a seekable VOD playlist of its planned length.
	{
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-follow-vod-'));
		const source = path.join(root, 'recording.m2ts');
		fs.writeFileSync(source, Buffer.from('recording'));
		const { manager, calls } = fakeEnvironment(path.join(root, 'cache'));
		try {
			const session = await manager.createRecordedHlsSession('recording-id', source, {
				segmentType: 'mpegts', follow: { startedAt: Date.now() - 60000, plannedDuration: 120 }
			});
			const playlist = fs.readFileSync(manager.getRecordedHlsAsset('recording-id', session.id, 'index.m3u8').path, 'utf8');
			assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
			assert.equal((playlist.match(/^segment\d{6}\.ts$/gm) || []).length, 60);
			const args = calls.spawns[0];
			assert.equal(args[args.indexOf('-follow') + 1], '1', 'FFmpeg keeps reading the growing file');
			assert.equal(args[args.indexOf('-i') + 1], 'file:' + source);
			assert.equal((await manager.resolveRecordedHlsAsset('recording-id', session.id, 'segment000010.ts')).size, 7);
			const second = calls.spawns[1];
			assert.equal(second[second.indexOf('-ss') + 1], '20', 'a recorded part is converted from where it was sought');
			assert.equal(manager.stopRecordedHlsSession('recording-id', session.id, 'test close'), true);
		} finally {
			manager.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
});

it('uses a VA-API profile only after its check passes, and falls back to software otherwise', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-media-profile-'));
	let failEncode = 'all';
	const spawn = (_command, args) => {
		const child = new EventEmitter();
		child.stderr = new PassThrough();
		child.kill = () => true;
		const output = args.at(-1);
		if (output !== '-') fs.writeFileSync(output, 'sample');
		const gpuDeinterlace = args.some(arg => String(arg).startsWith('deinterlace_vaapi'));
		const code = output === '-' && (failEncode === 'all' || failEncode === 'vbr' && args.includes('VBR') ||
			failEncode === 'gpu-deinterlace' && gpuDeinterlace) ? 1 : 0;
		setImmediate(() => {
			if (code) child.stderr.write('Failed to create processing pipeline config: 12 (the requested VAProfile is not supported).\n');
			child.emit('exit', code, null);
		});
		return child;
	};
	const manager = mediaModule.createMediaDelivery({ root: path.join(root, 'media'), spawn,
		getConfig: () => ({ transcodeProfile: 'vaapi', vaapiDevice: '/dev/dri/renderD129' }) });
	try {
		assert.equal((await manager.resolveEncoding()).name, 'software');
		assert.match((await manager.checkTranscode('vaapi', { device: '/dev/dri/renderD129' })).reason, /not supported/);
		// A driver without VBR still converts, with a constant quantizer.
		failEncode = 'vbr';
		assert.equal((await manager.checkTranscode('vaapi', { device: '/dev/dri/renderD129', force: true })).rateControl, 'cqp');
		assert.ok((await manager.resolveEncoding()).codec.includes('CQP'));
		// A driver without GPU deinterlacing deinterlaces on the CPU and still encodes on the GPU.
		failEncode = 'gpu-deinterlace';
		assert.equal((await manager.checkTranscode('vaapi', { device: '/dev/dri/renderD129', force: true })).deinterlace, 'cpu');
		assert.ok((await manager.resolveEncoding()).codec.some(arg => arg.startsWith('yadif')));
		failEncode = 'none';
		const passed = await manager.checkTranscode('vaapi', { device: '/dev/dri/renderD129', force: true });
		assert.equal(passed.rateControl, 'vbr');
		const encoding = await manager.resolveEncoding();
		assert.equal(encoding.name, 'vaapi');
		assert.ok(encoding.codec.includes('VBR'));
		// Device and hardware decoding go before the input; the encoder replaces x264.
		const args = mediaModule.buildLiveHlsArgs(root, 'fmp4', encoding);
		assert.ok(args.indexOf('/dev/dri/renderD129') < args.indexOf('-i'));
		assert.ok(args.includes('h264_vaapi') && !args.includes('-crf'));
		assert.ok(!mediaModule.buildLiveHlsArgs(root).includes('-vaapi_device'));
	} finally {
		manager.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
