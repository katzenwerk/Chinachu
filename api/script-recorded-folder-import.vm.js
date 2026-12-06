(function () {
  var input = request.query || {};
  var action = request.method === 'GET' ? 'destinations' : input.action;
  if (request.method !== 'GET' && (request.method !== 'POST' ||
      ['start', 'pause', 'resume', 'approve', 'end'].indexOf(action) === -1)) return response.error(400);
  storageRefreshIpc.request({ socketPath: define.RECORDED_THUMBNAIL_SOCKET, timeoutMs: 5000 }, {
    maintenance: true,
    maintenanceAction: 'folder-import-' + action,
    destination: input.destination,
    subfolder: input.subfolder,
    jobId: input.jobId
  }).then(function (result) {
    response.head(action === 'start' ? 202 : 200);
    response.end(JSON.stringify(result));
  }).catch(function (error) {
    var status = Number(error.statusCode);
    response.head(status >= 400 && status <= 599 ? status : 503);
    response.end(JSON.stringify({ message: error.publicMessage || 'フォルダ取り込みを操作できませんでした。' }));
  });
})();
