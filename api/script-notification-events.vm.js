(function () {
  // Recent recording failures, aborts and TS analysis findings, for the page's toasts.
  // The same moments as the external notifications, whatever the external settings are.
  if (request.method !== 'GET') return response.error(405);
  try {
    var body = JSON.stringify({ events: externalNotification.readWuiEvents(define.REPOSITORY_ROOT) });
    response.head(200);
    response.end(body);
  } catch (error) {
    response.error(500);
  }
})();
