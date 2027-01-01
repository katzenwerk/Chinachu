(function() {

	// Gerbera writes to the systemd journal, not to a file.
	if (request.param.name === 'gerbera') {
		if (config.dlnaThumbnailLinkEnabled !== true) return response.error(404);
		var lineCount = parseInt(request.query && request.query.lines, 10);
		lineCount = Number.isFinite(lineCount) ? Math.max(0, Math.min(300, lineCount)) : 300;
		response.head(200);
		if (typeof response.flushHeaders === 'function') response.flushHeaders();
		var journal = child_process.spawn('journalctl', ['-u', 'gerbera', '-f', '-n', String(lineCount), '-o', 'cat', '--no-pager']);
		journal.stdout.pipe(response, { end: false });
		journal.stderr.on('data', function(data) {
			// Without the right to read it, journalctl only shows an empty log and this hint.
			if (/not seeing messages|insufficient permissions/i.test(String(data))) {
				response.write('ERROR: Gerbera のログを読む権限がありません。Chinachu を動かしているユーザーを adm グループに入れて、ログインし直してください。\n');
			}
		});
		journal.once('error', function() {
			response.end('ERROR: journalctl を実行できないため、Gerbera のログを読めません。\n');
		});
		journal.once('close', function() { response.end(); });
		response.once('close', function() { journal.kill(); });
		return;
	}

	if (['wui', 'operator', 'scheduler', 'mirakurun'].indexOf(request.param.name) === -1) {
		return response.error(404);
	}

	if (request.param.name === 'mirakurun') {
		var upstream = null;
		var closed = false;
		request.once('close', function() {
			closed = true;
			if (upstream) {
				upstream.unpipe(response);
				upstream.destroy();
			}
		});
		return mirakurun.getLogStream().then(function(stream) {
			if (closed) {
				stream.destroy();
				return;
			}
			upstream = stream;
			response.head(200);
			if (typeof response.flushHeaders === 'function') response.flushHeaders();
			stream.pipe(response);
			stream.once('error', function() { if (!closed) response.end(); });
		}).catch(function() {
			if (!closed) response.error(502);
		});
	}

	let filename = "";
	switch (request.param.name) {
		case "wui":
			filename = define.WUI_LOG_FILE;
			break;
		case "scheduler":
			filename = define.SCHEDULER_LOG_FILE;
			break;
		case "operator":
			filename = define.OPERATOR_LOG_FILE;
			break;
	}

	if (!fs.existsSync(filename)) {
		response.head(204);
		response.end('');
		return;
	}

	response.head(200);

	if (!request.query || request.query.padding !== '0') {
		response.write(new Array(1024).join(' '));
	} else if (typeof response.flushHeaders === 'function') {
		response.flushHeaders();
	}

	var hasRequestedLines = request.query && request.query.lines !== undefined;
	var requestedLines = hasRequestedLines ? parseInt(request.query.lines, 10) : 100;
	var initialLines = Number.isFinite(requestedLines) ? Math.max(0, Math.min(300, requestedLines)) : 300;
	var followMode = request.query && request.query.follow === 'rotation' ? '-F' : '-f';
	var tailf = child_process.spawn('tail', [followMode, '-n', String(initialLines), filename]);
	children.push(tailf.pid);

	tailf.stdout.pipe(response);

	tailf.on('exit', function(code) {
		response.end();
	});

	request.on('close', function() {
		tailf.kill('SIGKILL');
	});

})();
