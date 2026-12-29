// With start and end, only the recordings overlapping that span. Those without
// usable times are included, as they cannot be told to lie outside it.
function recordedBetween(start, end) {
	return data.recorded.filter(function(program) {
		var from = Number(program.start);
		var to = Number(program.end) > from ? Number(program.end) : from + Number(program.seconds) * 1000;
		return !(from > 0 && to > from) || from < end && to > start;
	});
}

switch (request.method) {
case 'GET':
	var query = request.query || {};
	var recorded = data.recorded;
	if (typeof query.start !== 'undefined' || typeof query.end !== 'undefined') {
		if (!(Number(query.end) > Number(query.start))) {
			response.error(400);
			break;
		}
		recorded = recordedBetween(Number(query.start), Number(query.end));
	}
	response.head(200);
	// Keep the VM script usable until a later WUI restart provides the sender.
	if (typeof sendJsonArray === 'function') sendJsonArray(response, recorded);
	else response.end(JSON.stringify(recorded));
	break;

case 'PUT':
	try {
		data.recorded = reservationStore.updateArrayAtomic(define.RECORDED_DATA_FILE, function(current) {
			return current.filter(function(a) { return fs.existsSync(a.recorded); });
		});
	} catch (error) {
		response.error(500);
		break;
	}
	
	response.head(200);
	response.end(JSON.stringify(data.recorded, null, '  '));
	break;
}
