'use strict';

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');

const SESSION_PATTERN = /^[a-f0-9]{48}$/;
const CHANNEL_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const HLS_ASSET_PATTERN = /^(?:index\.m3u8|init\.mp4|segment\d{6}\.(?:m4s|ts))$/;
// fmp4 (default) suits Safari; Chromium's built-in HLS (Android Chrome, Fire TV Silk) only parses MPEG-TS segments.
const HLS_SEGMENT_TYPES = Object.freeze(['fmp4', 'mpegts']);

// Chromium's built-in HLS fails to start (DEMUXER_ERROR_COULD_NOT_PARSE) on a playlist with
// fewer than three segments, so sessions are reported ready only once three exist (or it ended).
const HLS_READY_SEGMENTS = 3;

function playlistReady(directory, segmentType) {
	const playlist = fs.readFileSync(path.join(directory, 'index.m3u8'), 'utf8');
	const pattern = segmentType === 'mpegts' ? /^segment\d{6}\.ts$/gm : /^segment\d{6}\.m4s$/gm;
	const segments = playlist.match(pattern) || [];
	if (!segments.length || (segments.length < HLS_READY_SEGMENTS && !playlist.includes('#EXT-X-ENDLIST'))) return false;
	if (segmentType !== 'mpegts' && (!playlist.includes('#EXT-X-MAP:URI="init.mp4"') ||
		fs.statSync(path.join(directory, 'init.mp4')).size === 0)) return false;
	return segments.every(name => fs.statSync(path.join(directory, name)).size > 0);
}

function hlsSegmentType(value) {
	const type = value === undefined || value === null ? 'fmp4' : value;
	if (!HLS_SEGMENT_TYPES.includes(type)) throw Object.assign(new Error('invalid HLS segment type'), { statusCode: 400 });
	return type;
}

function hlsSegmentArgs(directory, segmentType) {
	if (segmentType === 'mpegts') {
		return ['-hls_segment_type', 'mpegts', '-hls_segment_filename', path.join(directory, 'segment%06d.ts')];
	}
	return [
		'-hls_segment_type', 'fmp4',
		'-hls_fmp4_init_filename', 'init.mp4',
		'-hls_segment_filename', path.join(directory, 'segment%06d.m4s')
	];
}

// Recorded HLS lists every segment from the start (a VOD playlist), so players can seek anywhere;
// segments not converted yet are made on request by restarting FFmpeg at that position.
const VOD_SEGMENT_SECONDS = 2;
// A request this many segments past what the running FFmpeg has written waits for it instead of restarting.
const VOD_LOOKAHEAD_SEGMENTS = 5;
const VOD_WAIT_MS = 30000;
// A source written to this recently is probably still recording: its length is not final.
const VOD_SETTLED_MS = 30000;

// How the transcode (HLS delivery) converts, chosen with config.transcodeProfile. A VA-API profile is
// checked once on a short sample before use: GPU deinterlacing first, then CPU deinterlacing (yadif) for
// drivers without it, and 'software' when neither works.
const TRANSCODE_PROFILES = Object.freeze({
	software: { vaapi: false },
	vaapi: { vaapi: true, fieldRate: false },
	// One picture per field (59.94p): smoother motion, twice the pictures to encode.
	'vaapi-60p': { vaapi: true, fieldRate: true }
});
// Names saved by earlier test versions.
const TRANSCODE_PROFILE_ALIASES = Object.freeze({ 'software-quality': 'software', 'vaapi-cpu-deinterlace': 'vaapi' });
// The bitrate is capped like the software profile's. A driver that only takes a constant quantizer
// (some low-power encoders) gets CQP, which has no cap and whose size differs between drivers.
const VAAPI_RATE_CONTROL = Object.freeze({
	// At the same bitrate a GPU encoder is about x264 veryfast; this one is about x264 fast at 6 Mbps.
	vbr: ['-rc_mode', 'VBR', '-b:v', '8M', '-maxrate:v', '12M', '-bufsize:v', '24M'],
	cqp: ['-rc_mode', 'CQP', '-qp', '22']
});

function transcodeProfileName(value) {
	value = TRANSCODE_PROFILE_ALIASES[value] || value;
	return Object.hasOwn(TRANSCODE_PROFILES, value) ? value : 'software';
}

/** Input options (before -i) and output codec options of one profile. */
function transcodeEncoding(name = 'software', { device = '/dev/dri/renderD128', rateControl = 'vbr', deinterlace = 'gpu' } = {}) {
	name = transcodeProfileName(name);
	const profile = TRANSCODE_PROFILES[name];
	if (!profile.vaapi) return { name, input: [], codec: [], fieldRate: false };
	const gpu = deinterlace !== 'cpu';
	const filter = gpu
		? 'deinterlace_vaapi=rate=' + (profile.fieldRate ? 'field' : 'frame') + ':auto=1'
		: 'yadif=mode=' + (profile.fieldRate ? 'send_field' : 'send_frame') + ':parity=auto:deint=interlaced,format=nv12,hwupload';
	rateControl = rateControl === 'cqp' ? 'cqp' : 'vbr';
	return {
		name, fieldRate: profile.fieldRate, rateControl, deinterlace: gpu ? 'gpu' : 'cpu',
		input: ['-vaapi_device', device].concat(gpu ? ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi'] : []),
		codec: ['-filter:v', filter, '-c:v', 'h264_vaapi'].concat(VAAPI_RATE_CONTROL[rateControl], ['-profile:v', 'high'])
	};
}

function compatCodecArgs({ keyframeSeconds = 0, encoding = null } = {}) {
	const gop = encoding?.fieldRate ? '120' : '60';
	const keyframes = keyframeSeconds > 0
		? ['-g', '600', '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*' + keyframeSeconds + ')']
		: ['-g', gop, '-keyint_min', gop, '-sc_threshold', '0'];
	const video = encoding?.codec.length ? encoding.codec : [
		'-filter:v', 'yadif=mode=send_frame:parity=auto:deint=interlaced',
		'-c:v', 'h264',
		'-profile:v', 'high', '-level:v', '4.0', '-pix_fmt', 'yuv420p',
		'-preset', 'superfast', '-tune', 'zerolatency', '-threads:v', '2',
		'-crf', '21', '-maxrate:v', '8M', '-bufsize:v', '16M'
	];
	return [
		'-map', '0:v:0', '-map', '0:a:0?',
		'-threads', '0'
	].concat(video, ['-c:a', 'aac', '-b:a', '128k'], keyframes);
}

function buildLiveHlsArgs(directory, segmentType = 'fmp4', encoding = null) {
	return [
		'-v', 'error', '-re'
	].concat(encoding?.input || [], ['-i', 'pipe:0'], compatCodecArgs({ encoding }), [
		'-f', 'hls',
		'-hls_time', '2',
		'-hls_list_size', '6',
		'-hls_delete_threshold', '2',
		'-hls_flags', 'delete_segments+independent_segments+temp_file'
	], hlsSegmentArgs(directory, segmentType), [
		'-y', path.join(directory, 'index.m3u8')
	]);
}

function buildRecordedMp4Args(source, destination) {
	return [
		'-v', 'error', '-i', source
	].concat(compatCodecArgs(), [
		'-movflags', '+faststart',
		'-y', destination
	]);
}

function buildRecordedHlsArgs(source, directory, segmentType = 'fmp4', encoding = null) {
	return [
		// 'pipe:0' when a recording still being written is fed through readGrowingFile.
		'-v', 'error'
	].concat(encoding?.input || [], ['-i', source], compatCodecArgs({ encoding }), [
		'-f', 'hls',
		'-hls_time', '2',
		'-hls_list_size', '0',
		'-hls_playlist_type', 'event',
		'-hls_flags', 'independent_segments+temp_file'
	], hlsSegmentArgs(directory, segmentType), [
		'-y', path.join(directory, 'index.m3u8')
	]);
}

/** FFmpeg arguments for one run of a VOD session, starting at segment `startIndex`. */
function buildRecordedVodArgs(source, directory, segmentType = 'fmp4', startIndex = 0, { follow = false, encoding = null } = {}) {
	const offset = String(startIndex * VOD_SEGMENT_SECONDS);
	// A recording still being written: keep reading as it grows, and end once it stops growing for 15 s.
	const input = follow ? ['-follow', '1', '-rw_timeout', '15000000', '-ss', offset, '-i', 'file:' + source] : ['-ss', offset, '-i', source];
	return [
		'-v', 'error'
	].concat(encoding?.input || [], input, compatCodecArgs({ keyframeSeconds: VOD_SEGMENT_SECONDS, encoding }), [
		'-output_ts_offset', offset,
		'-f', 'hls',
		'-hls_time', String(VOD_SEGMENT_SECONDS),
		'-hls_list_size', '0',
		'-start_number', String(startIndex),
		'-hls_flags', 'independent_segments+temp_file'
	], hlsSegmentArgs(directory, segmentType), [
		// FFmpeg's own playlist is not served (the name does not match HLS_ASSET_PATTERN).
		'-y', path.join(directory, 'ffmpeg.m3u8')
	]);
}

function segmentName(index, segmentType) {
	return 'segment' + String(index).padStart(6, '0') + (segmentType === 'mpegts' ? '.ts' : '.m4s');
}

function buildVodPlaylist(duration, segmentType) {
	const count = Math.max(1, Math.ceil(duration / VOD_SEGMENT_SECONDS - 1e-6));
	const lines = [
		'#EXTM3U',
		'#EXT-X-VERSION:' + (segmentType === 'mpegts' ? '3' : '7'),
		'#EXT-X-TARGETDURATION:' + VOD_SEGMENT_SECONDS,
		'#EXT-X-MEDIA-SEQUENCE:0',
		'#EXT-X-PLAYLIST-TYPE:VOD',
		'#EXT-X-INDEPENDENT-SEGMENTS'
	];
	if (segmentType !== 'mpegts') lines.push('#EXT-X-MAP:URI="init.mp4"');
	for (let index = 0; index < count; index++) {
		const length = index === count - 1 ? duration - index * VOD_SEGMENT_SECONDS : VOD_SEGMENT_SECONDS;
		lines.push('#EXTINF:' + Math.max(0.001, length).toFixed(6) + ',', segmentName(index, segmentType));
	}
	lines.push('#EXT-X-ENDLIST', '');
	return { count, text: lines.join('\n') };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Read a file that is still being recorded, following it as it grows, until `isComplete()`
 * says the recording ended (or it has not grown for `idleMs`). The file descriptor keeps
 * reading the same recording even if it is renamed when the recording finishes.
 */
async function* readGrowingFile(file, { isComplete = async () => false, pollMs = 500, checkMs = 2000, idleMs = 60000, now = Date.now } = {}) {
	const handle = await fs.promises.open(file, 'r');
	let position = 0;
	let grewAt = now();
	let checkedAt = -Infinity;
	let finishing = false;
	try {
		for (;;) {
			const buffer = Buffer.allocUnsafe(1024 * 1024);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
			if (bytesRead > 0) {
				position += bytesRead;
				grewAt = now();
				yield buffer.subarray(0, bytesRead);
				continue;
			}
			// At the end: one more read after the recording is known to be complete picks up its last bytes.
			if (finishing) return;
			if (now() - grewAt >= idleMs) return;
			if (now() - checkedAt >= checkMs) {
				checkedAt = now();
				let complete = false;
				try { complete = await isComplete(); } catch (_) {}
				if (complete) {
					finishing = true;
					continue;
				}
			}
			await sleep(pollMs);
		}
	} finally {
		await handle.close();
	}
}

function probeDurationWithFfprobe(source) {
	return new Promise(resolve => {
		childProcess.execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', source],
			{ timeout: 15000 }, (error, stdout) => {
				const value = Number.parseFloat(String(stdout || '').trim());
				resolve(!error && Number.isFinite(value) && value > 0 ? value : null);
			});
	});
}

function parseSingleRange(value, size) {
	if (typeof value !== 'string') return null;
	const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
	if (!match || (!match[1] && !match[2]) || size <= 0) return { invalid: true };

	let start;
	let end;
	if (match[1]) {
		start = Number(match[1]);
		end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
	} else {
		const suffix = Number(match[2]);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
		start = Math.max(0, size - suffix);
		end = size - 1;
	}

	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || start > end) {
		return { invalid: true };
	}
	return { start, end };
}

function removeDirectory(directory, root) {
	const resolvedRoot = path.resolve(root);
	const resolved = path.resolve(directory);
	if (resolved === resolvedRoot || !resolved.startsWith(resolvedRoot + path.sep)) {
		throw new Error('refusing to remove a path outside the media root');
	}
	fs.rmSync(resolved, { recursive: true, force: true });
}

function ensurePrivateDirectory(directory) {
	try {
		const stat = fs.lstatSync(directory);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('media path is not a real directory: ' + directory);
		if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('media path has an unexpected owner: ' + directory);
		fs.chmodSync(directory, 0o700);
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const stat = fs.lstatSync(directory);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('failed to create a private media directory: ' + directory);
	}
}

class MediaDelivery {
	constructor(options = {}) {
		const owner = typeof process.getuid === 'function' ? process.getuid() : 'user';
		this.root = path.resolve(options.root || path.join(os.tmpdir(), 'chinachu-media-' + owner));
		this.liveRoot = path.join(this.root, 'live');
		this.recordedRoot = path.join(this.root, 'recorded');
		this.recordedHlsRoot = path.join(this.root, 'recorded-hls');
		this.spawn = options.spawn || childProcess.spawn;
		this.mirakurun = options.mirakurun;
		this.probeDuration = options.probeDuration || probeDurationWithFfprobe;
		this.log = options.log || function() {};
		this.now = options.now || Date.now;
		this.liveIdleMs = options.liveIdleMs || 120000;
		this.staleMs = options.staleMs || 24 * 60 * 60 * 1000;
		this.killTimeoutMs = options.killTimeoutMs || 3000;
		// Read on every new session, so a profile chosen in the settings applies without a restart.
		this.getConfig = options.getConfig || (() => ({}));
		this.transcodeChecks = new Map();
		this.transcodeProfiles = TRANSCODE_PROFILES;
		this.live = new Map();
		this.recorded = new Map();
		this.recordedHls = new Map();
		this.nextStaleCleanup = this.now() + Math.min(this.staleMs, 60 * 60 * 1000);
		ensurePrivateDirectory(this.root);
		ensurePrivateDirectory(this.liveRoot);
		ensurePrivateDirectory(this.recordedRoot);
		ensurePrivateDirectory(this.recordedHlsRoot);
		this.cleanupStaleDirectories();
		this.timer = setInterval(() => this.cleanupIdle(), Math.min(this.liveIdleMs, 60000));
		if (this.timer.unref) this.timer.unref();
	}

	writeLog(message) {
		this.log('[media-delivery] ' + message);
	}

	cleanupStaleDirectories() {
		for (const root of [this.liveRoot, this.recordedRoot, this.recordedHlsRoot]) {
			for (const name of fs.readdirSync(root)) {
				const target = path.join(root, name);
				let stat;
				try { stat = fs.statSync(target); } catch (_) { continue; }
				if (this.now() - stat.mtimeMs <= this.staleMs) continue;
				try {
					if (stat.isDirectory()) removeDirectory(target, root);
					else {
						fs.unlinkSync(target);
						if (root === this.recordedRoot && /^[a-f0-9]{64}\.mp4$/.test(name)) {
							this.recorded.delete(name.slice(0, 64));
						}
					}
					this.writeLog('removed stale artifact ' + name);
				} catch (error) {
					this.writeLog('failed stale cleanup ' + name + ': ' + error.message);
				}
			}
		}
	}

	cleanupIdle() {
		const now = this.now();
		for (const session of this.live.values()) {
			if (now - session.lastAccess > this.liveIdleMs) this.stopLiveSession(session.id, 'idle timeout');
		}
		for (const session of this.recordedHls.values()) {
			if (now - session.lastAccess > this.liveIdleMs) {
				this.stopRecordedHlsSession(session.recordedId, session.id, 'idle timeout');
			}
		}
		if (now >= this.nextStaleCleanup) {
			this.cleanupStaleDirectories();
			this.nextStaleCleanup = now + Math.min(this.staleMs, 60 * 60 * 1000);
		}
	}

	async createLiveSession(channelId, { segmentType } = {}) {
		if (!CHANNEL_PATTERN.test(String(channelId || ''))) throw Object.assign(new Error('invalid channel id'), { statusCode: 400 });
		segmentType = hlsSegmentType(segmentType);
		if (!this.mirakurun || typeof this.mirakurun.getServiceStream !== 'function') throw new Error('Mirakurun is unavailable');

		const id = crypto.randomBytes(24).toString('hex');
		const directory = path.join(this.liveRoot, id);
		fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
		const session = {
			id,
			channelId: String(channelId),
			directory,
			lastAccess: this.now(),
			segmentType,
			stream: null,
			child: null,
			stopping: false,
			ready: false
		};
		this.live.set(id, session);
		this.writeLog('live session=' + id + ' channel=' + channelId + ' profile=compat segment=' + segmentType + ' creating');

		try {
			session.stream = await this.mirakurun.getServiceStream(parseInt(channelId, 36), true);
			if (session.stopping) throw new Error('session stopped');
			const encoding = await this.resolveEncoding();
			if (session.stopping) throw new Error('session stopped');
			this.writeLog('live session=' + id + ' transcode=' + encoding.name);
			const args = buildLiveHlsArgs(directory, segmentType, encoding);
			session.child = this.spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
			this.writeLog('live session=' + id + ' ffmpeg pid=' + session.child.pid);
			if (!session.child.stderr) session.child.stderr = new PassThrough();
			session.child.stderr.on('data', chunk => {
				const message = String(chunk).trim();
				if (message) this.writeLog('live session=' + id + ' ffmpeg: ' + message);
			});
			session.child.once('error', error => {
				this.writeLog('live session=' + id + ' ffmpeg error=' + error.message);
				this.stopLiveSession(id, 'ffmpeg error');
			});
			session.child.once('exit', (code, signal) => {
				this.writeLog('live session=' + id + ' ffmpeg exit code=' + code + ' signal=' + signal);
				if (!session.stopping) this.stopLiveSession(id, 'ffmpeg exit');
			});
			session.stream.once('error', error => {
				this.writeLog('live session=' + id + ' input error=' + error.message);
				this.stopLiveSession(id, 'input error');
			});
			session.stream.pipe(session.child.stdin);
			await this.waitForPlaylist(session);
			session.ready = true;
			this.writeLog('live session=' + id + ' ready');
			return { id, playlist: 'index.m3u8' };
		} catch (error) {
			this.stopLiveSession(id, 'startup failed');
			throw error;
		}
	}

	/** The encoding for a new session: the chosen profile once its check passed, else software. */
	async resolveEncoding() {
		let config;
		try { config = this.getConfig() || {}; } catch (error) {
			this.writeLog('transcode config unreadable: ' + error.message);
			config = {};
		}
		const name = transcodeProfileName(config.transcodeProfile);
		const encoding = transcodeEncoding(name, { device: config.vaapiDevice || undefined });
		if (!TRANSCODE_PROFILES[name].vaapi) return encoding;
		const check = await this.checkTranscode(name, { device: config.vaapiDevice || undefined });
		return check.ok ? transcodeEncoding(name, { device: config.vaapiDevice || undefined, rateControl: check.rateControl, deinterlace: check.deinterlace }) : transcodeEncoding('software');
	}

	/** Converts a short generated MPEG-2 sample with the profile. A success is remembered; a failure for ten minutes. */
	checkTranscode(name, { device, force = false } = {}) {
		name = transcodeProfileName(name);
		if (!TRANSCODE_PROFILES[name].vaapi) return Promise.resolve({ ok: true, profile: name });
		const key = name + '\u0000' + (device || '');
		const cached = this.transcodeChecks.get(key);
		if (!force && cached && (cached.promise || cached.result.ok || this.now() - cached.checkedAt < 600000)) return cached.promise || Promise.resolve(cached.result);
		const entry = { promise: null, result: null, checkedAt: 0 };
		entry.promise = this.runTranscodeCheck(name, device).then(result => {
			Object.assign(entry, { promise: null, result: { ...result, profile: name }, checkedAt: this.now() });
			this.writeLog('transcode check profile=' + name + ' ' + (result.ok ? 'ok deinterlace=' + result.deinterlace + ' rate=' + result.rateControl : 'failed: ' + result.reason));
			return entry.result;
		});
		this.transcodeChecks.set(key, entry);
		return entry.promise;
	}

	runTranscodeCheck(name, device) {
		const directory = fs.mkdtempSync(path.join(this.root, 'check-'));
		const sample = path.join(directory, 'sample.ts');
		const run = (args, stdin = 'ignore') => new Promise(resolve => {
			let output = '';
			let child;
			try { child = this.spawn('ffmpeg', args, { stdio: [stdin, 'ignore', 'pipe'] }); }
			catch (error) { return resolve({ code: -1, output: error.message }); }
			const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 20000);
			if (child.stderr) child.stderr.on('data', chunk => { output = (output + chunk).slice(-4000); });
			child.once('error', error => { output += error.message; });
			child.once('exit', code => { clearTimeout(timer); resolve({ code, output }); });
		});
		const reason = output => {
			const lines = output.split('\n').map(line => line.trim()).filter(line => line && !/Last message repeated|Invalid frame dimensions 0x0/.test(line));
			// The driver's own complaint comes first; the lines after it only say that nothing was written.
			return lines.find(line => /not supported|does not support|failed to|cannot|no such|permission denied|assertion/i.test(line)) ||
				lines.slice(-2).join(' / ') || 'FFmpegが失敗しました。';
		};
		return run(['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1440x1080:rate=30000/1001', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000',
			'-t', '1', '-c:v', 'mpeg2video', '-flags', '+ilme+ildct', '-b:v', '8M', '-c:a', 'aac', '-f', 'mpegts', '-y', sample]).then(made => {
			if (made.code !== 0) return { ok: false, reason: '確認用の映像を作れませんでした: ' + reason(made.output) };
			const attempts = [['gpu', 'vbr'], ['gpu', 'cqp'], ['cpu', 'vbr'], ['cpu', 'cqp']];
			let first = null;
			const next = index => {
				if (index >= attempts.length) return { ok: false, reason: reason(first.output) };
				const [deinterlace, rateControl] = attempts[index];
				const encoding = transcodeEncoding(name, { device, rateControl, deinterlace });
				return run(['-v', 'error'].concat(encoding.input, ['-i', sample], compatCodecArgs({ encoding }), ['-f', 'null', '-'])).then(result => {
					if (result.code === 0) return { ok: true, deinterlace, rateControl };
					first = first || result;
					return next(index + 1);
				});
			};
			return next(0);
		}).finally(() => { try { fs.rmSync(directory, { recursive: true, force: true }); } catch (_) {} });
	}

	waitForPlaylist(session) {
		return new Promise((resolve, reject) => {
			const started = this.now();
			const check = () => {
				if (session.stopping) return reject(new Error('HLS session stopped before playlist was ready'));
				try {
					if (playlistReady(session.directory, session.segmentType)) return resolve();
				} catch (_) {}
				if (this.now() - started >= 20000) return reject(new Error('HLS playlist generation timed out'));
				setTimeout(check, 100);
			};
			check();
		});
	}

	getLiveAsset(channelId, sessionId, filename) {
		if (!SESSION_PATTERN.test(String(sessionId || '')) || !HLS_ASSET_PATTERN.test(String(filename || ''))) return null;
		const session = this.live.get(sessionId);
		if (!session || session.channelId !== String(channelId) || session.stopping || !session.ready) return null;
		const target = path.resolve(session.directory, filename);
		if (!target.startsWith(path.resolve(session.directory) + path.sep)) return null;
		let stat;
		try { stat = fs.statSync(target); } catch (_) { return null; }
		if (!stat.isFile()) return null;
		session.lastAccess = this.now();
		this.writeLog('live session=' + sessionId + ' asset=' + filename + ' size=' + stat.size);
		return { path: target, size: stat.size };
	}

	stopLiveSession(sessionId, reason) {
		const session = this.live.get(sessionId);
		if (!session || session.stopping) return false;
		session.stopping = true;
		this.live.delete(sessionId);
		this.writeLog('live session=' + sessionId + ' cleanup reason=' + reason);
		if (session.stream) {
			try { session.stream.unpipe(); } catch (_) {}
			try { session.stream.destroy(); } catch (_) {}
			try { if (session.stream.req) session.stream.req.abort(); } catch (_) {}
		}
		const child = session.child;
		if (child && child.exitCode === null && child.signalCode === null) {
			try { child.kill('SIGTERM'); } catch (_) {}
			const timer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					try { child.kill('SIGKILL'); } catch (_) {}
				}
			}, this.killTimeoutMs);
			if (timer.unref) timer.unref();
		}
		try { removeDirectory(session.directory, this.liveRoot); } catch (error) { this.writeLog('live cleanup failed: ' + error.message); }
		return true;
	}

	/**
	 * `follow` converts a recording still being written (chase playback), following it as it grows:
	 * `{ startedAt, plannedDuration }` (ms since epoch, seconds) gives a seekable VOD playlist of the
	 * planned length; without them an EVENT playlist is fed until `isComplete()` says it ended.
	 */
	async createRecordedHlsSession(recordedId, source, { segmentType, follow = null } = {}) {
		if (!CHANNEL_PATTERN.test(String(recordedId || ''))) {
			throw Object.assign(new Error('invalid recorded id'), { statusCode: 400 });
		}
		segmentType = hlsSegmentType(segmentType);
		const sourceStat = fs.statSync(source);
		if (!sourceStat.isFile()) throw Object.assign(new Error('recorded source is not a file'), { statusCode: 410 });
		// A finished recording of known length gets a VOD playlist; one still being written (or of
		// unknown length) keeps the progressive EVENT playlist.
		// A recording in progress with a planned length is also a VOD playlist, so that what has been
		// recorded can be sought; segments past what is recorded are waited for as the recording grows.
		const duration = follow
			? (follow.plannedDuration > 0 && follow.startedAt > 0 ? follow.plannedDuration : null)
			: this.now() - sourceStat.mtimeMs >= VOD_SETTLED_MS ? await this.probeDuration(source) : null;

		const id = crypto.randomBytes(24).toString('hex');
		const directory = path.join(this.recordedHlsRoot, id);
		fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
		const session = {
			id,
			recordedId: String(recordedId),
			source,
			directory,
			lastAccess: this.now(),
			child: null,
			segmentType,
			stopping: false,
			ready: false,
			complete: false,
			vod: null,
			follow,
			input: null,
			encoding: null
		};
		this.recordedHls.set(id, session);
		const mode = (duration ? 'vod duration=' + duration.toFixed(3) : 'event') + (follow ? ' follow' : '');
		this.writeLog('recorded HLS session=' + id + ' recorded=' + recordedId + ' profile=compat segment=' + segmentType + ' mode=' + mode + ' creating');

		try {
			session.encoding = await this.resolveEncoding();
			if (session.stopping) throw new Error('session stopped');
			this.writeLog('recorded HLS session=' + id + ' transcode=' + session.encoding.name);
			if (duration) {
				const playlist = buildVodPlaylist(duration, segmentType);
				fs.writeFileSync(path.join(directory, 'index.m3u8'), playlist.text, { mode: 0o600 });
				session.vod = { duration, count: playlist.count, run: null };
				this.startVodRun(session, 0);
				await this.waitForVodSegment(session, 0);
			} else {
				this.startEventRun(session);
				await this.waitForRecordedPlaylist(session);
			}
			session.ready = true;
			session.lastAccess = this.now();
			this.writeLog('recorded HLS session=' + id + ' ready');
			return { id, playlist: 'index.m3u8' };
		} catch (error) {
			this.stopRecordedHlsSession(recordedId, id, 'startup failed');
			throw error;
		}
	}

	spawnRecordedFfmpeg(session, args, onExit, { stdin = 'ignore' } = {}) {
		const id = session.id;
		const child = this.spawn('ffmpeg', args, { stdio: [stdin, 'ignore', 'pipe'] });
		this.writeLog('recorded HLS session=' + id + ' ffmpeg pid=' + child.pid);
		if (!child.stderr) child.stderr = new PassThrough();
		child.stderr.on('data', chunk => {
			const message = String(chunk).trim();
			if (message) this.writeLog('recorded HLS session=' + id + ' ffmpeg: ' + message);
		});
		child.once('error', error => {
			this.writeLog('recorded HLS session=' + id + ' ffmpeg error=' + error.message);
			if (session.child === child) this.stopRecordedHlsSession(session.recordedId, id, 'ffmpeg error');
		});
		child.once('exit', (code, signal) => {
			this.writeLog('recorded HLS session=' + id + ' ffmpeg exit code=' + code + ' signal=' + signal);
			if (!session.stopping) onExit(code);
		});
		session.child = child;
		return child;
	}

	startEventRun(session) {
		const follow = session.follow;
		const args = buildRecordedHlsArgs(follow ? 'pipe:0' : session.source, session.directory, session.segmentType, session.encoding);
		const child = this.spawnRecordedFfmpeg(session, args, code => {
			if (code === 0) {
				session.complete = true;
				session.lastAccess = this.now();
				this.writeLog('recorded HLS session=' + session.id + ' complete');
			} else {
				this.stopRecordedHlsSession(session.recordedId, session.id, 'ffmpeg exit');
			}
		}, { stdin: follow ? 'pipe' : 'ignore' });
		if (!follow) return;
		const input = Readable.from(readGrowingFile(session.source, { isComplete: follow.isComplete, now: this.now }), { objectMode: false });
		session.input = input;
		input.once('error', error => {
			this.writeLog('recorded HLS session=' + session.id + ' input error=' + error.message);
			this.stopRecordedHlsSession(session.recordedId, session.id, 'input error');
		});
		input.once('end', () => this.writeLog('recorded HLS session=' + session.id + ' recording complete, finishing conversion'));
		// FFmpeg closing its input early (EPIPE) is reported through its exit instead.
		if (child.stdin) {
			child.stdin.on('error', () => {});
			input.pipe(child.stdin);
		}
	}

	/** (Re)start conversion at segment `index`; the previous run is killed outright, so the
	 * segment it was writing stays a temporary file instead of being closed short. */
	startVodRun(session, index) {
		const previous = session.vod.run;
		if (previous && !previous.done) {
			previous.done = true;
			previous.superseded = true;
			try { previous.child.kill('SIGKILL'); } catch (_) {}
		}
		const run = { start: index, next: index, done: false, failed: false, superseded: false, child: null };
		session.vod.run = run;
		this.writeLog('recorded HLS session=' + session.id + ' convert from segment=' + index);
		const args = buildRecordedVodArgs(session.source, session.directory, session.segmentType, index,
			{ follow: Boolean(session.follow), encoding: session.encoding });
		run.child = this.spawnRecordedFfmpeg(session, args, code => {
			if (run.superseded) return;
			run.done = true;
			session.lastAccess = this.now();
			if (code === 0) return;
			run.failed = true;
			// A failure mid-way leaves what was converted playable; one at the very start ends the session.
			if (!this.vodSegmentExists(session, run.start)) this.stopRecordedHlsSession(session.recordedId, session.id, 'ffmpeg exit');
		});
		return run;
	}

	vodSegmentExists(session, index) {
		try {
			return fs.statSync(path.join(session.directory, segmentName(index, session.segmentType))).size > 0;
		} catch (_) {
			return false;
		}
	}

	vodRunPosition(session, run) {
		while (run.next < session.vod.count && this.vodSegmentExists(session, run.next)) run.next++;
		return run.next;
	}

	/** Wait for segment `index`, restarting the conversion there when the running one will not reach it soon. */
	/** For a recording in progress: the segment being recorded now (Infinity when the source is complete). */
	vodLiveEdge(session) {
		const follow = session.follow;
		if (!follow) return Infinity;
		return Math.floor(Math.max(0, this.now() - follow.startedAt) / 1000 / VOD_SEGMENT_SECONDS);
	}

	waitForVodSegment(session, index) {
		return new Promise((resolve, reject) => {
			const started = this.now();
			let restarted = null;
			// A segment not recorded yet takes as long as the recording needs to reach it.
			const edge = this.vodLiveEdge(session);
			const limit = VOD_WAIT_MS + (index > edge ? Math.min(10 * 60 * 1000, (index - edge) * VOD_SEGMENT_SECONDS * 1000) : 0);
			const check = () => {
				if (session.stopping) return reject(new Error('recorded HLS session stopped'));
				const initReady = session.segmentType === 'mpegts' || this.vodSegmentExistsByName(session, 'init.mp4');
				if (initReady && this.vodSegmentExists(session, index)) return resolve(true);
				const run = session.vod.run;
				const position = run ? this.vodRunPosition(session, run) : -1;
				const liveEdge = this.vodLiveEdge(session);
				const coming = run && !run.done && run.start <= index &&
					(index <= position + VOD_LOOKAHEAD_SEGMENTS || index >= liveEdge - VOD_LOOKAHEAD_SEGMENTS);
				if (!coming) {
					// Restart at most once per request, and give way when another request moved the run
					// elsewhere, so two requests far apart do not keep restarting each other.
					if (restarted) return reject(new Error(restarted === run ? 'recorded HLS conversion failed' : 'conversion moved elsewhere'));
					// Past what is recorded, convert from just before the recording's edge and let it catch up.
					restarted = this.startVodRun(session, Math.min(index, Math.max(0, liveEdge - VOD_LOOKAHEAD_SEGMENTS)));
				}
				session.lastAccess = this.now();
				if (this.now() - started >= limit) return reject(new Error('recorded HLS segment timed out'));
				setTimeout(check, 100);
			};
			check();
		});
	}

	vodSegmentExistsByName(session, filename) {
		try {
			return fs.statSync(path.join(session.directory, filename)).size > 0;
		} catch (_) {
			return false;
		}
	}

	/** Like getRecordedHlsAsset, but a VOD segment not converted yet is waited for (or converted). */
	async resolveRecordedHlsAsset(recordedId, sessionId, filename) {
		const asset = this.getRecordedHlsAsset(recordedId, sessionId, filename);
		if (asset) return asset;
		if (!SESSION_PATTERN.test(String(sessionId || '')) || !HLS_ASSET_PATTERN.test(String(filename || ''))) return null;
		const session = this.recordedHls.get(sessionId);
		if (!session || !session.vod || session.recordedId !== String(recordedId) || session.stopping || !session.ready) return null;
		const match = /^segment(\d{6})\.(m4s|ts)$/.exec(filename);
		const type = match && (match[2] === 'ts' ? 'mpegts' : 'fmp4');
		if (match && type === session.segmentType) {
			const index = Number(match[1]);
			if (index >= session.vod.count) return null;
			try { await this.waitForVodSegment(session, index); } catch (error) {
				this.writeLog('recorded HLS session=' + sessionId + ' asset=' + filename + ' unavailable: ' + error.message);
				return null;
			}
		} else if (filename === 'init.mp4' && session.segmentType !== 'mpegts') {
			try { await this.waitForVodSegment(session, session.vod.run ? session.vod.run.start : 0); } catch (_) { return null; }
		} else {
			return null;
		}
		return this.getRecordedHlsAsset(recordedId, sessionId, filename);
	}

	waitForRecordedPlaylist(session) {
		return new Promise((resolve, reject) => {
			const started = this.now();
			const check = () => {
				if (session.stopping) return reject(new Error('recorded HLS session stopped before playlist was ready'));
				try {
					if (playlistReady(session.directory, session.segmentType)) return resolve();
				} catch (_) {}
				if (this.now() - started >= 15000) return reject(new Error('recorded HLS playlist generation timed out'));
				setTimeout(check, 100);
			};
			check();
		});
	}

	getRecordedHlsAsset(recordedId, sessionId, filename) {
		if (!SESSION_PATTERN.test(String(sessionId || '')) || !HLS_ASSET_PATTERN.test(String(filename || ''))) return null;
		const session = this.recordedHls.get(sessionId);
		if (!session || session.recordedId !== String(recordedId) || session.stopping || !session.ready) return null;
		const target = path.resolve(session.directory, filename);
		if (!target.startsWith(path.resolve(session.directory) + path.sep)) return null;
		let stat;
		try { stat = fs.statSync(target); } catch (_) { return null; }
		if (!stat.isFile()) return null;
		session.lastAccess = this.now();
		this.writeLog('recorded HLS session=' + sessionId + ' asset=' + filename + ' size=' + stat.size);
		return { path: target, size: stat.size };
	}

	stopRecordedHlsSession(recordedId, sessionId, reason) {
		const session = this.recordedHls.get(sessionId);
		if (!session || session.recordedId !== String(recordedId) || session.stopping) return false;
		session.stopping = true;
		this.recordedHls.delete(sessionId);
		this.writeLog('recorded HLS session=' + sessionId + ' cleanup reason=' + reason);
		if (session.input) {
			try { session.input.unpipe(); } catch (_) {}
			try { session.input.destroy(); } catch (_) {}
		}
		const child = session.child;
		if (child && child.exitCode === null && child.signalCode === null) {
			try { child.kill('SIGTERM'); } catch (_) {}
			const timer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					try { child.kill('SIGKILL'); } catch (_) {}
				}
			}, this.killTimeoutMs);
			if (timer.unref) timer.unref();
		}
		const remove = () => {
			try { removeDirectory(session.directory, this.recordedHlsRoot); } catch (error) {
				this.writeLog('recorded HLS cleanup failed: ' + error.message);
			}
		};
		// FFmpeg can still be writing a segment; remove what it leaves once it has exited, too.
		if (child && child.exitCode === null && child.signalCode === null) child.once('exit', remove);
		try { removeDirectory(session.directory, this.recordedHlsRoot); } catch (_) {}
		if (!child || child.exitCode !== null || child.signalCode !== null) remove();
		return true;
	}

	acquireRecorded(source) {
		const sourceStat = fs.statSync(source);
		const key = crypto.createHash('sha256').update(JSON.stringify({
			path: path.resolve(source), dev: sourceStat.dev, ino: sourceStat.ino,
			size: sourceStat.size, mtimeMs: sourceStat.mtimeMs, profile: 'compat-v1'
		})).digest('hex');
		const destination = path.join(this.recordedRoot, key + '.mp4');
		let job = this.recorded.get(key);
		if (!job && fs.existsSync(destination)) {
			try {
				const now = new Date(this.now());
				fs.utimesSync(destination, now, now);
			} catch (_) {}
			job = { key, destination, clients: 0, complete: true, child: null, promise: Promise.resolve(destination) };
			this.recorded.set(key, job);
		}
		if (!job) {
			const temporary = path.join(this.recordedRoot, key + '.' + crypto.randomBytes(8).toString('hex') + '.part.mp4');
			job = { key, destination, temporary, clients: 0, complete: false, child: null, promise: null };
			job.promise = new Promise((resolve, reject) => {
				const args = buildRecordedMp4Args(source, temporary);
				job.child = this.spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
				this.writeLog('recorded cache=' + key + ' profile=compat ffmpeg pid=' + job.child.pid);
				if (!job.child.stderr) job.child.stderr = new PassThrough();
				job.child.stderr.on('data', chunk => {
					const message = String(chunk).trim();
					if (message) this.writeLog('recorded cache=' + key + ' ffmpeg: ' + message);
				});
				job.child.once('error', error => reject(error));
				job.child.once('exit', (code, signal) => {
					this.writeLog('recorded cache=' + key + ' ffmpeg exit code=' + code + ' signal=' + signal);
					if (code !== 0) return reject(new Error('FFmpeg exited with code ' + code));
					try {
						fs.renameSync(temporary, destination);
						job.complete = true;
						resolve(destination);
					} catch (error) { reject(error); }
				});
			}).catch(error => {
				this.recorded.delete(key);
				try { fs.unlinkSync(temporary); } catch (_) {}
				throw error;
			});
			this.recorded.set(key, job);
		}
		job.clients++;
		let released = false;
		return {
			promise: job.promise,
			release: () => {
				if (released) return;
				released = true;
				job.clients = Math.max(0, job.clients - 1);
				if (!job.complete && job.clients === 0 && job.child && job.child.exitCode === null && job.child.signalCode === null) {
					this.writeLog('recorded cache=' + key + ' cleanup reason=client disconnect');
					try { job.child.kill('SIGTERM'); } catch (_) {}
					const timer = setTimeout(() => {
						if (job.child.exitCode === null && job.child.signalCode === null) {
							try { job.child.kill('SIGKILL'); } catch (_) {}
						}
					}, this.killTimeoutMs);
					if (timer.unref) timer.unref();
				}
			}
		};
	}

	sendFile(request, response, filename) {
		const stat = fs.statSync(filename);
		const range = request.headers && request.headers.range;
		const parsed = range ? parseSingleRange(range, stat.size) : null;
		response.setHeader('Accept-Ranges', 'bytes');
		if (parsed && parsed.invalid) {
			response.setHeader('Content-Range', 'bytes */' + stat.size);
			response.setHeader('Content-Length', 0);
			response.head(416);
			response.end();
			return { status: 416 };
		}
		const start = parsed ? parsed.start : 0;
		const end = parsed ? parsed.end : stat.size - 1;
		const status = parsed ? 206 : 200;
		if (parsed) response.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + stat.size);
		response.setHeader('Content-Length', stat.size === 0 ? 0 : end - start + 1);
		response.head(status);
		this.writeLog('HTTP ' + status + ' file=' + path.basename(filename) + ' range=' + (range || '-'));
		if (request.method === 'HEAD' || stat.size === 0) {
			response.end();
			return { status };
		}
		const stream = fs.createReadStream(filename, { start, end });
		response.once('close', () => stream.destroy());
		stream.once('error', () => response.destroy());
		stream.pipe(response);
		return { status, stream };
	}

	close() {
		clearInterval(this.timer);
		for (const session of Array.from(this.live.values())) this.stopLiveSession(session.id, 'manager close');
		for (const session of Array.from(this.recordedHls.values())) {
			this.stopRecordedHlsSession(session.recordedId, session.id, 'manager close');
		}
		for (const job of this.recorded.values()) {
			if (!job.complete && job.child && job.child.exitCode === null && job.child.signalCode === null) {
				try { job.child.kill('SIGTERM'); } catch (_) {}
			}
		}
	}
}

function createMediaDelivery(options) {
	return new MediaDelivery(options);
}

module.exports = {
	createMediaDelivery,
	compatCodecArgs,
	transcodeEncoding,
	TRANSCODE_PROFILES,
	buildLiveHlsArgs,
	buildRecordedMp4Args,
	buildRecordedHlsArgs,
	buildRecordedVodArgs,
	buildVodPlaylist,
	readGrowingFile,
	parseSingleRange,
	SESSION_PATTERN,
	HLS_ASSET_PATTERN,
	HLS_SEGMENT_TYPES
};
