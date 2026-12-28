(async function () {
	'use strict';
	try {
		if (request.method === 'DELETE' && request.param && request.param.id && /\/ledger\.json$/.test(request.url.split('?')[0])) {
			var removal = await libraryMedia.unregister(request.param.id);
			response.head(200);
			return response.end(JSON.stringify(Object.assign({ schemaVersion: 1 }, removal)));
		}
		if (request.param && request.param.id && /\/maintenance\.json$/.test(request.url.split('?')[0])) {
			var maintenance = request.method === 'POST' ? await libraryMedia.maintenance.request(request.param.id, request.query || {}) :
				await libraryMedia.maintenance.state(request.param.id);
			response.head(200);
			return response.end(JSON.stringify(maintenance));
		}
		if (request.method !== 'GET') return response.error(405);
		if (request.type === 'mp4') {
			if (typeof libraryMedia === 'undefined') throw Object.assign(new Error('ライブラリ再生を利用するにはWUIの再起動が必要です。'), { statusCode: 503 });
			var file = await libraryMedia.find(request.param && request.param.id);
			return libraryMedia.serve(request, response, file);
		}
		if (request.type === 'jpg') {
			var thumbnail = await libraryMedia.thumbnail(request.param && request.param.id);
			if (!thumbnail?.length) return response.error(404);
			response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': thumbnail.length,
				'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
			return response.end(thumbnail);
		}
		if (request.param && request.param.id && /\/chapters\.json$/.test(request.url.split('?')[0])) {
			if (typeof libraryMedia === 'undefined' || !libraryMedia.chapters) throw Object.assign(new Error('ライブラリ再生を利用するにはWUIの再起動が必要です。'), { statusCode: 503 });
			var chapters = await libraryMedia.chapters(await libraryMedia.find(request.param.id));
			response.head(200);
			return response.end(JSON.stringify(Object.assign({ schemaVersion: 1 }, chapters)));
		}
		var route = request.url.split('?')[0];
		var input = request.query || {};
		if (route === '/api/library/summary.json') {
			if (Object.keys(input).length) return response.error(400);
			var counts = await librarySummary();
			response.head(200);
			return response.end(JSON.stringify({ schemaVersion: 1, counts: counts }));
		}
		if (route === '/api/library/files.json') {
			var fields = ['view', 'kind', 'storage', 'folder', 'q', 'page', 'id'];
			if (Object.keys(input).some(function (key) { return fields.indexOf(key) === -1 || typeof input[key] !== 'string'; })) return response.error(400);
			var files = await libraryFiles(input);
			response.head(200);
			return response.end(JSON.stringify(Object.assign({ schemaVersion: 1 }, files)));
		}
		if (!seriesService || typeof seriesService.request !== 'function') return response.error(501);
		if (request.param?.id && route.endsWith('/series.json')) {
			var context = await seriesService.request('library', { fileId: request.param.id });
			response.head(200);
			return response.end(context);
		}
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
		// The media routes serve JSON errors even though their successful responses are binary.
		if (request.type === 'mp4' || request.type === 'jpg') response.writeHead(error && error.statusCode || 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
		else response.head(error && error.statusCode || 500);
		response.end(JSON.stringify({ schemaVersion: 1, error: { message: error.message, code: error.code || 'library-api-failed' } }));
	}
})();
