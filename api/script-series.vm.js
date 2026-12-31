(async function () {
	'use strict';
	if (!seriesService || typeof seriesService.request !== 'function') return response.error(501);
	try {
		var route = request.url.split('?')[0];
		var input = request.query || {};
		if (route === '/api/series/rename.json') {
			if (request.method !== 'POST') return response.error(405);
			if (!['rename-preview', 'rename-run', 'rename-state', 'rename-cancel', 'gather-preview', 'gather-run'].includes(input.action)) return response.error(400);
			if (typeof recordedFolderJobs === 'undefined' || typeof recordedFolderJobs.validRenameFormat !== 'function') {
				throw Object.assign(new Error('ファイル名整理を利用するにはWUIの更新が必要です。'), { statusCode: 503 });
			}
			var result = await recordedFolderJobs.request(input);
			response.head(200);
			return response.end(JSON.stringify(result));
		}
		var command;
		var views = { '/api/series.json': 'full', '/api/series/overview.json': 'overview',
			'/api/series/detail.json': 'series', '/api/series/attention.json': 'attention',
			'/api/series/event.json': 'event', '/api/series/events.json': 'events' };
		if (views[route]) {
			if (request.method !== (views[route] === 'events' ? 'POST' : 'GET')) return response.error(405);
			command = 'view';
			input = Object.assign({}, input, { mode: views[route], includeLibrary: true });
		} else if (route === '/api/series/status.json') command = 'status';
		else if (route === '/api/series/repeats.json') command = 'repeats';
		else if (route === '/api/series/dictionary.json') command = input.browse === '1' ? 'browseDictionary' : 'dictionary';
		else if (route === '/api/series/search.json') {
			if (typeof input.q !== 'string') return response.error(400);
			command = 'searchTitles';
		} else if (route === '/api/series/local.json') command = request.method === 'GET' ? 'listLocalSeries' : request.method === 'DELETE' ? 'removeLocalSeries' : 'createLocalSeries';
		else if (route === '/api/series/preview.json') command = 'previewManualSelection';
		else if (route === '/api/series/mp4-override.json') {
			if (request.method !== 'POST') return response.error(405);
			command = 'setMp4Override';
		} else if (route === '/api/series/override.json') command = request.method === 'DELETE' ? 'removeManualOverride' : 'setManualOverride';
		else if (route === '/api/series/override-bulk.json') command = 'setManualOverrides';
		else if (route === '/api/series/work-rule.json') command = 'removeWorkRule';
		else if (route === '/api/series/hidden.json') command = 'setSeriesHidden';
		else return response.error(404);
		var body = await seriesService.request(command, input);
		response.head(200);
		response.end(body);
	} catch (error) {
		util.log('SERIES API: ' + (error && error.stack || error));
		response.head(error && error.statusCode || 500);
		response.end(JSON.stringify({ schemaVersion: 1, error: { message: error.message, code: error.code || 'series-api-failed', contextToken: error.contextToken || null, currentContext: error.currentContext || null } }));
	}
})();
