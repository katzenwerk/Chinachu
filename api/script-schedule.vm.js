var mtime = fs.statSync(define.SCHEDULE_DATA_FILE).mtime;
var cached = scheduleResponse();
var deflate = request.encoding === 'deflate';
var etag = deflate ? cached.deflatedEtag : cached.etag;

response.setHeader('last-modified', new Date(mtime).toUTCString());
response.setHeader('etag', etag);
response.setHeader('vary', 'Accept-Encoding');

// The ETag follows the served data; Last-Modified stays for clients that only send If-Modified-Since.
var noneMatch = request.headers['if-none-match'];
var notModified = noneMatch ?
	noneMatch.split(',').some(function (tag) { return tag.trim().replace(/^W\//, '') === etag || tag.trim() === '*'; }) :
	request.headers['if-modified-since'] === new Date(mtime).toUTCString();

if (notModified) {
	response.head(304);
	response.end();
} else if (deflate) {
	cached.deflated().then(function (buffer) {
		response.setHeader('content-encoding', 'deflate');
		response.setHeader('content-length', buffer.length);
		response.head(200);
		response.end(request.method === 'GET' ? buffer : undefined);
	}, function () {
		response.error(500);
	});
} else {
	// Kept deflated in memory; make sure that is done, so the plain body is not kept for it.
	cached.identity().then(function (buffer) {
		cached.deflated().catch(function () {});
		response.setHeader('content-length', buffer.length);
		response.head(200);
		response.end(request.method === 'GET' ? buffer : undefined);
	}, function () {
		response.error(500);
	});
}
