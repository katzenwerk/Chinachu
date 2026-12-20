// Tries a transcode profile on a short generated sample, so the settings can tell whether it works here.
var query = request.query || {};
var profile = String(query.profile || '');
var device = typeof query.device === 'string' && /^\/dev\/dri\/renderD[0-9]{1,4}$/.test(query.device) ? query.device : undefined;
if (typeof mediaDelivery.checkTranscode !== 'function') {
	response.head(409);
	response.end(JSON.stringify({ error: 'restart_required', message: 'WUIを再起動してください。' }));
} else if (!Object.prototype.hasOwnProperty.call(mediaDelivery.transcodeProfiles, profile)) {
	response.head(400);
	response.end(JSON.stringify({ error: 'invalid_profile', message: '変換方式の指定が不正です。' }));
} else {
	mediaDelivery.checkTranscode(profile, { device: device, force: true }).then(function (result) {
		response.head(200);
		response.end(JSON.stringify(result));
	}).catch(function (error) {
		response.head(500);
		response.end(JSON.stringify({ ok: false, reason: error.message }));
	});
}
