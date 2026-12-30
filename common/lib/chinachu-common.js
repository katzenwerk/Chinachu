/*!
 *  Chinachu Common Module (node-chinachu-common)
 *
 *  Copyright (c) 2012 Yuki KAN and Chinachu Project Contributors
 *  http://chinachu.akkar.in/
**/
/*jslint node:true, nomen:true, plusplus:true, regexp:true, vars:true, continue:true */
'use strict';

var fs         = require('fs');
var path       = require('path');
var crypto     = require('crypto');
var dateFormat = require('dateformat').default;

var DATEFORMAT_TOKEN = /d{1,4}|D{3,4}|m{1,4}|yy(?:yy)?|([HhMsTt])\1?|W{1,2}|[LlopSZN]|"[^"]*"|'[^']*'/g;
var LEGACY_MILLISECOND_MARKER = '\u0000chinachu-dateformat-L\u0000';

// dateformat 1.0.12 rounded the two-digit millisecond token while 5.x truncates it.
// Keep the old recordedFormat result without changing quoted literal text.
var formatRecordedDate = function (date, mask) {
	var legacyMask = String(mask).replace(DATEFORMAT_TOKEN, function (token) {
		return token === 'L' ? "'" + LEGACY_MILLISECOND_MARKER + "'" : token;
	});
	var milliseconds = String(Math.round(date.getMilliseconds() / 10));

	while (milliseconds.length < 2) {
		milliseconds = '0' + milliseconds;
	}

	return dateFormat(date, legacyMask).split(LEGACY_MILLISECOND_MARKER).join(milliseconds);
};

exports.jsonWatcher = function (filepath, callback, option) {
	if (typeof option === 'undefined') { option = {}; }

	option.wait = option.wait || 1000;

	if (!fs.existsSync(filepath)) {
		if (option.create) {
			fs.writeFileSync(filepath, JSON.stringify(option.create));
		} else {
			callback('FATAL: `' + filepath + '` is not exists.', null, null);
			return;
		}
	}

	var parse = function (err, json) {
		if (err) {
			callback('WARN: Failed to read `' + filepath + '`. (' + err + ')', null, null);
		} else {
			try {
				// Not kept here: a ledger the caller does not hold can be freed.
				callback(null, JSON.parse(json), 'READ: `' + filepath + '` is updated.');
			} catch (e) {
				callback('WARN: `' + filepath + '` is invalid. (' + e + ')', null, null);
			}
		}
	};

	var timer = null;

	var read = function () {
		timer = null;

		// The caller already holds this content: it wrote the file itself.
		if (option.isCurrent && option.isCurrent()) { return; }

		// The caller reads the file itself and shares what it holds.
		if (option.load) {
			var loaded;
			try {
				loaded = option.load();
			} catch (e) {
				callback('WARN: `' + filepath + '` is invalid. (' + e + ')', null, null);
				return;
			}
			callback(null, loaded, 'READ: `' + filepath + '` is updated.');
			return;
		}

		fs.readFile(filepath, { encoding: 'utf8' }, parse);
	};

	if (option.now) { read(); }

	var onUpdated = function () {
		if (timer !== null) { clearTimeout(timer); }
		timer = setTimeout(read, option.wait);
	};

	// ファイル自体をwatchするとatomic rename後に旧inodeを監視し続けるため、
	// 親directoryを監視して対象basenameのeventだけを取り込む。
	var directory = path.dirname(filepath);
	var basename = path.basename(filepath);
	return fs.watch(directory, function (eventType, filename) {
		if (filename !== null && typeof filename !== 'undefined' && String(filename) !== basename) {
			return;
		}
		onUpdated();
	});
};

exports.getProgramById = function (id, array) {
	if (!array || array.length === 0) {
		return null;
	}

	if (array[0].programs) {
		array = (function () {
			var programs = [];

			array.forEach(function (ch) {
				programs = programs.concat(ch.programs);
			});

			return programs;
		}());
	}

	return (function () {
		var x = null;

		array.forEach(function (a) {
			if (a.id === id) { x = a; }
		});

		return x;
	}());
};

exports.existsTuner = function (tuners, type, callback) {
	console.error("existsTuner() has no longer used.");
	callback(false);
};

exports.existsTunerSync = function (tuners, type) {
	console.error("existsTunerSync() has no longer used.");
	return false;
};

exports.getFreeTunerSync = function (tuners, type, isEpg, priority) {
	console.error("getFreeTunerSync() has no longer used.");
	return null;
};

exports.lockTunerSync = function (tuner, priority) {
	console.error("lockTunerSync() has no longer used.");
};

exports.unlockTuner = function (tuner, callback) {
	console.error("unlockTuner() has no longer used.");
	callback();
};

exports.unlockTunerSync = function (tuner, safe) {
	console.error("unlockTunerSync() has no longer used.");
};

exports.writeTunerPidSync = function (tuner, pid, priority) {
	console.error("writeTunerPidSync() has no longer used.");
};

var Countdown = function (count, callback) {
	this.c = count;
	this.f = callback;
};

Countdown.prototype = {
	tick: function () {

		--this.c;

		if (this.c === 0) {
			this.f();
		}

		return this;
	}
};

exports.createCountdown = function (a, b) {
	return new Countdown(a, b);
};

exports.createTimeout = function (a, b) {
	return function () {
		return setTimeout(a, b);
	};
};

var DEFAULT_ENCLOSING_CHARACTER_MAP = {
	'🈀': '[ほか]',
	'🈁': '[ココ]',
	'🈂': '[サ]',
	'🈐': '[手]',
	'🈑': '[字]',
	'🈒': '[双]',
	'🈓': '[デ]',
	'🈔': '[二]',
	'🈕': '[多]',
	'🈖': '[解]',
	'🈗': '[天]',
	'🈘': '[交]',
	'🈙': '[映]',
	'🈚': '[無]',
	'🈛': '[料]',
	'🈜': '[前]',
	'🈝': '[後]',
	'🈞': '[再]',
	'🈟': '[新]',
	'🈠': '[初]',
	'🈡': '[終]',
	'🈢': '[生]',
	'🈣': '[販]',
	'🈤': '[声]',
	'🈥': '[吹]',
	'🈦': '[演]',
	'🈧': '[投]',
	'🈨': '[捕]',
	'🈩': '[一]',
	'🈪': '[三]',
	'🈫': '[遊]',
	'🈬': '[左]',
	'🈭': '[中]',
	'🈮': '[右]',
	'🈯': '[指]',
	'🈰': '[走]',
	'🈱': '[打]',
	'🈲': '[禁]',
	'🈳': '[空]',
	'🈴': '[合]',
	'🈵': '[満]',
	'🈶': '[有]',
	'🈷': '[月]',
	'🈸': '[申]',
	'🈹': '[割]',
	'🈺': '[営]',
	'🈻': '[配]',
	'🉐': '[得]',
	'🉑': '[可]',
	'㊙': '[秘]',
	'㊗': '[祝]',
	// Broadcast attributes: KonomiTV TSInformation / EPGStation StrUtil.
	'🅊': '[HV]',
	'🅌': '[SD]',
	'🄿': '[P]',
	'🅆': '[W]',
	'🅋': '[MV]',
	'🅂': '[S]',
	'🅍': '[SS]',
	'🄱': '[B]',
	'🄽': '[N]',
	'🅎': '[PPV]',
	'🆛': '[3D]',
	'🆜': '[2ndScr]',
	'🆝': '[2K]',
	'🆞': '[4K]',
	'🆟': '[8K]',
	'🆠': '[5.1]',
	'🆡': '[7.1]',
	'🆢': '[22.2]',
	'🆣': '[60P]',
	'🆤': '[120P]',
	'🆥': '[d]',
	'🆦': '[HC]',
	'🆧': '[HDR]',
	'🆨': '[Hi-Res]',
	'🆩': '[Lossless]',
	'🆪': '[SHV]',
	'🆫': '[UHD]',
	'🆬': '[VOD]',
	'⚿': '[鍵]',
	// Explicit enclosed numbers and corporate abbreviations; no whole-name NFKC.
	'①': '[1]',
	'②': '[2]',
	'③': '[3]',
	'④': '[4]',
	'⑤': '[5]',
	'⑥': '[6]',
	'⑦': '[7]',
	'⑧': '[8]',
	'⑨': '[9]',
	'⑩': '[10]',
	'⑪': '[11]',
	'⑫': '[12]',
	'⑬': '[13]',
	'⑭': '[14]',
	'⑮': '[15]',
	'⑯': '[16]',
	'⑰': '[17]',
	'⑱': '[18]',
	'⑲': '[19]',
	'⑳': '[20]',
	'㈱': '[株]',
	'㈲': '[有]',
	'㈹': '[代]',
	'㈳': '[社]',
	'㈶': '[財]',
	'㈽': '[企]',
	'㈾': '[資]',
	'㈿': '[協]'
};

exports.replaceEnclosingCharacters = function (value, map) {
	var text = String(value || '');
	var replacementMap = {};
	var key;

	for (key in DEFAULT_ENCLOSING_CHARACTER_MAP) {
		if (DEFAULT_ENCLOSING_CHARACTER_MAP.hasOwnProperty(key)) {
			replacementMap[key] = DEFAULT_ENCLOSING_CHARACTER_MAP[key];
		}
	}

	if (map && typeof map === 'object') {
		for (key in map) {
			if (map.hasOwnProperty(key) && typeof map[key] === 'string') {
				replacementMap[key] = map[key];
			}
		}
	}

	Object.keys(replacementMap).forEach(function (mark) {
		text = text.split(mark).join(replacementMap[mark]);
	});

	return text;
};

var TECHNICAL_ATTRIBUTES = new Set('解 HV SD P W MV S SS B N 3D 2ndScr 2K 4K 8K 5.1 7.1 22.2 60P 120P d HC HDR Hi-Res Lossless SHV UHD'.split(' '));
var PROGRAMME_ATTRIBUTES = new Set('新 終 字 吹 前 後 再 初 生 映 二 多 手 声 無 料 双 デ サ 天 交'.split(' '));
var WORK_ATTRIBUTES = new Set('新 終 前 後'.split(' '));
var CONTENT_ATTRIBUTES = new Set('字 吹 二 多 手 解'.split(' '));

function enclosingLabel(mark) {
	return DEFAULT_ENCLOSING_CHARACTER_MAP[mark]?.slice(1, -1);
}

// Only recognized edge attributes are removed from bracketed text. A lone
// attached label may be part of a work name, so preserve it without evidence
// from another programme attribute or a whitespace boundary.
function compactFullTitle(value) {
	var technical = TECHNICAL_ATTRIBUTES;
	var programme = PROGRAMME_ATTRIBUTES;
	var text = String(value || '');
	Object.keys(DEFAULT_ENCLOSING_CHARACTER_MAP).forEach(function (mark) {
		var label = enclosingLabel(mark);
		if (technical.has(label)) text = text.split(mark).join('');
	});
	var programmeMarks = Object.keys(DEFAULT_ENCLOSING_CHARACTER_MAP).filter(function (mark) {
		return programme.has(enclosingLabel(mark));
	});
	var token = '(?:\\[[^\\]]+\\]|' + programmeMarks.join('|') + ')';
	function labelName(label) { return (DEFAULT_ENCLOSING_CHARACTER_MAP[label] || label).slice(1, -1); }
	var edgeAttributes = text.match(new RegExp('^(?:' + token + '[ \\t]*)+|(?:[ \\t]*' + token + ')+$', 'gu')) || [];
	var programmeAtEdge = edgeAttributes.some(function (cluster) {
		return (cluster.match(new RegExp(token, 'gu')) || []).some(function (label) { return programme.has(labelName(label)); });
	});
	function cleanEdge(cluster, body, separated) {
		var labels = cluster.match(new RegExp(token, 'gu')) || [];
		if (!body.trim() || !labels.every(function (label) {
			return technical.has(labelName(label)) || programme.has(labelName(label));
		})) return cluster;
		if (!separated && !programmeAtEdge) return cluster;
		return cluster.replace(/\[([^\]]+)\]/g, function (label, name) { return technical.has(name) ? '' : label; });
	}
	text = text.replace(new RegExp('^(\\s*(?:' + token + '[ \\t]*)+)([\\s\\S]*)$', 'u'), function (_, cluster, body) {
		return cleanEdge(cluster, body, /\s$/.test(cluster)) + body;
	});
	text = text.replace(new RegExp('^([\\s\\S]*?)([ \\t]*(?:' + token + '[ \\t]*)+)$', 'u'), function (_, body, cluster) {
		return body + cleanEdge(cluster, body, /^\s/.test(cluster));
	});
	return text.trim();
}

var FLAG_TOKEN_SOURCE = '\\[[^\\[\\]]+\\]|［[^［］]+］|【[^【】]+】|\\([^()]+\\)|（[^（）]+）|' +
	Object.keys(DEFAULT_ENCLOSING_CHARACTER_MAP).filter(mark => {
		var label = enclosingLabel(mark);
		return PROGRAMME_ATTRIBUTES.has(label) || TECHNICAL_ATTRIBUTES.has(label);
	}).join('|');

function filenameFlags(program, workOnly) {
	var title = String(program.fullTitle || '').trim();
	var originalTitle = String(program.title || '').trim();
	var subtitle = String(program.subTitle || '').trim();
	// Enclosed marks (such as 🈡 or 🈥) at the ends of a parsed title or subtitle are marks, not its text.
	var enclosed = Object.keys(DEFAULT_ENCLOSING_CHARACTER_MAP).join('|');
	var withoutEdgeMarks = part => part.replace(new RegExp('^(?:(?:' + enclosed + ')\\s*)+|(?:\\s*(?:' + enclosed + '))+$', 'gu'), '');
	var protectedParts = [originalTitle, subtitle].map(withoutEdgeMarks).filter(Boolean).map(part => {
		var start = title.indexOf(part);
		return [start, start + part.length];
	}).filter(([start]) => start >= 0);
	var isProtected = index => protectedParts.some(([start, end]) => index >= start && index < end);
	var labelOf = token => enclosingLabel(token) || token.slice(1, -1).normalize('NFKC').trim();
	var byEdge = new RegExp('^(?:(?:' + FLAG_TOKEN_SOURCE + ')\\s*)+|(?:\\s*(?:' + FLAG_TOKEN_SOURCE + '))+$', 'gu');
	var flags = new Set();
	for (var cluster of title.matchAll(byEdge)) {
		if (cluster[0].trim() === title) continue;
		for (var token of cluster[0].matchAll(new RegExp(FLAG_TOKEN_SOURCE, 'gu'))) {
			var label = labelOf(token[0]);
			if (!(WORK_ATTRIBUTES.has(label) || !workOnly && CONTENT_ATTRIBUTES.has(label))) continue;
			var index = cluster.index + token.index;
			if (isProtected(index)) continue;
			// Parentheses can enclose a title or subtitle at the edge as well as a mark.
			if (['前', '後'].includes(label) && /^[(（【]/u.test(token[0]) && !/\s/u.test(title[index - 1] || '') &&
				!(/\s/u.test(title[index + token[0].length] || '')) &&
				!originalTitle && !enclosingLabel(token[0])) continue;
			flags.add(label);
		}
	}
	// The EPG flags are read from the raw title, so they also catch marks away from the edges.
	// Leave out a mark the title shows only inside the work name or the subtitle.
	for (var flag of Array.isArray(program.flags) ? program.flags : []) {
		if (flags.has(flag) || !(WORK_ATTRIBUTES.has(flag) || !workOnly && CONTENT_ATTRIBUTES.has(flag))) continue;
		var marks = [...title.matchAll(new RegExp(FLAG_TOKEN_SOURCE, 'gu'))].filter(token => labelOf(token[0]) === flag);
		if (!marks.length || marks.some(token => !isProtected(token.index))) flags.add(flag);
	}
	return [...flags].map(label => '[' + label + ']').join('');
}

function seriesFullTitle(series, flags) {
	if (!series?.title || !Array.isArray(series.episodes) || !series.episodes.length) return null;
	var numbers = series.episodes.map(episode => episode.number);
	var numeric = numbers.every(number => Number.isSafeInteger(number) && number > 0);
	var format = number => String(number).padStart(2, '0');
	var labels = series.episodes.map(episode => Number.isSafeInteger(episode.number) && episode.number > 0 ?
		format(episode.number) : typeof episode.label === 'string' ? episode.label.trim() : '');
	if (labels.some(label => !label)) return null;
	var episodeText = numeric && numbers.length > 1 && numbers.every((number, index) => number === numbers[0] + index) ?
		labels[0] + '-' + labels[labels.length - 1] : labels.join('+');
	var subtitles = series.episodes.map(episode => episode.subtitle);
	var subtitle = subtitles.every(Boolean) ? [...new Set(subtitles)].join('／') : series.epgSubtitle;
	var first = series.episodes.some(episode => episode.first === true);
	var last = series.episodes.some(episode => episode.last === true);
	if (first || last) {
		var markers = new Set(flags.match(/\[[^\]]+\]/gu) || []);
		var boundaries = ['[新]', '[終]'].filter(mark => (mark === '[新]' ? first : last) || markers.has(mark));
		flags = boundaries.concat([...markers].filter(mark => !boundaries.includes(mark))).join('');
	}
	return series.title + ' #' + episodeText + (subtitle ? '「' + subtitle + '」' : '') + flags;
}

exports.formatRecordedName = function (program, name, options) {
	options = options || {};
	var flagsOnly = name === '<flags2>';

	name = name.replace(/<([^>]+)>/g, function (z, a) {

		// date:
		if (a.match(/^date:.+$/) !== null) { return formatRecordedDate(new Date(program.start), a.match(/:(.+)$/)[1]); }

		// id
		if (a.match(/^id$/) !== null) { return program.id; }

		// type
		if (a.match(/^type$/) !== null) { return program.channel.type; }

		// channel
		if (a.match(/^channel$/) !== null) { return program.channel.channel; }

		// channel-code (physical GR channel; BS/CS service ID)
		if (a === 'channel-code') {
			var channel = program.channel || {};
			var value = channel.type === 'GR' ? channel.channel :
				(channel.type === 'BS' || channel.type === 'CS') ? channel.sid : null;
			return (typeof value === 'string' && value.trim() || typeof value === 'number' && Number.isFinite(value)) ?
				channel.type + exports.stripFilename(String(value).trim()) : '';
		}

		// channel-id
		if (a.match(/^channel-id$/) !== null) { return program.channel.id; }

		// channel-sid
		if (a.match(/^channel-sid$/) !== null) { return program.channel.sid; }

		// channel-name
		if (a.match(/^channel-name$/) !== null) { return exports.stripFilename(program.channel.name); }

		// tuner
		if (a.match(/^tuner$/) !== null) { return program.tuner.name; }

		// title
		if (a.match(/^title$/) !== null) { return exports.stripFilename(program.title); }

		// fulltitle
		if (a.match(/^fulltitle$/) !== null) { return exports.stripFilename(program.fullTitle || ''); }

		if (a === 'fulltitle2') { return exports.stripFilename(compactFullTitle(program.fullTitle)); }
		if (a === 'flags2') { return filenameFlags(program, options.seriesFlagsWorkOnly === true); }
		if (a === 'fulltitle3') {
			return exports.stripFilename(seriesFullTitle(options.series, filenameFlags(program, options.seriesFlagsWorkOnly === true)) ??
				compactFullTitle(program.fullTitle));
		}

		// subtitle
		if (a.match(/^subtitle$/) !== null) { return exports.stripFilename(program.subTitle || ''); }

		// episode (zero-padded)
		if (a.match(/^episode:\d+$/) !== null) {
			var digit = a.match(/\d+/)[0];
			if (isNaN(digit)) {
				digit = 1;
			}
			return program.episode === null ? 'n' : program.episode.toString(10).padStart(digit, '0');
		}

		// episode
		if (a.match(/^episode$/) !== null) { return program.episode || 'n'; }

		// category
		if (a.match(/^category$/) !== null) { return program.category; }
	});

	if (options.replaceEnclosingCharacters === true || options.needToReplaceEnclosingCharacters === true) {
		name = exports.replaceEnclosingCharacters(name, options.enclosingCharacterMap);
	}
	if (flagsOnly && !name && typeof options.originalExtension !== 'string') return '';

	var info = typeof options.originalExtension === 'string' ?
		{ dir: '', name: exports.stripFilename(name).replace(/[\u0000-\u001f\u007f]/gu, ' ').trim(), ext: options.originalExtension } :
		path.parse(name);
	var prefix = options.filenamePrefix || '';
	if ((info.name + info.ext).startsWith(prefix)) prefix = '';
	var limit = 255 - Buffer.byteLength(prefix);
	if (options.requireCompleteName && (
		Buffer.byteLength(info.name + info.ext) > limit ||
		info.dir.split(path.sep).some(component => Buffer.byteLength(component) > 255)
	)) return null;

	var basename = info.name;
	var extension = info.ext;
	var available = limit - Buffer.byteLength(extension);
	if (available < 0) {
		basename += extension;
		extension = '';
		available = limit;
	}
	if (Buffer.byteLength(basename) > available) {
		var fitting = '';
		for (var character of basename) {
			available -= Buffer.byteLength(character);
			if (available < 0) break;
			fitting += character;
		}
		basename = fitting;
	}
	return path.join(info.dir, prefix + basename + extension);
};

// strip
exports.stripFilename = function (a) {

	a = a.replace(/\//g, '／').replace(/\\/g, '＼').replace(/:/g, '：').replace(/\*/g, '＊').replace(/\?/g, '？');
	a = a.replace(/"/g, '”').replace(/</g, '＜').replace(/>/g, '＞').replace(/\|/g, '｜').replace(/≫/g, '＞＞');
	a = a.replace(/\r\n/g, ' ').replace(/\n/g, ' ').replace(/\r/g, ' ');

	return a;
};

// Keep Unicode normalization configurable; fold title sharps only for the EPG option.
exports.normalizeTitleForMatch = function (value, nf, epgTitleHalfWidthEnabled) {
	var text = nf ? value.normalize(nf) : value;
	return epgTitleHalfWidthEnabled === true ? text.replace(/[＃♯]/g, '#') : text;
};

// 全ルールとのマッチ判定
exports.isMatchedProgram = function (rules, program, nf, epgTitleHalfWidthEnabled) {
	var i;

	// fullTitle, detailを正規化しておく。
	var fullTitle_norm, detail_norm;
	if (nf) {
		fullTitle_norm = program.fullTitle.normalize(nf);
		if (program.detail) {
			detail_norm = program.detail.normalize(nf);
		}
	}
	else {
		fullTitle_norm = program.fullTitle;
		if (program.detail) {
			detail_norm = program.detail;
		}
	}
	for (i = 0; i < rules.length; i++) {
		if (exports.programMatchesRule(rules[i], program, nf, fullTitle_norm, detail_norm, epgTitleHalfWidthEnabled)) {
			return true;
		}
	}

	return false;
};

// 単体のルールとのマッチ判定
// A rule's duration (seconds) may give only min or only max; a missing side is
// not limited. Both bounds include the exact length.
exports.programDurationMatchesRule = function (rule, seconds) {
	var duration = rule && rule.duration;
	if (!duration || typeof duration !== 'object') return true;
	var min = Number(duration.min), max = Number(duration.max);
	if (duration.min !== undefined && duration.min !== null && Number.isFinite(min) && seconds < min) return false;
	if (duration.max !== undefined && duration.max !== null && Number.isFinite(max) && seconds > max) return false;
	return true;
};

exports.programMatchesRule = function (rule, program, nf, fullTitle_norm, detail_norm, epgTitleHalfWidthEnabled) {
	var i, j, l, m, isFound;

	// 引数に互換性を持たせるため、追加した分はチェック
	// タイトル、詳細
	if (nf) {
		if (!fullTitle_norm) {
			fullTitle_norm = program.fullTitle.normalize(nf);
		}
		if (!detail_norm) {
			detail_norm = program.detail.normalize(nf);
		}
	}

	var titleForMatch = exports.normalizeTitleForMatch(nf ? fullTitle_norm : program.fullTitle, null, epgTitleHalfWidthEnabled);

	// isDisabled
	if (rule.isDisabled) { return false; }

	// sid
	if (rule.sid && rule.sid !== program.channel.sid) { return false; }

	// types
	if (rule.types) {
		if (rule.types.indexOf(program.channel.type) === -1) { return false; }
	}

	// channels
	if (rule.channels) {
		if (rule.channels.indexOf(program.channel.id) === -1) {
			if (rule.channels.indexOf(program.channel.channel) === -1) {
				if (rule.channels.indexOf(program.channel.type+'_'+program.channel.sid) === -1) {
					return false;
				}
			}
		}
	}

	// ignore_channels
	if (rule.ignore_channels) {
		if (rule.ignore_channels.indexOf(program.channel.id) !== -1) {
			return false;
		}
		if (rule.ignore_channels.indexOf(program.channel.channel) !== -1) {
			return false;
		}
		if (rule.ignore_channels.indexOf(program.channel.type+'_'+program.channel.sid) !== -1) {
			return false;
		}
	}

	// category
	if (rule.category && rule.category !== program.category) { return false; }

	// categories
	if (rule.categories) {
		if (rule.categories.indexOf(program.category) === -1) { return false; }
	}

	// hour
	if (rule.hour && (typeof rule.hour.start === 'number') && (typeof rule.hour.end === 'number') && !(rule.hour.start === 0 && rule.hour.end === 24)) {
		var ruleStart = rule.hour.start;
		var ruleEnd   = rule.hour.end;

		var progStart = new Date(program.start).getHours();
		var progEnd   = new Date(program.end).getHours();
		var progEndMinute = new Date(program.end).getMinutes();

		if (progStart > progEnd) {
			progEnd += 24;
		}
		if (progEndMinute === 0) {
			progEnd -= 1;
		}

		if (ruleStart > ruleEnd) {
			if ((ruleStart > progStart) && (ruleEnd < progEnd)) { return false; }
		} else {
			if ((ruleStart > progStart) || (ruleEnd < progEnd)) { return false; }
		}
	}

	// duration
	if (!exports.programDurationMatchesRule(rule, program.seconds)) { return false; }

	// reserve_titles
	if (rule.reserve_titles) {
		var requireAllTitles = rule.reserve_titles_mode === 'and';
		isFound = requireAllTitles && rule.reserve_titles.length > 0;

		for (i = 0; i < rule.reserve_titles.length; i++) {
			if (fullTitle_norm === null) {
				console.log("program: " + JSON.stringify(program));
			}
			var titleMatched = false;
			titleMatched = titleForMatch.match(exports.normalizeTitleForMatch(rule.reserve_titles[i], nf, epgTitleHalfWidthEnabled)) !== null;
			if (requireAllTitles && !titleMatched) { isFound = false; break; }
			if (!requireAllTitles && titleMatched) { isFound = true; break; }
		}

		if (!isFound) { return false; }
	}

	// ignore_titles
	if (rule.ignore_titles) {
		for (i = 0; i < rule.ignore_titles.length; i++) {
			if (titleForMatch.match(exports.normalizeTitleForMatch(rule.ignore_titles[i], nf, epgTitleHalfWidthEnabled)) !== null) { return false; }
		}
	}

	// reserve_descriptions
	if (rule.reserve_descriptions) {
		if (!program.detail) { return false; }

		isFound = false;

		for (i = 0; i < rule.reserve_descriptions.length; i++) {
			if (nf) {
				if (detail_norm.match(rule.reserve_descriptions[i].normalize(nf)) !== null) { isFound = true; }
			}
			else {
				if (program.detail.match(rule.reserve_descriptions[i]) !== null) { isFound = true; }
			}
		}

		if (!isFound) { return false; }
	}

	// ignore_descriptions
	if (rule.ignore_descriptions && program.detail) {
		for (i = 0; i < rule.ignore_descriptions.length; i++) {
			if (nf) {
				if (detail_norm.match(rule.ignore_descriptions[i].normalize(nf)) !== null) { return false; }
			}
			else {
				if (program.detail.match(rule.ignore_descriptions[i]) !== null) { return false; }
			}
		}
	}

	// ignore_flags
	if (rule.ignore_flags) {
		for (i = 0; i < rule.ignore_flags.length; i++) {
			for (j = 0; j < program.flags.length; j++) {
				if (rule.ignore_flags[i] === program.flags[j]) { return false; }
			}
		}
	}

	// reserve_flags
	if (rule.reserve_flags) {
		if (!program.flags) { return false; }

		isFound = false;

		for (i = 0; i < rule.reserve_flags.length; i++) {
			for (j = 0; j < program.flags.length; j++) {
				if (rule.reserve_flags[i] === program.flags[j]) { isFound = true; }
			}
		}

		if (!isFound) { return false; }
	}

	return true;
};
