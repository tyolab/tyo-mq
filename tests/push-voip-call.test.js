'use strict';
/**
 * iOS call ringing: the `apns-voip` (PushKit) endpoint slot and the `call` wake.
 *
 * Contract (devmac / Hilia iOS, 2026-12-31):
 *  - PUSH_REGISTER {transport:"apns-voip", token, env} is ONE slot per identity,
 *    side by side with "apns".
 *  - wake:"call" (a call OFFER) → for an identity with an apns-voip endpoint,
 *    ONE PushKit push (push-type voip, topic <bundle>.voip, priority 10,
 *    expiration now+60, contentless) and NOT the alert; every other endpoint
 *    gets exactly what "alert" does.
 *  - "call" coalesces only with "call", on the 3 s alert window.
 *  - 410 / BadDeviceToken on the voip token drops only that slot.
 *  - HARD RULE: a voip push is only ever sent for a call wake (iOS kills apps
 *    that get a VoIP push without reporting a call).
 *
 * Usage: node tests/push-voip-call.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, run } = require('./runner');
const { PrivateKey, ServerCertificate } = require('@signalapp/libsignal-client');
const push = require('../lib/push');
const { startServer, delay } = require('./helpers');
const Factory = require('tyo-mq-client').Factory;

const ALERT = { title: 'Hilia', body: 'New message', collapse_id: 'hilia-chat', extra: { hilia: 'wake' } };

// A recording transport: answers each send with whatever `reply` returns.
function fakeTransport(name, reply) {
    return {
        name: name, sent: [],
        send(ep) { this.sent.push(ep); return Promise.resolve(reply ? reply(ep) : { ok: true }); },
    };
}
function cfgWith(transports) {
    return { transports: transports, transportNames: Object.keys(transports) };
}
function iphone(reg, realm, id) {
    reg.register(realm, id, { transport: 'apns', token: 'apns-tok', app_id: 'chat', env: 'production' });
    reg.register(realm, id, { transport: 'apns-voip', token: 'voip-tok', app_id: 'chat', env: 'production' });
}

// ── fireWake routing ────────────────────────────────────────────────────────

test('call → ONE voip push (call payload) instead of the apns alert; other transports get the plain alert', async () => {
    const apns = fakeTransport('apns'), voip = fakeTransport('apns-voip'), fcm = fakeTransport('fcm');
    const cfg = cfgWith({ apns: apns, 'apns-voip': voip, fcm: fcm });
    const reg = new push.TokenRegistry();
    iphone(reg, 'r', 'bob');
    reg.register('r', 'bob', { transport: 'fcm', token: 'fcm-tok' });
    const res = await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 1000, callAt: 1000 });
    assert.strictEqual(res.sent, 2);
    assert.strictEqual(voip.sent.length, 1);
    assert.deepStrictEqual(voip.sent[0].payload, { type: 'wake', v: 1, kind: 'call' });
    assert.strictEqual(apns.sent.length, 0, 'the same phone must not also get the alert');
    assert.strictEqual(fcm.sent.length, 1);
    assert.strictEqual(fcm.sent[0].payload.kind, 'alert', 'non-iOS endpoints get exactly the alert');
    assert.strictEqual(fcm.sent[0].alert.title, 'Hilia');
});

test('an identity without a voip slot: call == alert on every endpoint, apns included', async () => {
    const apns = fakeTransport('apns'), voip = fakeTransport('apns-voip');
    const cfg = cfgWith({ apns: apns, 'apns-voip': voip });
    const reg = new push.TokenRegistry();
    reg.register('r', 'bob', { transport: 'apns', token: 'apns-tok' });
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 1000, callAt: 1000 });
    assert.strictEqual(voip.sent.length, 0);
    assert.strictEqual(apns.sent.length, 1);
    assert.strictEqual(apns.sent[0].payload.kind, 'alert');
});

test('HARD RULE: silent and alert wakes never reach the voip slot; an undated or stale call is only an alert', async () => {
    const apns = fakeTransport('apns'), voip = fakeTransport('apns-voip');
    const cfg = cfgWith({ apns: apns, 'apns-voip': voip });
    const reg = new push.TokenRegistry();
    iphone(reg, 'r', 'bob');
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'silent', now: 1000 });
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'alert', alert: ALERT, now: 20000 });
    reg.resetCoalesce('r', 'bob');
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 40000 });            // undated
    reg.resetCoalesce('r', 'bob');
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 100000, callAt: 100000 - push.CALL_WAKE_MAX_AGE_MS - 1 }); // stale
    assert.strictEqual(voip.sent.length, 0, 'voip must only ever carry a fresh call');
    assert.deepStrictEqual(apns.sent.map((e) => e.payload.kind), [undefined, 'alert', 'alert', 'alert']);
});

test('call coalesces only with call (3 s); an earlier alert or silent wake never swallows it', async () => {
    const voip = fakeTransport('apns-voip');
    const cfg = cfgWith({ apns: fakeTransport('apns'), 'apns-voip': voip });
    const reg = new push.TokenRegistry();
    iphone(reg, 'r', 'bob');
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'silent', now: 1000 });
    await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'alert', alert: ALERT, now: 1100 });
    let r = await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 1200, callAt: 1200 });
    assert.strictEqual(r.skipped, undefined);
    r = await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 3000, callAt: 3000 });
    assert.strictEqual(r.skipped, 'coalesced');
    r = await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 4300, callAt: 4300 });
    assert.strictEqual(r.skipped, undefined);
    reg.resetCoalesce('r', 'bob');
    r = await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 4400, callAt: 4400 });
    assert.strictEqual(r.skipped, undefined, 'reconnect resets the call window too');
    assert.strictEqual(voip.sent.length, 3);
});

test('dead voip token (gone) drops ONLY the voip slot, and the call falls back to the apns alert', async () => {
    const apns = fakeTransport('apns'), voip = fakeTransport('apns-voip', () => ({ ok: false, gone: true }));
    const cfg = cfgWith({ apns: apns, 'apns-voip': voip });
    const reg = new push.TokenRegistry();
    iphone(reg, 'r', 'bob');
    const res = await push.fireWake(cfg, reg, 'r', 'bob', { kind: 'call', alert: ALERT, now: 1000, callAt: 1000 });
    assert.strictEqual(res.fallback, 1);
    assert.deepStrictEqual(reg.list('r', 'bob').map((e) => e.transport), ['apns']);
    assert.strictEqual(apns.sent.length, 1);
    assert.strictEqual(apns.sent[0].payload.kind, 'alert');
});

// ── the APNs voip frame ─────────────────────────────────────────────────────

function apnsTransport() {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const t = new push.ApnsTransport({
        p8: privateKey.export({ type: 'pkcs8', format: 'pem' }), keyId: 'KID1234567', teamId: 'TEAM123456',
        topic: 'au.com.tyo.hilia', defaultEnv: 'production',
    });
    t.requests = [];
    t._request = function (env, token, jwt, topic, frame) {
        t.requests.push({ env: env, token: token, topic: topic, frame: frame });
        return Promise.resolve(t.nextReply || { status: 200, body: '' });
    };
    return t;
}

test('voip frame: push-type voip, topic <bundle>.voip, priority 10, expires now+60, contentless body with the realm marker = "call"', async () => {
    const apns = apnsTransport();
    const voip = new push.ApnsVoipTransport(apns);
    const now = 1767139200000;
    const res = await voip.send({ token: 'voip-tok', env: 'sandbox', payload: push.buildWakePayload('call'), alert: ALERT, now: now });
    assert.strictEqual(res.ok, true);
    const r = apns.requests[0];
    assert.strictEqual(r.topic, 'au.com.tyo.hilia.voip');
    assert.strictEqual(r.env, 'sandbox');
    assert.strictEqual(r.frame.pushType, 'voip');
    assert.strictEqual(r.frame.priority, '10');
    assert.strictEqual(r.frame.expiration, String(now / 1000 + 60));
    assert.strictEqual(r.frame.collapseId, undefined);
    assert.deepStrictEqual(JSON.parse(r.frame.body.toString()), { type: 'wake', kind: 'call', hilia: 'call' });
    push.FORBIDDEN_WAKE_KEYS.forEach((k) => assert.ok(!(k in JSON.parse(r.frame.body.toString()))));
});

test('voip transport REFUSES anything that is not a call (no request made), and reports 410/BadDeviceToken as gone', async () => {
    const apns = apnsTransport();
    const voip = new push.ApnsVoipTransport(apns);
    for (const p of [push.buildWakePayload(), push.buildWakePayload('alert'), { message: 'hi', title: 'x' }, undefined]) {
        const r = await voip.send({ token: 't', payload: p, alert: ALERT });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.refused, 'not-a-call');
    }
    assert.strictEqual(apns.requests.length, 0);
    apns.nextReply = { status: 410, body: '{"reason":"Unregistered"}' };
    assert.strictEqual((await voip.send({ token: 't', payload: push.buildWakePayload('call') })).gone, true);
    apns.nextReply = { status: 400, body: '{"reason":"BadDeviceToken"}' };
    assert.strictEqual((await voip.send({ token: 't', payload: push.buildWakePayload('call') })).gone, true);
    apns.nextReply = { status: 503, body: '' };
    assert.strictEqual((await voip.send({ token: 't', payload: push.buildWakePayload('call') })).gone, undefined);
});

test('loadConfig: apns-voip exists exactly when apns is configured', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voip-'));
    const keyFile = path.join(dir, 'k.p8');
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    try {
        const cfg = push.loadConfig({ TYO_MQ_PUSH_TRANSPORT: 'null,apns', TYO_MQ_PUSH_APNS_KEY: keyFile,
            TYO_MQ_PUSH_APNS_KEY_ID: 'KID1234567', TYO_MQ_PUSH_APNS_TEAM_ID: 'TEAM123456', TYO_MQ_PUSH_APNS_TOPIC: 'au.com.tyo.hilia' });
        assert.ok(push.transportFor(cfg, 'apns-voip') instanceof push.ApnsVoipTransport);
        assert.strictEqual(push.transportFor(push.loadConfig({ TYO_MQ_PUSH_TRANSPORT: 'null' }), 'apns-voip'), null);
        assert.ok(push.KNOWN_TRANSPORTS.indexOf('apns-voip') >= 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── integration: PUSH_REGISTER slot + SEALED_DELIVER wake:"call" ───────────

function installEnv() {
    const root = PrivateKey.generate();
    const serverKey = PrivateKey.generate();
    const serverCert = ServerCertificate.new(1, serverKey.getPublicKey(), root);
    const keys = ['TYO_MQ_SEALED_SERVER_CERT', 'TYO_MQ_SEALED_SERVER_KEY', 'TYO_MQ_PUSH_TRANSPORT'];
    const prev = keys.map((k) => process.env[k]);
    process.env.TYO_MQ_SEALED_SERVER_CERT = Buffer.from(serverCert.serialize()).toString('base64');
    process.env.TYO_MQ_SEALED_SERVER_KEY = Buffer.from(serverKey.serialize()).toString('base64');
    process.env.TYO_MQ_PUSH_TRANSPORT = 'null';
    return { restore: () => keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; }) };
}
function call(client, event, payload) {
    return new Promise((resolve) => client.socket.emit(event, payload, resolve));
}
const clientOpts = (port) => ({ host: '127.0.0.1', port: port, protocol: 'http' });

test('PUSH_REGISTER apns-voip: one slot per identity beside apns, env validated; SEALED_DELIVER wake:"call" rings only the voip slot', async () => {
    const env = installEnv();
    const srv = await startServer({ auth: { realms: { default: { e2ee: 'required', push: { default_wake: 'alert', alert: ALERT } } } } });
    try {
        const voip = fakeTransport('apns-voip'), apns = fakeTransport('apns');
        srv.server._push.config.transports['apns-voip'] = voip;
        srv.server._push.config.transports.apns = apns;
        const uak = Buffer.alloc(16, 7);
        const bob = await new Factory(clientOpts(srv.port)).createConsumer('bob');
        await delay(150);
        await call(bob, 'SEALED_UAK_SET', { identity: 'bob', uak: uak.toString('base64'), mode: 'require-uak' });
        assert.strictEqual((await call(bob, 'PUSH_REGISTER', { identity: 'bob', transport: 'apns', token: 'apns-tok', env: 'sandbox' })).count, 1);
        assert.strictEqual((await call(bob, 'PUSH_REGISTER', { identity: 'bob', transport: 'apns-voip', token: 'voip-1', env: 'sandbox' })).count, 2);
        assert.strictEqual((await call(bob, 'PUSH_REGISTER', { identity: 'bob', transport: 'apns-voip', token: 'voip-2', env: 'sandbox' })).count, 2, 'a new PushKit token replaces the old one');
        assert.strictEqual((await call(bob, 'PUSH_REGISTER', { identity: 'bob', transport: 'apns-voip', token: 'voip-3', env: 'dev' })).code, 400);
        const eps = srv.server._push.registry.list('default', 'bob');
        assert.deepStrictEqual(eps.map((e) => [e.transport, e.token, e.env]), [['apns', 'apns-tok', 'sandbox'], ['apns-voip', 'voip-2', 'sandbox']]);
        bob.disconnect();
        await delay(150);

        const send = async (extra) => {
            const anon = await new Factory(clientOpts(srv.port)).createProducer();
            await delay(150);
            const res = await call(anon, 'SEALED_DELIVER', Object.assign({
                to: { realm: 'default', identity: 'bob' }, uak: uak.toString('base64'),
                blob: Buffer.from('x').toString('base64'), msg_id: 'm-' + Math.random().toString(36).slice(2, 8), ttl: 60,
            }, extra));
            anon.disconnect();
            await delay(80);
            return res;
        };
        assert.strictEqual((await send({ wake: 'alert' })).delivered, 'queued');
        assert.strictEqual(voip.sent.length, 0, 'an alert never reaches the voip slot');
        assert.strictEqual(apns.sent.length, 1);
        await send({ wake: 'call' });
        assert.strictEqual(voip.sent.length, 1, 'the call is not swallowed by the alert 0.3 s earlier');
        assert.strictEqual(voip.sent[0].token, 'voip-2');
        assert.strictEqual(voip.sent[0].payload.kind, 'call');
        assert.strictEqual(apns.sent.length, 1, 'no extra alert for the call');
        await send({ wake: 'silent' });
        assert.strictEqual(voip.sent.length, 1);
    } finally { await srv.close(); env.restore(); }
});

run();
