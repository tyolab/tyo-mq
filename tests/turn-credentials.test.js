/**
 * TURN_CREDENTIALS — coturn REST (use-auth-secret) logins for call relay.
 *
 *   username   = "<unix expiry>:<random tag>"  (no identity)
 *   credential = base64(HMAC-SHA1(secret, username))
 *
 * Usage: node tests/turn-credentials.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, run } = require('./runner');
const Factory = require('tyo-mq-client').Factory;
const { startServer, delay } = require('./helpers');
const Turn = require('../lib/turn-credentials');

const SECRET = 'a'.repeat(64);
function secretFile(content) {
    const f = path.join(os.tmpdir(), 'tyo-mq-turn-' + process.pid + '-' + Math.random().toString(36).slice(2));
    fs.writeFileSync(f, content, { mode: 0o600 });
    return f;
}
const URLS = ['turn:turn-hk.tyo.com.au:3478?transport=udp', 'turn:turn-hk.tyo.com.au:3478?transport=tcp'];
function clientOpts(port) { return { host: '127.0.0.1', port: port, protocol: 'http' }; }
function emitCall(client, event, payload) {
    return new Promise((resolve) => client.socket.emit(event, payload, resolve));
}

test('mint: username is "<expiry>:<tag>", credential is base64 HMAC-SHA1 of it under the trimmed secret', () => {
    const m = Turn.mint(SECRET, 3600, 1_700_000_000_000, 'cafe');
    assert.strictEqual(m.username, '1700003600:cafe');
    assert.strictEqual(m.credential, crypto.createHmac('sha1', SECRET).update('1700003600:cafe').digest('base64'));
});

test('normalizeConfig: needs secret_file + valid urls; ttl clamped to [600, 86400]; junk urls dropped', () => {
    assert.strictEqual(Turn.normalizeConfig(null), null);
    assert.strictEqual(Turn.normalizeConfig({ urls: URLS }), null);
    assert.strictEqual(Turn.normalizeConfig({ secret_file: '/x', urls: ['http://evil', 'turn:bad host'] }), null);
    const c = Turn.normalizeConfig({ secret_file: '/x', urls: URLS.concat(['stun:x']), ttl_seconds: 5 });
    assert.deepStrictEqual(c.urls, URLS);
    assert.strictEqual(c.ttl, 600);
    assert.strictEqual(Turn.normalizeConfig({ secret_file: '/x', urls: URLS }).ttl, 3600);
    assert.strictEqual(Turn.normalizeConfig({ secret_file: '/x', urls: URLS, enabled: false }), null);
});

test('RateWindow: N per hour per key, then 429 with retry_after; frees after the hour', () => {
    const w = new Turn.RateWindow();
    for (let i = 0; i < 3; i++) assert.ok(w.take('k', 3, 1000 + i).ok);
    const no = w.take('k', 3, 2000);
    assert.strictEqual(no.ok, false);
    assert.ok(no.retry_after > 0 && no.retry_after <= 3600);
    assert.ok(w.take('other', 3, 2000).ok, 'keys are independent');
    assert.ok(w.take('k', 3, 1000 + 3600 * 1000).ok, 'oldest hit aged out');
});

test('RPC: an authenticated socket gets {urls, username, credential, ttl}; the credential verifies; secret file whitespace stripped', async () => {
    const f = secretFile(SECRET + '\n');
    const srv = await startServer({ turn: { secret_file: f, urls: URLS, ttl_seconds: 3600 } });
    try {
        const alice = await new Factory(clientOpts(srv.port)).createConsumer('alice');
        await delay(120);
        const before = Math.floor(Date.now() / 1000);
        const r = await emitCall(alice, 'TURN_CREDENTIALS', {});
        assert.strictEqual(r.ok, true, JSON.stringify(r));
        assert.deepStrictEqual(Object.keys(r).sort(), ['credential', 'ok', 'ttl', 'urls', 'username']);
        assert.deepStrictEqual(r.urls, URLS);
        assert.strictEqual(r.ttl, 3600);
        const [exp, tag] = r.username.split(':');
        assert.ok(Number(exp) >= before + 3600 && Number(exp) <= before + 3602);
        assert.match(tag, /^[0-9a-f]{16}$/);
        assert.ok(r.username.indexOf('alice') < 0, 'no identity in the username');
        assert.strictEqual(r.credential, crypto.createHmac('sha1', SECRET).update(r.username).digest('base64'));
        const r2 = await emitCall(alice, 'TURN_CREDENTIALS', {});
        assert.notStrictEqual(r2.username, r.username, 'fresh tag per mint');
        alice.disconnect();
    } finally { await srv.close(); fs.unlinkSync(f); }
});

test('RPC: 404 when not configured, 403 outside the configured realm, 503 when the secret file is missing, 429 past the hourly rate', async () => {
    let srv = await startServer({});
    try {
        const a = await new Factory(clientOpts(srv.port)).createConsumer('a');
        await delay(120);
        assert.strictEqual((await emitCall(a, 'TURN_CREDENTIALS', {})).code, 404);
        a.disconnect();
    } finally { await srv.close(); }

    srv = await startServer({ turn: { secret_file: '/nonexistent/turn.secret', urls: URLS, realm: 'apps:hilia:chat' } });
    try {
        const a = await new Factory(clientOpts(srv.port)).createConsumer('a');
        await delay(120);
        assert.strictEqual((await emitCall(a, 'TURN_CREDENTIALS', {})).code, 403, 'default realm is not the configured one');
        a.disconnect();
    } finally { await srv.close(); }

    srv = await startServer({ turn: { secret_file: '/nonexistent/turn.secret', urls: URLS } });
    try {
        const a = await new Factory(clientOpts(srv.port)).createConsumer('a');
        await delay(120);
        const r = await emitCall(a, 'TURN_CREDENTIALS', {});
        assert.strictEqual(r.code, 503);
        assert.ok(r.message.indexOf('/nonexistent') < 0, 'no path leak');
        a.disconnect();
    } finally { await srv.close(); }

    const f = secretFile(SECRET);
    srv = await startServer({ turn: { secret_file: f, urls: URLS, rate_per_hour: 2 } });
    try {
        const a = await new Factory(clientOpts(srv.port)).createConsumer('a');
        await delay(120);
        assert.strictEqual((await emitCall(a, 'TURN_CREDENTIALS', {})).ok, true);
        assert.strictEqual((await emitCall(a, 'TURN_CREDENTIALS', {})).ok, true);
        const r = await emitCall(a, 'TURN_CREDENTIALS', {});
        assert.strictEqual(r.code, 429);
        assert.ok(r.retry_after > 0);
        a.disconnect();
    } finally { await srv.close(); fs.unlinkSync(f); }
});

run();
