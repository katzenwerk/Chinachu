import { setControlLabel } from './player-control-icons.js';

export function createDirectPlayButton(playback, updateLayout, onPlay) {
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'program-player-center-play';
	const update = () => {
		setControlLabel(button, playback.paused ? '再生' : '一時停止', playback.paused ? 'play' : 'pause');
		updateLayout(playback.paused);
	};
	button.addEventListener('click', () => {
		if (playback.paused) playback.play().then(onPlay, update);
		else playback.pause();
	});
	playback.addEventListener('play', update);
	playback.addEventListener('pause', update);
	update();
	return button;
}

export function createDirectVolumeControls(playback, labelControl = setControlLabel) {
	const mute = document.createElement('button');
	mute.type = 'button';
	const volume = document.createElement('input');
	volume.type = 'range';
	volume.min = '0';
	volume.max = '1';
	volume.step = '0.01';
	volume.value = String(playback.volume);
	volume.setAttribute('aria-label', '音量');
	volume.className = 'program-ts-volume';
	const updateMute = () => {
		labelControl(mute, playback.muted ? 'ミュート解除' : 'ミュート', playback.muted ? 'muted' : 'volume');
		mute.setAttribute('aria-pressed', String(playback.muted));
	};
	mute.addEventListener('click', () => {
		playback.setVolume(playback.volume, !playback.muted);
		updateMute();
	});
	volume.addEventListener('input', () => {
		playback.setVolume(volume.valueAsNumber, false);
		updateMute();
	});
	updateMute();
	return [mute, volume];
}
