'use strict';

// One small picture from a position in a video, made when asked for and kept nowhere.
const childProcess = require('node:child_process');
const os = require('node:os');

const TIMEOUT_MS = 5000;

// Sends a JPEG. It stops as soon as the viewer has moved on and the request is closed.
function sendFrame(response, source, seconds) {
	const child = childProcess.spawn('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', source, '-map', '0:v:0', '-frames:v', '1',
		'-vf', "scale=w='trunc(270*dar/2)*2':h=270,setsar=1", '-q:v', '5', '-f', 'mjpeg', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
	if (child.pid) try { os.setPriority(child.pid, 19); } catch { /* already finished */ }
	const chunks = [];
	const stop = () => child.kill('SIGKILL');
	response.once('close', stop);
	child.stdout.on('data', chunk => chunks.push(chunk));
	const finish = () => {
		response.removeListener('close', stop);
		if (response.destroyed || response.writableEnded || response.headersSent) return;
		const image = Buffer.concat(chunks);
		response.writeHead(image.length ? 200 : 503, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
		response.end(image);
	};
	child.once('error', finish);
	child.once('close', finish);
}

module.exports = { sendFrame };
