(async function () {
	'use strict';
	// Server transcode of a library MP4, for browsers that cannot play the file as it is.
	// The same conversion as recorded programmes: an HLS session, or a whole-file compat MP4.
	try {
		if (typeof libraryMedia === 'undefined') throw Object.assign(new Error('ライブラリ再生を利用するにはWUIの再起動が必要です。'), { statusCode: 503 });
		if (!data.status.feature.streamer) return response.error(403);
		var id = request.param && request.param.id;
		var session = request.param && request.param.session;
		if (session && request.param.asset) {
			if (request.method !== 'GET' && request.method !== 'HEAD') return response.error(405);
			var asset = await mediaDelivery.resolveRecordedHlsAsset(id, session, request.param.asset + '.' + request.type);
			if (response.headersSent || response.writableEnded) return;
			if (!asset) return response.error(404);
			return mediaDelivery.sendFile(request, response, asset.path);
		}
		if (session) {
			if (request.method !== 'DELETE') return response.error(405);
			if (!mediaDelivery.stopRecordedHlsSession(id, session, 'client close')) return response.error(404);
			response.head(200);
			return response.end(JSON.stringify({ stopped: true }));
		}
		if (request.method !== 'GET' && !(request.method === 'HEAD' && request.type === 'mp4')) return response.error(405);
		if (request.query.profile !== 'compat') return response.error(400);
		// Only a registered ID: the path comes from the ledger.
		var file = await libraryMedia.find(id);
		if (request.type === 'mp4') {
			var cache = mediaDelivery.acquireRecorded(file.real);
			var closed = false;
			var release = function () {
				if (closed) return;
				closed = true;
				cache.release();
			};
			response.once('close', release);
			response.once('finish', release);
			var filename = await cache.promise;
			if (!closed) mediaDelivery.sendFile(request, response, filename);
			return;
		}
		if (request.query.segment !== undefined && request.query.segment !== 'ts') return response.error(400);
		var created = await mediaDelivery.createRecordedHlsSession(id, file.real, { segmentType: request.query.segment === 'ts' ? 'mpegts' : 'fmp4' });
		var base = './watch-hls/' + encodeURIComponent(created.id);
		response.head(200);
		response.end(JSON.stringify({ session: created.id, playlist: base + '/' + created.playlist, close: base + '.json' }));
	} catch (error) {
		util.log('LIBRARY WATCH API: ' + (error && error.stack || error));
		if (response.headersSent) return response.destroy();
		response.writeHead(error && error.statusCode || 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
		response.end(JSON.stringify({ schemaVersion: 1, error: { message: error.message, code: error.code || 'library-watch-failed' } }));
	}
})();
