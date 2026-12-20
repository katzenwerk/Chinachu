import { Controller, MPEGTSFeeder, SVGDOMRenderer } from '../vendor/aribb24.js'; // aribb24.js 2.0.25 (MIT), see vendor/aribb24.LICENSE.txt

export function createPlayerCaptions(picture) {
	const entries = [];
	let media = null;
	const feed = event => {
		const { data, pts } = event.detail;
		if (pts !== null) entries.forEach(entry => entry.feeder.feedB24(data, pts));
	};

	function attach(clock) {
		media = clock;
		for (const type of ['Caption', 'Superimpose']) {
			const feeder = new MPEGTSFeeder({ recieve: { type }, tokenizer: {}, offset: {} });
			const renderer = new SVGDOMRenderer();
			const controller = new Controller();
			const entry = { type, feeder, renderer, controller };
			entries.push(entry);
			controller.attachFeeder(feeder);
			controller.attachRenderer(renderer);
			controller.attachMedia(clock, picture);
			entry.overlay = picture.lastElementChild;
			entry.overlay.setAttribute('preserveAspectRatio', 'none');
		}
	}

	function attachDirect(playback) {
		const clock = new EventTarget();
		Object.defineProperties(clock, {
			currentTime: { get: () => playback.captionTime },
			videoWidth: { get: () => playback.videoWidth },
			videoHeight: { get: () => playback.videoHeight }
		});
		attach(clock);
		playback.addEventListener('private_stream_1', event => {
			if (media === clock) feed(event);
		});
		for (const name of ['play', 'pause', 'resize', 'seeking']) {
			playback.addEventListener(name, () => {
				if (media !== clock) return;
				clock.dispatchEvent(new Event(name));
				if (name === 'seeking') {
					for (const { feeder } of entries) {
						feeder.clear();
						feeder.prepare(clock.currentTime);
					}
				}
			});
		}
		playback.addEventListener('seeked', () => {
			if (media === clock) {
				for (const { controller } of entries) controller.paint(true);
			}
		});
	}

	function setEnabled(enabled) {
		for (const { type, controller, overlay } of entries) {
			if (type !== 'Caption') continue;
			if (enabled) {
				overlay.style.removeProperty('display');
				controller.show();
			} else {
				controller.hide();
				overlay.style.display = 'none';
			}
		}
	}

	function dispose() {
		media = null;
		for (const { controller, feeder, renderer } of entries.splice(0)) {
			controller.hide();
			controller.detachMedia();
			controller.detachFeeder();
			controller.detachRenderer(renderer);
			feeder.destroy();
			renderer.destroy();
		}
	}

	return { attach, attachDirect, dispose, feed, setEnabled };
}
