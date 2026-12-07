"use strict";

const assert = require('assert');
const {execFile} = require('child_process');
const {mkdtemp, readFile, rm, writeFile} = require('fs').promises;
const http = require('http');
const os = require('os');
const path = require('path');
const {promisify} = require('util');
const run = promisify(execFile);

describe('Usebin HTTP provider', function() {
	this.timeout(10000);

	it('posts multipart yEnc, checks each segment and writes its accepted IDs to the NZB', async function() {
		const dir = await mkdtemp(path.join(os.tmpdir(), 'nyuu-usebin-'));
		const input = path.join(dir, 'data.bin');
		const output = path.join(dir, 'output.nzb');
		const posts = new Map();
		const checked = new Set();
		let retries = 0;
		const server = http.createServer(async (req, res) => {
			const match = req.url.match(/^\/([dh])\/(.+)\.nfo$/);
			if (!match) return res.writeHead(404).end();
			const id = decodeURIComponent(match[2]);
			if (req.method === 'HEAD' && match[1] === 'h') {
				checked.add(id);
				return res.writeHead(posts.has(id) ? 200 : 404).end();
			}
			if (req.method !== 'POST' || match[1] !== 'd' ||
				req.headers.authorization !== 'Bearer integration-test') return res.writeHead(401).end();
			const pieces = [];
			for await (const piece of req) pieces.push(piece);
			if (!retries++) return res.writeHead(503).end();
			posts.set(id, {headers: req.headers, body: Buffer.concat(pieces)});
			res.writeHead(200).end();
		});
		try {
			await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
			await writeFile(input, Buffer.from(Array.from({length: 6500}, (_, i) => i % 256)));
			await run(process.execPath, [
				path.join(__dirname, '..', 'bin', 'nyuu.js'), '--usebin-url', 'http://127.0.0.1:' + server.address().port,
				'-n1', '-k1', '--check-delay', '1ms', '--reconnect-delay', '1ms',
				'-a', '4K', '-g', 'alt.binaries.test', '-o', output, input
			], {env: {...process.env, NYUU_USEBIN_TOKEN: 'integration-test'}});
			const nzb = await readFile(output, 'utf8');
			const ids = Array.from(nzb.matchAll(/<segment [^>]*>([^<]+)<\/segment>/g), match => match[1]);
			assert.strictEqual(ids.length, 2);
			assert.strictEqual(retries, 3);
			assert.strictEqual(posts.size, 2);
			for (const [index, id] of ids.entries()) {
				assert(checked.has(id));
				const {headers, body} = posts.get(id);
				assert.strictEqual(headers['x-usenet-newsgroups'], 'alt.binaries.test');
				assert.strictEqual(headers['x-usenet-message-id'], undefined);
				assert(body.includes(Buffer.from('=ypart begin=' + (index * 4096 + 1))));
				assert(body.includes(0xff));
				assert(body.subarray(-5).equals(Buffer.from('\r\n.\r\n')));
				assert.strictEqual(Number(headers['content-length']), body.length);
			}
		} finally {
			await new Promise(resolve => server.close(resolve));
			await rm(dir, {recursive: true, force: true});
		}
	});
});
