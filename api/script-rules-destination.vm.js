(function() {

	// { ruleUids, recordedDirId } changes where the programmes of these rules will be recorded; '' is the default folder.
	if (!/^application\/json/.test(request.headers['content-type'] || '')) return response.error(400);

	try {
		// The page lists the folders of the saved settings, also before WUI is restarted.
		var saved = JSON.parse(fs.readFileSync(define.CONFIG_FILE, 'utf8'));
		var result = ruleStore.setDestination(define.RULES_FILE, request.query.ruleUids, request.query.recordedDirId, saved.recordedDirs);
		ruleStore.replaceMemory(data.rules, result.rules);
		response.head(200);
		response.end(JSON.stringify({ changed: result.value }));
	} catch (error) {
		response.error(ruleStore.httpStatus(error));
	}

})();
