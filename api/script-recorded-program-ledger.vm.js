(async function () {
	'use strict';
	try {
		var input = request.query || {};
		if (Object.keys(input).some(function (name) { return ['key', 'file'].indexOf(name) === -1 || typeof input[name] !== 'string'; })) return response.error(400);
		var target = { id: String(request.param.id), key: input.key || null, file: input.file };
		if (request.method === 'DELETE' && ['absent', 'unknown', 'none'].indexOf(input.file) === -1) return response.error(400);
		var result = request.method === 'DELETE'
			? await ledgerRecords.remove(target)
			: ledgerRecords.inspect(target);
		response.head(200);
		response.end(JSON.stringify(Object.assign({ schemaVersion: 1 }, result)));
	} catch (error) {
		if (!error.statusCode) util.log('RECORD REMOVAL: ' + (error && error.stack || error));
		if (response.headersSent) return response.destroy();
		var busy = error.code === 'RESERVATION_LOCK_TIMEOUT';
		response.head(busy ? 503 : error.statusCode || 500);
		response.end(JSON.stringify({ schemaVersion: 1, error: { code: error.code || 'record-removal-failed',
			message: busy ? '台帳が使用中のため、削除できませんでした。しばらくしてからやり直してください。' :
				error.statusCode ? error.message : '台帳から削除できませんでした。サーバーのログを確認してください。' } }));
	}
})();
