'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const links = require('../lib/dlna-thumbnail-links');

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dlna-links-'));
	fs.mkdirSync(path.join(root, 'data/thumbnails'), { recursive: true });
	return root;
}

const target = file => path.resolve(path.dirname(file), fs.readlinkSync(file));

test('DLNA thumbnail links follow the ledger and leave other files alone', () => {
	// DLNA thumbnail link follows the recording name and the thumbnail.
	{
		const root = fixture();
		const recorded = '/rec/作った番組 #1 GR011[2026-01-01 0000].ts';
		const file = links.place(root, recorded, 'abc');
		assert.strictEqual(path.basename(file), '作った番組 #1 GR011[2026-01-01 0000].jpg');
		assert.strictEqual(fs.statSync(path.dirname(file)).mode & 0o777, 0o755);
		assert.strictEqual(target(file), links.PLACEHOLDER);

		fs.writeFileSync(path.join(root, 'data/thumbnails/abc.jpg'), 'jpg');
		links.place(root, recorded, 'abc');
		assert.strictEqual(target(file), path.join(root, 'data/thumbnails/abc.jpg'));
		assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);

		assert.strictEqual(links.place(root, recorded, '../x'), file);
		assert.strictEqual(target(file), links.PLACEHOLDER);
	}
	// DLNA thumbnail links sync with the ledger and leave other files alone.
	{
		const root = fixture();
		const dir = links.linkDir(root);
		links.place(root, '/rec/old.ts', 'old');
		fs.writeFileSync(path.join(dir, 'own.jpg'), 'user file');
		const recorded = [
			{ id: 'a', recorded: '/rec/a.ts' },
			{ id: 'b', recorded: '/rec/b.ts', deleted: true },
			{ id: 'c', recorded: '/rec/own.ts' },
			// One byte too long once .ts becomes .jpg: it fails alone and the rest still sync.
			{ id: 'd', recorded: '/rec/' + 'x'.repeat(252) + '.ts' },
			{ id: 'e', recorded: '/rec/e.ts' }
		];
		const result = links.sync(root, recorded, { dlnaThumbnailLinkEnabled: true });
		assert.deepStrictEqual([result.placed, result.removed, result.failed.map(item => item.recorded)], [2, 1, [recorded[3].recorded]]);
		assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['a.jpg', 'e.jpg', 'own.jpg']);
		assert.strictEqual(fs.readFileSync(path.join(dir, 'own.jpg'), 'utf8'), 'user file');

		assert.deepStrictEqual(links.sync(root, recorded, {}), { placed: 0, removed: 2, failed: [] });
		assert.deepStrictEqual(fs.readdirSync(dir), ['own.jpg']);
	}
});
