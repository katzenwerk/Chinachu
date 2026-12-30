(function() {
  if (request.type !== 'json') return response.error(415);
  var monitor = request.method === 'GET' && String(request.query && request.query.monitor || '');
  var recordingJobsOnly = monitor === 'series';
  var action = (monitor === '1' || recordingJobsOnly)
    ? 'monitor-status' : 'auto-status';
  if (request.method === 'POST') {
    action = request.query && request.query.action;
    if (['auto-pause', 'auto-resume', 'thumbnail-auto-pause', 'thumbnail-auto-resume',
        'postprocess-hold', 'postprocess-release'].indexOf(action) === -1) return response.error(400);
  } else if (request.method !== 'GET') {
    return response.error(405);
  }
  // Uses the authenticated WUI API and the existing private Operator IPC.
  storageRefreshIpc.request({ socketPath: define.RECORDED_THUMBNAIL_SOCKET, timeoutMs: 5000, maxBytes: 1024 * 1024 },
    { maintenance: true, action: 'status', maintenanceAction: action, recordingJobsOnly: recordingJobsOnly })
    .then(function(result) {
      if (!result || (recordingJobsOnly ? result.recordingJobsVersion !== 1 : action === 'monitor-status' ? result.monitorVersion !== 1 :
          action.indexOf('thumbnail-auto-') === 0 ? result.autoThumbnailVersion !== 1 :
          action.indexOf('postprocess-') === 0 ? result.postProcessingHoldVersion !== 1 : result.autoAnalysisVersion !== 1)) {
        response.head(503);
        response.end(JSON.stringify({ message: 'Operatorは自動TS解析に未対応です。' }));
        return;
      }
      response.head(200);
      response.end(JSON.stringify(monitor === '1' ? fileImport.overlay(result) : result));
    }).catch(function(error) {
      var status = Number(error.statusCode);
      if (!status || status < 400 || status > 599) status = 503;
      response.head(status);
      response.end(JSON.stringify({ message: error.publicMessage || '自動TS解析の状態を取得できません。' }));
    });
})();
