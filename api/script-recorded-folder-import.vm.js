(function () {
  var input = request.query || {};
  // GET reads the files the last import left unregistered; every other action is a POST.
  if (request.method === 'GET') {
    if (Object.keys(input).length) return response.error(400);
    storageRefreshIpc.request({ socketPath: define.RECORDED_THUMBNAIL_SOCKET, timeoutMs: 5000, maxBytes: 4 * 1024 * 1024 },
      { maintenance: true, maintenanceAction: 'folder-import-unregistered' }).then(function (result) {
      response.head(200);
      response.end(JSON.stringify(result));
    }).catch(function (error) {
      var status = Number(error.statusCode);
      response.head(status >= 400 && status <= 599 ? status : 503);
      response.end(JSON.stringify({ message: error.publicMessage || '未登録のファイルを取得できませんでした。' }));
    });
    return;
  }
  var action = input.action;
  if (request.method !== 'POST' || ['start-all', 'pause', 'resume', 'approve', 'end', 'retry-ffprobe', 'retry-match'].indexOf(action) === -1 ||
      Object.keys(input).some(function (key) { return key !== 'action' && key !== 'jobId' && !((key === 'kinds' || key === 'destinations') && action === 'start-all'); }) ||
      // The recording destinations on one disk (a storage card); the Operator accepts only configured ones.
      input.destinations !== undefined && !(Array.isArray(input.destinations) && input.destinations.length && input.destinations.length <= 64 &&
        input.destinations.every(function (value) { return typeof value === 'string' && value.length > 0 && value.length <= 4096; })) ||
      input.kinds !== undefined && !(Array.isArray(input.kinds) && input.kinds.length && input.kinds.length <= 2 &&
        input.kinds.every(function (kind) { return kind === 'ts' || kind === 'mp4'; }))) return response.error(400);
  (action === 'start-all' ? fileImport.start({ kinds: input.kinds, destinations: input.destinations }) :
    storageRefreshIpc.request({ socketPath: define.RECORDED_THUMBNAIL_SOCKET, timeoutMs: 5000 }, {
      maintenance: true,
      maintenanceAction: 'folder-import-' + action,
      jobId: input.jobId
    })).then(function (result) {
    response.head(action === 'start-all' ? 202 : 200);
    response.end(JSON.stringify(result));
  }).catch(function (error) {
    var status = Number(error.statusCode);
    response.head(status >= 400 && status <= 599 ? status : 503);
    response.end(JSON.stringify({ message: error.publicMessage || 'フォルダ取り込みを操作できませんでした。' }));
  });
})();
