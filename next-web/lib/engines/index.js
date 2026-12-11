import { ENGINE_LOTSUMI, ENGINE_MPEG2TOH264, ENGINE_TRANSCODE } from '../player-device.js';
import { loadLotsumi, LotsumiEngine } from './lotsumi-engine.js';
import { Mpeg2TsEngine } from './mpeg2toh264-engine.js';
import { TranscodeEngine } from './transcode-engine.js';

/**
 * Create a playback engine (see engine-base.js for the shared shape).
 * Options: picture and captions for engines that render captions, video for
 * engines that use the player's <video>, label for canvas engines, live, chaseStatusUrl.
 */
export function createPlaybackEngine(type, options) {
	switch (type) {
	case ENGINE_LOTSUMI: return new LotsumiEngine(options);
	case ENGINE_MPEG2TOH264: return new Mpeg2TsEngine(options);
	case ENGINE_TRANSCODE: return new TranscodeEngine(options);
	default: throw new Error('未対応の再生エンジンです: ' + type);
	}
}

/** Load what an engine needs before createPlaybackEngine (resolves false when unavailable). */
export function preparePlaybackEngine(type) {
	return type === ENGINE_LOTSUMI ? loadLotsumi() : Promise.resolve(true);
}
