(function() {
	var channel = null;

	data.schedule.forEach(function(item) {
		if (item.id === request.param.chid) channel = item;
	});
	if (channel === null) return response.error(404);
	if (!data.status.feature.streamer) return response.error(403);
	if (request.query.profile !== 'compat') return response.error(400);
	// segment=ts asks for MPEG-TS segments (Chromium's built-in HLS); omitted keeps fMP4.
	if (request.query.segment !== undefined && request.query.segment !== 'ts') return response.error(400);
	var segmentType = request.query.segment === 'ts' ? 'mpegts' : 'fmp4';

	mediaDelivery.createLiveSession(channel.id, { segmentType: segmentType }).then(function(session) {
		var base = './watch-hls/' + encodeURIComponent(session.id) + '/';
		response.head(200);
		response.end(JSON.stringify({
			session: session.id,
			playlist: base + session.playlist,
			close: './watch-hls/' + encodeURIComponent(session.id) + '.json'
		}));
	}).catch(function(error) {
		util.log('[media-delivery] live startup failed channel=' + channel.id + ': ' + error.message);
		if (!response.headersSent) response.error(error.statusCode || 503);
	});
}());
