(async function () {
	'use strict';
	try {
		if (request.method !== 'GET') return response.error(405);
		if (request.type === 'mp4') {
			if (typeof libraryMedia === 'undefined') throw Object.assign(new Error('ライブラリ再生を利用するにはWUIの再起動が必要です。'), { statusCode: 503 });
			var file = await libraryMedia.find(request.param && request.param.id);
			return libraryMedia.serve(request, response, file);
		}
		if (request.param && request.param.id && /\/chapters\.json$/.test(request.url.split('?')[0])) {
			if (typeof libraryMedia === 'undefined' || !libraryMedia.chapters) throw Object.assign(new Error('ライブラリ再生を利用するにはWUIの再起動が必要です。'), { statusCode: 503 });
			var chapters = await libraryMedia.chapters(await libraryMedia.find(request.param.id));
			response.head(200);
			return response.end(JSON.stringify(Object.assign({ schemaVersion: 1 }, chapters)));
		}
		if (!seriesService || typeof seriesService.request !== 'function') return response.error(501);
		var route = request.url.split('?')[0];
		var input = request.query || {};
		var allowed = route === '/api/library.json' ? ['filter', 'page', 'q'] : route === '/api/library/detail.json' ? ['filter', 'id'] : null;
		if (!allowed) return response.error(404);
		if (Object.keys(input).some(function (key) { return allowed.indexOf(key) === -1 || typeof input[key] !== 'string'; }) ||
			route === '/api/library/detail.json' && !input.id) return response.error(400);
		var body = await seriesService.request('library', input);
		response.head(200);
		response.end(body);
	} catch (error) {
		util.log('LIBRARY API: ' + (error && error.stack || error));
		if (response.headersSent) return response.destroy();
		// The media route's head() would label the error as video/mp4.
		if (request.type === 'mp4') response.writeHead(error && error.statusCode || 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
		else response.head(error && error.statusCode || 500);
		response.end(JSON.stringify({ schemaVersion: 1, error: { message: error.message, code: error.code || 'library-api-failed' } }));
	}
})();
