/**
 * The Hilia "held -up reply" contract (2026-11-16): the phone subscribes to a
 * raw per-link topic DURABLE with manual ack; the browser produces replies as
 * `guaranteed: true, ttl: 600, wake: "silent"`. While the phone is away the
 * broker must hold the frame, fire ONE contentless SILENT wake keyed by the
 * phone's consumer name, replay the frame on the next SUBSCRIBE, keep it until
 * ACKed, and never replay it after the ttl.
 *
 * Usage: node tests/held-reply-topic.test.js
 */

'use strict';

const assert = require('assert');
const { test, run } = require('./runner');
const { startServer, delay } = require('./helpers');
const ioClient = require('socket.io-client');

function installPushEnv() {
    const prev = process.env.TYO_MQ_PUSH_TRANSPORT;
    process.env.TYO_MQ_PUSH_TRANSPORT = 'null';
    return { restore() { if (prev === undefined) delete process.env.TYO_MQ_PUSH_TRANSPORT; else process.env.TYO_MQ_PUSH_TRANSPORT = prev; } };
}
function connect(port) {
    return new Promise((resolve, reject) => {
        const socket = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
        const timer = setTimeout(() => { socket.disconnect(); reject(new Error('connect timeout')); }, 5000);
        socket.on('connect', () => { clearTimeout(timer); resolve(socket); });
        socket.on('connect_error', err => { clearTimeout(timer); reject(err); });
    });
}
function emitAck(socket, event, payload) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(event + ' ack timeout')), 3000);
        socket.emit(event, payload, res => { clearTimeout(timer); resolve(res); });
    });
}
const TOPIC = 'hilia-link-abc123-up';
const EVENT = 'CONSUME-tyo-mq-all-' + TOPIC;

async function armPhone(port) {
    const phone = await connect(port);
    phone.emit('CONSUMER', { name: 'chat-1' });
    phone.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic' });
    await delay(150);
    const reg = await emitAck(phone, 'PUSH_REGISTER', { identity: 'chat-1', transport: 'null', token: 'tok-phone', app_id: 'hilia' });
    assert.strictEqual(reg.ok, true, JSON.stringify(reg));
    return phone;
}

test('phone away: a guaranteed/ttl/wake:silent -up frame is held, wakes the phone silently once, is replayed on re-SUBSCRIBE and stays until ACKed', async () => {
    const env = installPushEnv();
    const srv = await startServer({ auth: { realms: { default: { push: { default_wake: 'alert', alert: { title: 'Hilia', body: 'New message' } } } } } });
    try {
        const nt = srv.server._push.config.transport;
        let phone = await armPhone(srv.port);
        phone.disconnect();                       // Doze: socket gone, subscription + registration retained
        await delay(150);

        const browser = await connect(srv.port);
        browser.emit('PRODUCER', { name: 'hilia-link-abc123' });
        await delay(100);
        browser.emit('PRODUCE', { event: TOPIC, message: { enc: true, sealed: 'bytes-1' }, from: 'hilia-link-abc123', guaranteed: true, ttl: 600, wake: 'silent' });
        await delay(400);

        assert.strictEqual(nt.sent.length, 1, 'exactly one wake for the dozing phone');
        assert.strictEqual(nt.sent[0].token, 'tok-phone', 'keyed by the phone\'s consumer name');
        assert.strictEqual(nt.sent[0].alert, undefined, 'wake:"silent" → no alert copy despite the realm default being alert');
        assert.ok(!('message' in nt.sent[0].payload) && !('sealed' in nt.sent[0].payload), 'contentless');

        // Phone wakes, re-identifies and re-SUBSCRIBEs: the held frame is replayed with a msgId.
        phone = await connect(srv.port);
        const got = [];
        phone.on(EVENT, m => got.push(m));
        phone.emit('CONSUMER', { name: 'chat-1' });
        phone.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic' });
        await delay(500);
        assert.strictEqual(got.length, 1, 'held frame replayed');
        assert.strictEqual(got[0].message.sealed, 'bytes-1');
        assert.ok(got[0].msgId || got[0].msg_id, 'replay carries a msgId for the manual ACK');

        // Not ACKed → comes back again on the next re-SUBSCRIBE; ACKed → gone.
        phone.disconnect(); await delay(100);
        phone = await connect(srv.port);
        const again = [];
        phone.on(EVENT, m => again.push(m));
        phone.emit('CONSUMER', { name: 'chat-1' });
        phone.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic' });
        await delay(500);
        assert.strictEqual(again.length, 1, 'un-ACKed frame is redelivered (at-most-once is the phone\'s digest guard)');
        const ack = await emitAck(phone, 'ACK', { msgId: again[0].msgId || again[0].msg_id });
        assert.strictEqual(ack.ok, true, JSON.stringify(ack));
        phone.disconnect(); await delay(100);
        phone = await connect(srv.port);
        const third = [];
        phone.on(EVENT, m => third.push(m));
        phone.emit('CONSUMER', { name: 'chat-1' });
        phone.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic' });
        await delay(400);
        assert.strictEqual(third.length, 0, 'ACKed frame is not replayed');
        // 1.12.11: the FIRST re-SUBSCRIBE above received the replay and the phone
        // closed cleanly WITHOUT ACKing it — a frame pending at a close, whatever
        // the reason, re-arms exactly one wake (coalesced). After the ACKed close
        // nothing was pending, so no third wake.
        assert.strictEqual(nt.sent.length, 2, 'one more wake for the un-ACKed frame at the clean close, none after the ACKed one');
        phone.disconnect(); browser.disconnect();
    } finally { await srv.close(); env.restore(); }
});

test('ttl: a held -up frame past its ttl is not replayed', async () => {
    const env = installPushEnv();
    const srv = await startServer();
    try {
        let phone = await armPhone(srv.port);
        phone.disconnect(); await delay(150);
        const browser = await connect(srv.port);
        browser.emit('PRODUCER', { name: 'hilia-link-abc123' });
        await delay(100);
        browser.emit('PRODUCE', { event: TOPIC, message: { enc: true, sealed: 'stale' }, from: 'hilia-link-abc123', guaranteed: true, ttl: 1, wake: 'silent' });
        await delay(1400);
        phone = await connect(srv.port);
        const got = [];
        phone.on(EVENT, m => got.push(m));
        phone.emit('CONSUMER', { name: 'chat-1' });
        phone.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic' });
        await delay(400);
        assert.strictEqual(got.length, 0, 'expired frame is dropped, never replayed as a stale reply');
        phone.disconnect(); browser.disconnect();
    } finally { await srv.close(); env.restore(); }
});

test('each wake decision is logged with realm, identity, kind and outcome (1.12.8) — the journal can answer "did the broker wake that phone?"', async () => {
    const env = installPushEnv();
    const srv = await startServer({ auth: { realms: { default: { push: { default_wake: 'alert', alert: { title: 'Hilia', body: 'New message' } } } } } });
    const lines = []; const base = srv.server.logger;
    srv.server.logger = Object.assign({}, base, { log: (...a) => { lines.push(a.map(String).join(' ')); }, warn: (...a) => { lines.push(a.map(String).join(' ')); } });
    try {
        const phone = await armPhone(srv.port);
        phone.disconnect();
        await delay(150);
        const browser = await connect(srv.port);
        browser.emit('PRODUCER', { name: 'hilia-link-abc123' });
        await delay(100);
        browser.emit('PRODUCE', { event: TOPIC, message: { enc: true, sealed: 'bytes-log' }, from: 'hilia-link-abc123', guaranteed: true, ttl: 600, wake: 'silent' });
        await delay(400);
        const wakeLines = lines.filter(l => /^push wake:/.test(l));
        const line = wakeLines.find(l => /realm='default' identity='chat-1' kind=silent outcome=sent/.test(l));
        assert.ok(line, 'wake decision logged: ' + JSON.stringify(wakeLines));
        assert.ok(!/tok-phone/.test(line) && !/bytes-log/.test(line), 'never the token or the payload');
        // a second frame inside the coalesce window logs the skip reason instead of a second send
        browser.emit('PRODUCE', { event: TOPIC, message: { enc: true, sealed: 'bytes-log-2' }, from: 'hilia-link-abc123', guaranteed: true, ttl: 600, wake: 'silent' });
        await delay(300);
        const second = lines.filter(l => /^push wake:/.test(l));
        assert.strictEqual(second.length, 2, JSON.stringify(second));
        assert.ok(/outcome=(coalesced|[a-z_-]+)/.test(second[1]) && !/outcome=sent/.test(second[1]), 'coalesced wake logged with its reason: ' + second[1]);
        browser.disconnect();
    } finally { await srv.close(); env.restore(); }
});

test('frozen phone (socket open, never ACKs): the first ack timeout fires the wake; at the retry cap the frame is HELD (not dead-lettered) and replays on re-SUBSCRIBE', async () => {
    const env = installPushEnv();
    const srv = await startServer({ auth: { realms: { default: { push: { default_wake: 'alert', alert: { title: 'Hilia', body: 'New message' } } } } } });
    const lines = []; const base = srv.server.logger;
    srv.server.logger = Object.assign({}, base, { log: (...a) => lines.push(a.map(String).join(' ')), warn: (...a) => lines.push(a.map(String).join(' ')) });
    try {
        const nt = srv.server._push.config.transport;
        // phone: connected, durable + manual ack, SHORT ack timeout and 2 attempts, registered for push — and it never ACKs (SIGSTOP)
        const phone = await connect(srv.port);
        phone.emit('CONSUMER', { name: 'chat-1' });
        phone.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic', ack_timeout: '300ms', retry: { max_attempts: 2, delay: '100ms' } });
        await delay(150);
        assert.strictEqual((await emitAck(phone, 'PUSH_REGISTER', { identity: 'chat-1', transport: 'null', token: 'tok-phone', app_id: 'hilia' })).ok, true);
        const seen = []; phone.on(EVENT, m => seen.push(m));            // delivered live… to a frozen app

        const browser = await connect(srv.port);
        browser.emit('PRODUCER', { name: 'hilia-link-abc123' });
        await delay(100);
        browser.emit('PRODUCE', { event: TOPIC, message: { enc: true, sealed: 'frozen-1' }, from: 'hilia-link-abc123', guaranteed: true, ttl: 600, wake: 'silent' });
        await delay(150);
        assert.strictEqual(seen.length, 1, 'delivered live (the socket is up)');
        assert.strictEqual(nt.sent.length, 0, 'no wake yet: consumer looked online');
        await delay(400);                                                // > ack_timeout 300 ms
        assert.strictEqual(nt.sent.length, 1, 'first ack timeout → ONE silent wake');
        assert.strictEqual(nt.sent[0].token, 'tok-phone'); assert.strictEqual(nt.sent[0].alert, undefined, 'frame hint silent wins over realm default alert');
        assert.ok(lines.some(l => /push wake: realm='default' identity='chat-1' kind=silent outcome=sent/.test(l)), 'decision logged');
        await delay(900);                                                // retry + second timeout → cap reached
        assert.ok(lines.some(l => /held after 2 unacked attempt\(s\) — consumer has a push endpoint/.test(l)), 'held, not dead-lettered: ' + JSON.stringify(lines.filter(l => /held|dead/i.test(l))));
        assert.ok(!lines.some(l => /DLQ|dead-letter/i.test(l) && !/held/.test(l)), 'nothing dead-lettered');

        // the app is unfrozen/reopened: it re-identifies and re-SUBSCRIBEs → the held frame replays
        phone.disconnect(); await delay(200);
        const phone2 = await connect(srv.port);
        const got = []; phone2.on(EVENT, m => got.push(m));
        phone2.emit('CONSUMER', { name: 'chat-1' });
        phone2.emit('SUBSCRIBE', { event: TOPIC, producer: 'TYO-MQ-ALL', consumer: 'chat-1', consumer_id: 'chat-1', durable: true, manual_ack: true, mode: 'topic' });
        await delay(500);
        assert.strictEqual(got.length, 1, 'held frame replayed on re-SUBSCRIBE: ' + JSON.stringify(got));
        assert.ok(got[0].msgId || got[0].msg_id || got[0].id, 'replay carries a msgId to ACK');
        phone2.disconnect(); browser.disconnect();
    } finally { await srv.close(); env.restore(); }
});

run();
