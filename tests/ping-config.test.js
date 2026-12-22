/**
 * The broker's heartbeat (socket.io pingInterval / pingTimeout) is set per
 * deploy via TYO_MQ_PING_INTERVAL_MS / TYO_MQ_PING_TIMEOUT_MS; the defaults
 * stay 5 s / 10 s. Checked from the engine.io open packet a client receives.
 *
 * Usage: node tests/ping-config.test.js
 */

'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { test, run } = require('./runner');

const ENTRY = path.resolve(__dirname, '..', 'server.js');

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
        srv.on('error', reject);
    });
}

function openPacket(port) {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`, res => {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => {
                try { resolve(JSON.parse(body.slice(body.indexOf('{')))); } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

async function withBroker(env, fn) {
    const port = await freePort();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tyo-mq-ping-'));
    const childEnv = Object.assign({}, process.env, env);
    delete childEnv.TYO_MQ_SETTINGS_FILE;
    const child = spawn(process.execPath, [ENTRY, '--port', String(port)], { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', d => output += d);
    child.stderr.on('data', d => output += d);
    try {
        let packet;
        for (let i = 0; i < 50 && !packet; i++) {
            await new Promise(r => setTimeout(r, 100));
            try { packet = await openPacket(port); } catch (e) { /* not up yet */ }
        }
        assert.ok(packet, 'broker answered the handshake; output:\n' + output);
        await fn(packet, () => output);
    } finally {
        child.kill('SIGTERM');
        await new Promise(r => child.once('exit', r));
        fs.rmSync(cwd, { recursive: true, force: true });
    }
}

test('default heartbeat stays 5 s / 10 s', async () => {
    await withBroker({ TYO_MQ_PING_INTERVAL_MS: '', TYO_MQ_PING_TIMEOUT_MS: '' }, packet => {
        assert.strictEqual(packet.pingInterval, 5000);
        assert.strictEqual(packet.pingTimeout, 10000);
    });
});

test('TYO_MQ_PING_INTERVAL_MS / TYO_MQ_PING_TIMEOUT_MS set the heartbeat', async () => {
    await withBroker({ TYO_MQ_PING_INTERVAL_MS: '25000', TYO_MQ_PING_TIMEOUT_MS: '60000' }, (packet, out) => {
        assert.strictEqual(packet.pingInterval, 25000);
        assert.strictEqual(packet.pingTimeout, 60000);
        assert.ok(/Heartbeat: pingInterval 25000 ms, pingTimeout 60000 ms/.test(out()), 'logged');
    });
});

test('an invalid value is ignored (and said so) instead of breaking the broker', async () => {
    await withBroker({ TYO_MQ_PING_INTERVAL_MS: '25s', TYO_MQ_PING_TIMEOUT_MS: '50' }, (packet, out) => {
        assert.strictEqual(packet.pingInterval, 5000);
        assert.strictEqual(packet.pingTimeout, 10000);
        assert.ok(/Ignoring TYO_MQ_PING_INTERVAL_MS/.test(out()));
        assert.ok(/Ignoring TYO_MQ_PING_TIMEOUT_MS/.test(out()));
    });
});

run();
