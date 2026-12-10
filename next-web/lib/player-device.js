export function isIPhoneOrIPad(nav) {
	return Boolean(nav && (/\b(?:iPhone|iPad)\b/i.test(nav.userAgent || '') ||
		((nav.platform === 'MacIntel' || /\bMacintosh\b/i.test(nav.userAgent || '')) && nav.maxTouchPoints > 1)));
}

/** Desktop browsers other than Safari, where FFmpeg compatible playback is not offered. */
export function isDesktopNonSafariEnvironment(nav) {
	if (!nav) return false;
	const userAgent = String(nav.userAgent || '');
	const vendor = String(nav.vendor || '');
	const userAgentData = nav.userAgentData || null;
	const platform = String(userAgentData && userAgentData.platform || nav.platform || '');
	const mobileOrTv = userAgentData && userAgentData.mobile === true ||
		/(?:Android|Mobile|Silk|Kindle|KF[A-Z0-9]+|AFT[A-Z0-9]*|Smart-?TV|SMART-TV|HbbTV|Tizen|Web0S|WebOS|NetCast)/i.test(userAgent);
	if (mobileOrTv) return false;

	const safari = /Safari\//.test(userAgent) && /Apple Computer/i.test(vendor) &&
		!/(?:Chrome|Chromium|CriOS|Edg|EdgiOS|OPR|FxiOS|Firefox)/i.test(userAgent);
	if (safari) return false;

	return /(?:Windows|Win32|Win64|MacIntel|macOS|Linux|Chrome OS)/i.test(platform) ||
		/(?:Windows NT|Macintosh|X11|CrOS)/i.test(userAgent);
}
