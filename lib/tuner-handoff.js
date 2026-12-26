'use strict';

// Which recordings must end early so that the programmes about to start get a tuner.
// Mirakurun assigns the tuners; this only works out whether they are enough, and which recording to
// end when they are not. Nothing here changes a recording or asks Mirakurun for anything.

const channelKey = program => `${program?.channel?.type}/${program?.channel?.channel}`;
const seconds = (program, now) => Math.max(0, Math.ceil((program.end - now) / 1000));

function requests(user, program) {
	return typeof user?.url === 'string' && (user.url === program.mirakurunStreamPath ||
		new RegExp(`/programs/${parseInt(program.id, 36)}/stream(?:\\?|$)`).test(user.url));
}
const holds = (tuner, program) => (tuner.users || []).some(user => requests(user, program));
const isReceiving = (tuner, program) => tuner.users.some(user => requests(user, program) &&
	Object.values(user.streamInfo || {}).some(info => info.packet > 0));
const findTuner = (tuners, program) => tuners.find(tuner => holds(tuner, program)) || null;

// The same physical channel keeps the tuner: another recording on it goes on, or one starts before
// this one ends and joins it.
function continues(current, { recording, reserves, prepTime, now }) {
	const other = program => program && program.id !== current.id && !program.isSkip &&
		channelKey(program) === channelKey(current) && program.end > current.end && program.end > now;
	return recording.some(other) || reserves.some(program => other(program) && program.start - prepTime < current.end);
}

// programs: those about to start (reservation rows). recording: own recordings and requests.
// closed: recordings this handoff already ended; their tuner counts as free although Mirakurun may
// still list them. mayEnd(current, next) decides by protection and the overall policy.
function planHandoff({ programs, recording, reserves, tuners, closed = [], prepTime, now, priorityOf, isProtected, mayEnd }) {
	const usable = tuners.filter(tuner => tuner && Array.isArray(tuner.types) && tuner.isFault !== true && tuner.isDisabled !== true);
	const active = recording.filter(program => !closed.includes(program));
	const context = { recording: active, reserves, prepTime, now };

	// One tuner serves every programme of a channel.
	const needs = new Map();
	programs.forEach((program, order) => {
		const key = channelKey(program);
		if (!needs.has(key)) needs.set(key, { key, type: program.channel.type, programs: [], order });
		needs.get(key).programs.push(program);
	});

	const slots = usable.map(tuner => {
		const users = (tuner.users || []).filter(user => !closed.some(program => requests(user, program)));
		const own = [];
		const others = [];
		for (const user of users) {
			const program = active.find(item => !own.includes(item) && requests(user, item));
			if (program) own.push(program); else others.push(user);
		}
		const channels = own.map(channelKey).concat(others.map(user => channelKey(user.streamSetting)));
		return { tuner, own, others, channels };
	});

	// Joining a tuner already on the channel takes no other tuner, and that tuner stays in use.
	const shared = [];
	const joined = new Set();
	for (const need of needs.values()) {
		const slot = slots.find(item => item.channels.includes(need.key));
		if (!slot) continue;
		shared.push(need);
		joined.add(slot);
		needs.delete(need.key);
	}

	const canEnd = (current, next) => Boolean(current._stream) && !current._stream.destroyed && !current.operatorRecordingEnd &&
		!current._operatorHistoryPending && !current.operatorResumePending && !current._operatorNg && !current._operatorAbort &&
		!current._operatorEndLack && current.end > now && current.end <= next.start && seconds(current, now) <= prepTime / 1000 &&
		mayEnd(current, next) && !continues(current, context);

	// What it costs to give the tuner to the need; null when it cannot be given.
	function costOf(need, slot) {
		if (joined.has(slot) || !slot.tuner.types.includes(need.type)) return null;
		const priority = Math.max(...need.programs.map(priorityOf));
		if (slot.others.some(user => !(Number(user.priority) < priority))) return null;
		if (!slot.own.length) return 0;
		if (!need.programs.some(next => slot.own.every(current => canEnd(current, next)))) return null;
		// Unprotected first, then as few recordings as possible, then the one nearest its end.
		return slot.own.reduce((total, current) => total + (isProtected(current) ? 1e9 : 0) + 1e5 + seconds(current, now), 0);
	}

	// Needs in order of importance; each is added by the cheapest rearrangement, so an earlier one
	// never loses its tuner to a later one.
	const wanted = [...needs.values()].map(need => ({ ...need, costs: slots.map(slot => costOf(need, slot)) })).sort((a, b) => {
		const rank = need => [need.programs.some(isProtected) ? 0 : 1, need.programs.every(program => program.isConflict === true) ? 1 : 0,
			Math.min(...need.programs.map(program => program.start)), need.order];
		const left = rank(a), right = rank(b);
		for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return left[index] - right[index];
		return 0;
	});
	const holder = slots.map(() => null);
	const unassigned = [];
	for (const need of wanted) {
		const best = slots.map(() => Infinity);
		const from = slots.map(() => null);
		need.costs.forEach((cost, index) => { if (cost !== null) { best[index] = cost; from[index] = need; } });
		for (let round = 0; round < slots.length; round++) {
			let changed = false;
			holder.forEach((other, index) => {
				if (!other || best[index] === Infinity) return;
				other.costs.forEach((cost, target) => {
					if (cost === null || target === index) return;
					const total = best[index] - other.costs[index] + cost;
					if (total < best[target]) { best[target] = total; from[target] = other; changed = true; }
				});
			});
			if (!changed) break;
		}
		let target = -1;
		holder.forEach((other, index) => { if (!other && best[index] < Infinity && (target === -1 || best[index] < best[target])) target = index; });
		if (target === -1) { unassigned.push(need); continue; }
		while (true) {
			const mover = from[target];
			const previous = holder.indexOf(mover);
			holder[target] = mover;
			if (mover === need) break;
			holder[previous] = null;
			target = previous;
		}
	}

	const closings = [];
	const assigned = [];
	holder.forEach((need, index) => {
		if (!need) return;
		assigned.push(need);
		if (slots[index].own.length) closings.push({ recordings: slots[index].own, next: need.programs.find(next => slots[index].own.every(current => canEnd(current, next))) });
	});
	// Mirakurun takes the first free tuner that fits, so those with fewer to choose from ask first.
	const choices = need => usable.filter(tuner => tuner.types.includes(need.type)).length;
	assigned.sort((a, b) => choices(a) - choices(b) || wanted.indexOf(a) - wanted.indexOf(b));
	const open = need => need.costs.filter(cost => cost === 0).length;
	return {
		closings,
		order: [shared, assigned, unassigned].flat().map(need => need.programs),
		unassigned: unassigned.map(need => need.programs),
		// Whether the order of the requests can decide who gets a tuner.
		tight: unassigned.length > 0 || wanted.some(need => open(need) < wanted.length)
	};
}

module.exports = { findTuner, isReceiving, planHandoff };
