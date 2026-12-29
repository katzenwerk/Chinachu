'use strict';

const { Readable, pipeline } = require('node:stream');

const ROWS = 200;

function* chunks(rows) {
	yield '[';
	for (let i = 0; i < rows.length; i += ROWS) yield (i ? ',' : '') + JSON.stringify(rows.slice(i, i + ROWS)).slice(1, -1);
	yield ']';
}

// Sends the same text as JSON.stringify(rows) a part at a time. The recorded ledger is tens of
// megabytes with thousands of recordings, and every open page reads it again when it changes.
function sendJsonArray(response, rows) {
	pipeline(Readable.from(chunks(rows), { highWaterMark: 1 }), response, () => {});
}

module.exports = { sendJsonArray };
