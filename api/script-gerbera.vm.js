(function() {

	// url: the page of Gerbera, or null when it does not answer.
	// installed: false when this computer has no Gerbera, so that there is no log to read either.
	if (!findGerbera) return response.error(404);

	function send(url, installed) {
		response.head(200);
		response.end(JSON.stringify({ url: url, installed: installed }));
	}

	findGerbera().then(function(url) {
		if (url) return send(url, true);
		child_process.execFile('systemctl', ['show', 'gerbera.service', '-p', 'LoadState', '--value'], function(error, stdout) {
			send(null, !error && stdout.trim() !== 'not-found');
		});
	}).catch(function(error) {
		util.log(error);
		response.error(500);
	});

})();
