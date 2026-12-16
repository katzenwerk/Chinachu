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
      Object.keys(input).some(function (key) { return key !== 'action' && key !== 'jobId' && !(key === 'kinds' && action === 'start-all'); }) ||
      input.kinds !== undefined && !(Array.isArray(input.kinds) && input.kinds.length && input.kinds.length <= 2 &&
        input.kinds.every(function (kind) { return kind === 'ts' || kind === 'mp4'; }))) return response.error(400);
  storageRefreshIpc.request({ socketPath: define.RECORDED_THUMBNAIL_SOCKET, timeoutMs: 5000 }, {
    maintenance: true,
    maintenanceAction: 'folder-import-' + action,
    jobId: input.jobId,
    kinds: input.kinds
  }).then(function (result) {
    response.head(action === 'start-all' ? 202 : 200);
    response.end(JSON.stringify(result));
  }).catch(function (error) {
    var status = Number(error.statusCode);
    response.head(status >= 400 && status <= 599 ? status : 503);
    response.end(JSON.stringify({ message: error.publicMessage || 'フォルダ取り込みを操作できませんでした。' }));
  });
})();
