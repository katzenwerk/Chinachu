(function() {

	// Logos are service resources, including services excluded from the schedule.
	var chid = request.param.chid;
	var serviceId = parseInt(chid, 36);
	if (!/^[0-9a-z]+$/i.test(chid) || !Number.isSafeInteger(serviceId) || serviceId <= 0) return response.error(404);

	switch (request.type) {
		case 'png':
			// get logo
			mirakurun.getLogoImage(serviceId)
				.then(buffer => {
					// Logos rarely change; the browser keeps them for a day instead of asking again.
					response.writeHead(200, { 'Content-Type': 'image/png',
						'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
					response.end(buffer, 'binary');
				})
				.catch(err => {
					if (err.req) {
						return response.error(err.statusCode);
					} else {
						return response.error(503);
					}
				});
			break;
	}//<--switch
}());
