(function () {
  // Releases newer than the running version, for the sidebar mark and the notice.
  return checkRelease().then(function (report) {
    response.head(200);
    response.end(JSON.stringify(report));
  }).catch(function () {
    response.error(502);
  });
})();
