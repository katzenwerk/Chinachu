(function () {
  // Deletes the files of many recordings: POST { ids } starts it, GET tells how far it is.
  function send(status, value) {
    response.head(status);
    response.end(JSON.stringify(value));
  }
  if (request.method === 'GET') return send(200, { job: recordedBatchDeletion.state() });
  var ids = request.query && request.query.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 2000 ||
      !ids.every(function (id) { return typeof id === 'string' && id && id.length <= 256; })) return response.error(400);
  try { send(202, { job: recordedBatchDeletion.start(ids) }); }
  catch (error) { send(error.statusCode || 500, { message: error.message }); }
})();
