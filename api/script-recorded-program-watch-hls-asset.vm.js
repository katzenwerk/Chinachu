(function() {
	var filename = request.param.asset + '.' + request.type;
	// VOD sessions convert a segment on request, so the asset may need to be waited for.
	mediaDelivery.resolveRecordedHlsAsset(request.param.id, request.param.session, filename).then(function(asset) {
		if (response.headersSent || response.writableEnded) return;
		if (!asset) return response.error(404);
		mediaDelivery.sendFile(request, response, asset.path);
	}).catch(function() {
		if (!response.headersSent) response.error(503);
	});
}());
