"use strict";

const {URL} = require('url');
const http = require('http');
const https = require('https');

function failure(code, message) {
	return Object.assign(new Error(message), {code});
}

function endpoint(value) {
	let url;
	try {
		url = new URL(value);
	} catch (_) {
		throw new Error('Usebin URL must be an HTTP or HTTPS origin');
	}
	if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
		url.pathname !== '/' || url.search || url.hash) {
		throw new Error('Usebin URL must be an HTTP or HTTPS origin without credentials, path, query or fragment');
	}
	if (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
		throw new Error('Usebin requires HTTPS except on loopback');
	}
	return url;
}

function articlePath(route, id) {
	if (!id || !/^[\x21-\x7e]+$/.test(id) || /[<>\\/]/.test(id)) {
		throw failure('post_denied', 'Invalid Usebin Message-ID');
	}
	return '/' + route + '/' + encodeURIComponent(id) + '.nfo';
}

// Nyuu already assembled and dot-stuffed the article for NNTP. Send its body
// unchanged and relay its header bytes through Usebin's X-Usenet headers.
function article(post) {
	const data = post.data;
	const split = data.indexOf('\r\n\r\n');
	if (split < 0) throw failure('post_denied', 'Missing Usenet header separator');
	const headers = Object.create(null);
	const lines = data.subarray(0, split).toString('latin1').split('\r\n');
	for (const line of lines) {
		const colon = line.indexOf(':');
		const name = line.slice(0, colon).toLowerCase();
		const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '');
		if (colon <= 0 || !/^[!#$%&'*+.^_\x60|~0-9a-z-]+$/.test(name) ||
			/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) {
			throw failure('post_denied', 'Invalid Usenet header in Usebin upload');
		}
		if (name === 'message-id') continue;
		const key = 'X-Usenet-' + name;
		if (!headers[key]) headers[key] = [];
		headers[key].push(value);
	}
	return {headers, body: data.subarray(split + 4)};
}

function retryDelay(headers, fallback) {
	const value = headers['retry-after'];
	const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return Math.min(120000, Math.max(fallback, Number.isFinite(milliseconds) ? milliseconds : 0));
}

class Usebin {
	constructor(options, rawSpeedTime) {
		this.url = endpoint(options.usebinUrl);
		this.http = this.url.protocol === 'https:' ? https : http;
		this.agent = new this.http.Agent({keepAlive: true, maxSockets: 1});
		this.opts = {connect: {host: this.url.hostname, port: this.url.port || (this.http === https ? 443 : 80)}};
		this.options = options;
		this.auth = (process.env.NYUU_USEBIN_TOKEN || '').trim();
		this.rawSpeedTime = rawSpeedTime;
		this.bytesRecv = this.bytesSent = this.reqBytesSent = this.numConnects = this.requests = this.errors = 0;
		this.started = this.lastActivity = Date.now();
		this.busyTime = 0;
		this.activity = '';
		this.closed = false;
	}

	connect(cb) {
		process.nextTick(cb);
	}

	_request(method, path, headers, body, timeout, cb) {
		this.requests++;
		const started = Date.now();
		this.activity = method + ' ' + path;
		this.lastActivity = started;
		if (body && this.rawSpeedTime) this.rawSpeedTime.start(started);
		let completed = false;
		let timer;
		const finish = (err, response) => {
			if (completed) return;
			completed = true;
			clearTimeout(timer);
			this.request = null;
			this.activity = '';
			this.lastActivity = Date.now();
			this.busyTime += this.lastActivity - started;
			if (body && this.rawSpeedTime) this.rawSpeedTime.end(this.lastActivity);
			if (err) this.errors++;
			cb(err, response);
		};

		const request = this.http.request(new URL(path, this.url), {method, headers, agent: this.agent}, (response) => {
			response.on('data', (chunk) => { this.bytesRecv += chunk.length; });
			response.once('error', finish);
			response.once('end', () => finish(null, response));
			response.resume();
		});
		this.request = request;
		request.once('error', finish);
		request.once('socket', () => { if (!request.reusedSocket) this.numConnects++; });
		timer = setTimeout(() => request.destroy(failure('timeout', 'Usebin HTTP request timed out')), timeout);
		if (body) {
			this.bytesSent += body.length;
			this.reqBytesSent += body.length;
		}
		request.end(body);
	}

	_run(attempt, cb) {
		if (this.closed) return process.nextTick(cb, failure('cancelled', 'Usebin connection closed'));
		let retries = 0;
		const finish = (err, result) => {
			this.cancel = null;
			clearTimeout(this.retryTimer);
			cb(err, result);
		};
		this.cancel = () => finish(failure('cancelled', 'Usebin connection closed'));
		const count = this.options.requestRetries || 0;
		const fallback = this.options.reconnectDelay || 1000;
		const run = () => attempt((err, result, delay) => {
			if (!this.cancel) return;
			if (err && delay != null && retries++ < count) {
				this.retryTimer = setTimeout(run, delay);
			} else {
				finish(err, result);
			}
		}, fallback);
		run();
	}

	_check(id, cb) {
		this._request('HEAD', articlePath('h', id), {}, undefined, this.options.timeout || 30000, cb);
	}

	stat(id, cb) {
		this._run((done, fallback) => this._check(id, (err, res) => {
			if (err) return done(err, null, fallback);
			if (res.statusCode === 200) return done(null, true);
			if (res.statusCode === 404) return done(null, false);
			done(failure('bad_response', 'Usebin article check returned HTTP ' + res.statusCode),
				null, this._retry(res, fallback));
		}), cb);
	}

	_retry(res, fallback) {
		if ([429, 500, 502, 503, 504].includes(res.statusCode)) return retryDelay(res.headers, fallback);
		return null;
	}

	post(post, cb) {
		const id = post.messageId;
		let path, data;
		try {
			path = articlePath('d', id);
			data = article(post);
		} catch (err) {
			return process.nextTick(cb, err, id);
		}
		const headers = data.headers;
		headers['Content-Type'] = 'application/octet-stream';
		headers['Content-Length'] = data.body.length;
		if (this.auth) headers.Authorization = 'Bearer ' + this.auth;
		const timeout = this.options.postTimeout || 120000;
		this._run((done, fallback) => {
			this._request('POST', path, headers, data.body, timeout, (err, res) => {
				if (this.closed) return;
				if (err) return done(err, null, fallback);
				if (res.statusCode === 200) return done(null, id);
				const rejection = failure('post_denied', 'Usebin rejected the post (HTTP ' + res.statusCode + ')');
				if (res.statusCode !== 409) return done(rejection, null, this._retry(res, fallback));
				// A retry can encounter a duplicate after a lost successful response.
				this._check(id, (err, check) => {
					if (err) return done(err, null, fallback);
					if (check.statusCode === 200) return done(null, id);
					done(rejection, null, this._retry(check, fallback));
				});
			});
		}, (err) => cb(err, id));
	}

	close(cb) {
		this.closed = true;
		if (this.cancel) this.cancel();
		if (this.request) this.request.destroy();
		this.agent.destroy();
		if (cb) process.nextTick(cb);
	}

	end(cb) {
		this.close(cb);
	}

	getCurrentActivity() { return this.activity || 'idle'; }
	numRequestsDetail() { return String(this.requests); }
	numErrorsDetail() { return String(this.errors); }
	timeStats(now) {
		const connected = now - this.started;
		const current = this.activity ? now - this.lastActivity : 0;
		return {connected, idle: Math.max(0, connected - this.busyTime - current)};
	}
}

module.exports = Usebin;
module.exports.endpoint = endpoint;
