(function() {
	if (request.query.profile !== 'compat') return response.error(400);
	// segment=ts asks for MPEG-TS segments (Chromium's built-in HLS); omitted keeps fMP4.
	if (request.query.segment !== undefined && request.query.segment !== 'ts') return response.error(400);
	var segmentType = request.query.segment === 'ts' ? 'mpegts' : 'fmp4';
	// Both ledgers are in memory; the match cache reads its file again only when that has changed.
	var program = matchDetailResolver.resolveRecordedProgram(request.param.id, matchCache.getItems(), data).program;
	if (program === null) return response.error(404);
	if (program._recordedDeleted || program.fileMissing) return response.error(410);
	if (program.tuner && program.tuner.isScrambling) return response.error(409);
	if (!program.recorded || !fs.existsSync(program.recorded)) {
		if (typeof noteMissingRecording === 'function') noteMissingRecording(program.id);
		return response.error(410);
	}

	mediaDelivery.createRecordedHlsSession(request.param.id, program.recorded, { segmentType: segmentType }).then(function(session) {
		var base = './watch-hls/' + encodeURIComponent(session.id) + '/';
		response.head(200);
		response.end(JSON.stringify({
			session: session.id,
			playlist: base + session.playlist,
			close: './watch-hls/' + encodeURIComponent(session.id) + '.json'
		}));
	}).catch(function(error) {
		util.log('[media-delivery] recorded HLS startup failed recorded=' + request.param.id + ': ' + error.message);
		if (!response.headersSent) response.error(error.statusCode || 503);
	});
}());
