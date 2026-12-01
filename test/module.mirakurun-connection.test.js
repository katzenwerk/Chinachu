'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const mirakurunConnection = require('../lib/mirakurun-connection');

describe('Mirakurun connection configuration', function() {
	it('resolves the selected TCP or Unix endpoint to the expected transport and API path', function() {
		const cases = [
			{
				endpoint: undefined,
				selectedPath: mirakurunConnection.DEFAULT_PATH,
				client: { basePath: '/api', socketPath: '/var/run/mirakurun.sock' }
			},
			{
				endpoint: 'http://192.0.2.10:40772/',
				selectedPath: 'http://192.0.2.10:40772/',
				client: { basePath: '/api', host: '192.0.2.10', port: '40772' }
			},
			{
				endpoint: 'http://mirakurun.example.test:40772/reverse-proxy/',
				client: { basePath: '/reverse-proxy/api', host: 'mirakurun.example.test', port: '40772' }
			},
			{
				endpoint: 'http+unix://%2Fvar%2Frun%2Fmirakurun.sock/',
				client: { basePath: '/api', socketPath: '/var/run/mirakurun.sock' }
			},
			{
				endpoint: 'http+unix://%2Fvar%2Frun%2Fmirakurun.sock/reverse-proxy/',
				client: { basePath: '/reverse-proxy/api', socketPath: '/var/run/mirakurun.sock' }
			},
			{
				endpoint: 'http://unix:/var/run/mirakurun.sock:/reverse-proxy/',
				client: { basePath: '/reverse-proxy/api', socketPath: '/var/run/mirakurun.sock' }
			},
			...[
				{ endpoint: 'http://primary.example.test:40772/', legacy: true, host: 'primary.example.test' },
				{ legacy: true, host: 'legacy.example.test' },
				{ endpoint: '', legacy: true, host: 'legacy.example.test' }
			].map(entry => ({
				...entry, selectedPath: `http://${entry.host}:40772/`,
				client: { basePath: '/api', host: entry.host, port: '40772' }
			}))
		];

		for (const entry of cases) {
			const client = { basePath: '/api' };
			const selectedPath = mirakurunConnection.configureClient(client, {
				mirakurunPath: entry.endpoint,
				schedulerMirakurunPath: entry.legacy ? 'http://legacy.example.test:40772/' : undefined
			});
			if (entry.selectedPath) assert.strictEqual(selectedPath, entry.selectedPath);
			assert.deepStrictEqual(client, entry.client, entry.selectedPath || entry.endpoint);
		}
	});
});
