'use strict';

const { flagBracketsRE, flagExtractRE, flagRE, flagUniRE, splitProgramTitleAndEpisode } = require('./program-episode');

function formatEpgTitle(value) {
	const symbols = { '　': ' ', '!': '！', '?': '？', '*': '＊', '<': '＜', '>': '＞', '＃': '#', '♯': '#' };
	return value.replace(/[Ａ-Ｚａ-ｚ０-９　!?*<>＃♯]/g, character =>
		symbols[character] || String.fromCharCode(character.charCodeAt(0) - 0xFEE0));
}

function convertPrograms(p, ch, config) {
	const programs = [];

	for (const c of p) {
		if (c.title === "") {
			continue;
		}

		let title = "";
		let subtitle = "";
		let epinum = null;
		const flags = new Set();
		const flagsTitle = c.title;
		if (config.epgTitleHalfWidthEnabled === true) {
			c.title = formatEpgTitle(c.title);
			c.fullTitle = c.title;
		}

		// 理題 (flag)
		{
			const flagsSource = flagsTitle
				.replace(/\[無料\]/g, "[無]")
				.replace(/\[生放送\]/g, "[生]");

			const matchedFlags = flagsSource.match(flagBracketsRE) || [];
			for (const matchedFlag of matchedFlags) {
				const flag = matchedFlag.match(flagExtractRE)[1];
				if (flagRE.test(flag) === true) {
					flags.add(flag);
				}
			}
		}

		// 理題 (flag) Unicode ARIB外字対応
		{
			const matchedFlags = flagsTitle.match(flagUniRE) || [];
			for (const matchedFlag of matchedFlags) {
				flags.add(matchedFlag.normalize("NFKC"));
			}
		}

		// title / subtitle / episode
		{
			const parsed = splitProgramTitleAndEpisode(c.title, c.detail, flags, c.description);

			title = parsed.title;
			subtitle = parsed.subTitle;
			epinum = parsed.episode;
		}

		// オブジェクト作成
		const programData = c;
		programData.channel = ch;
		programData.title = title;
		programData.subTitle = subtitle;
		programData.episode = epinum;
		programData.flags = [...flags];

		programs.push(programData);
	}

	return programs;
}

const genreTable = {
	0x0: 'news',
	0x1: "sports",
	0x2: "information",
	0x3: "drama",
	0x4: "music",
	0x5: "variety",
	0x6: "cinema",
	0x7: "anime",
	0x8: "documentary",// new
	0x9: "theater",// new
	0xA: "hobby",// new
	0xB: "welfare",// new
	0xC: "etc",
	0xD: "etc",
	0xE: "etc",
	0xF: "etc"
};

function mirakurunProgramsToLegacyPrograms(ch, programs, config) {

	const programme = programs
		.filter(program => program.networkId === ch.nid && program.serviceId === ch.sid)
		.map(program => {

			const ret = {
				id: program.id.toString(36),
				category: genreTable[program.genres?.[0]?.lv1] || "etc",
				title: program.name || "",
				fullTitle: program.name || "",
				detail: program.description || "",
				start: program.startAt,
				end: program.startAt + program.duration,
				seconds: program.duration / 1000
			};

			if (program.extended) {
				ret.description = program.description;
				ret.extra = program.extended;

				for (let key in program.extended) {
					ret.detail += `\n◇${key}\n${program.extended[key]}`;
				}

				ret.detail = ret.detail.trim();
			}

			return ret;
		});

	return convertPrograms(programme, JSON.parse(JSON.stringify(ch)), config);
}

module.exports = { mirakurunProgramsToLegacyPrograms };
