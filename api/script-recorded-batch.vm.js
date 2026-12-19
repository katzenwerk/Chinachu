(function () {
  // A request for TS analysis or thumbnails of many recordings, from the ledger check.
  // The Operator accepts only recordings in the ledger and runs them one at a time.
  var input = request.query || {};
  var action = input.action;
  var valid = action === 'start' ? (input.kind === 'ts' || input.kind === 'thumbnail') && Array.isArray(input.ids) &&
      input.ids.length > 0 && input.ids.every(function (id) { return typeof id === 'string' && id.length <= 256; }) &&
      JSON.stringify(input.ids).length <= 48 * 1024 :  // The Operator socket takes messages up to 64 KiB.
    action === 'cancel' && typeof input.batchId === 'string';
  if (request.method !== 'POST' || !valid) return response.error(400);
  storageRefreshIpc.request({ socketPath: define.RECORDED_THUMBNAIL_SOCKET, timeoutMs: 5000 }, action === 'start' ?
    { maintenance: true, maintenanceAction: 'batch-request', kind: input.kind, ids: input.ids } :
    { maintenance: true, maintenanceAction: 'batch-cancel', batchId: input.batchId }).then(function (result) {
    response.head(action === 'start' ? 202 : 200);
    response.end(JSON.stringify(result));
  }).catch(function (error) {
    var status = Number(error.statusCode);
    response.head(status >= 400 && status <= 599 ? status : 503);
    response.end(JSON.stringify({ message: error.publicMessage || 'まとめて依頼できませんでした。' }));
  });
})();
