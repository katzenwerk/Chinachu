(function() {
	response.head(200);
	response.end(JSON.stringify(getDramaDictionaryStatus()));
})();
