// Server FFmpeg HLS of a recording still being written (chase playback with the transcode engine).
// The session's assets and close are served by /api/recorded/:id/watch-hls/:session/...
(function() {
	function readLedger(file) {
		var value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
		if (!Array.isArray(value)) throw new Error('invalid ledger');
		return value;
	}
	function find(list, id) {
		var rows = list.filter(function(p) { return String(p.id) === id; });
		return rows.length === 1 ? rows[0] : null;
	}

	if (!data.status.feature.filer || !data.status.feature.streamer) return response.error(403);
	if (request.query.profile !== 'compat') return response.error(400);
	// segment=ts asks for MPEG-TS segments (Chromium's built-in HLS); omitted keeps fMP4.
	if (request.query.segment !== undefined && request.query.segment !== 'ts') return response.error(400);
	var segmentType = request.query.segment === 'ts' ? 'mpegts' : 'fmp4';
	var id = String(request.param.id);
	var query = request.query || {};
	var program;
	try {
		program = find(readLedger(define.RECORDING_DATA_FILE), id);
	} catch (_) {
		return response.error(503);
	}
	// Only a recording in progress; a finished one is played through /api/recorded/:id/watch-hls.
	if (!program) return response.error(404);
	var started = Number(program.operatorRecordingStart);
	if (!Number.isFinite(started) || started <= 0 || !program.recorded) return response.error(503);
	if ((query.recordingStart && String(started) !== String(query.recordingStart)) ||
		(query.programStart && String(program.start) !== String(query.programStart))) return response.error(409);
	if (program.fileMissing || program._recordedDeleted || (program.tuner && program.tuner.isScrambling)) return response.error(409);
	if (typeof program.recorded !== 'string' || !fs.existsSync(program.recorded)) return response.error(503);

	// The recording is complete once it has left the recording ledger and its recorded row is final.
	function isComplete() {
		try {
			if (find(readLedger(define.RECORDING_DATA_FILE), id)) return false;
			var saved = find(readLedger(define.RECORDED_DATA_FILE), id);
			if (!saved || Number(saved.operatorRecordingStart) !== started) return true;
			return Boolean(saved.operatorRecordingEnd) && saved.operatorResumePending !== true &&
				Date.now() - Number(saved.operatorRecordingEnd) >= 2000;
		} catch (_) {
			return false;
		}
	}

	mediaDelivery.createRecordedHlsSession(id, program.recorded, {
		segmentType: segmentType,
		follow: {
			startedAt: started,
			// The playlist covers the recording up to the programme's scheduled end, so the part
			// already recorded can be sought; a recording extended past it ends at that length.
			plannedDuration: Math.max(Number(program.end) - started, Date.now() - started + 60000) / 1000,
			isComplete: function() { return Promise.resolve(isComplete()); }
		}
	}).then(function(session) {
		var base = '../../recorded/' + encodeURIComponent(id) + '/watch-hls/' + encodeURIComponent(session.id);
		response.setHeader('cache-control', 'no-store');
		response.head(200);
		response.end(JSON.stringify({
			session: session.id,
			playlist: base + '/' + session.playlist,
			close: base + '.json'
		}));
	}).catch(function(error) {
		util.log('[media-delivery] chase HLS startup failed recording=' + id + ': ' + error.message);
		if (!response.headersSent) response.error(error.statusCode || 503);
	});
}());
