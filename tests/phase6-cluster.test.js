/**
 * Phase 6 (tier 1): cluster settings sync over Redis.
 *
 * Multiple tyo-mq nodes share one Redis. Managed settings (realms, keys,
 * tokens) written on any node propagate to every node, and signed manager
 * proofs cannot be replayed against a different node.
 *
 * The tests use an in-process fake Redis hub: every client created from the
 * hub shares the same keyspace and pub/sub channels, like one real server.
 *
 * Usage: node tests/phase6-cluster.test.js
 */

'use strict';

const assert = require('assert');
const ioClient = require('socket.io-client');
const adminSignature = require('tyo-mq-protocol').adminSignature;
const Authorization = require('tyo-mq-client').Authorization;
const { test, run } = require('./runner');
const { startServer, delay, waitFor } = require('./helpers');

const ADMIN_TOKEN = 'phase6-admin-token';

// ── fake redis hub ────────────────────────────────────────────────────────────

function FakeRedisHub() {
    this.values = {};
    this.expirations = {};
    this.subscribers = {};
}

FakeRedisHub.prototype.createClient = function () {
    return new FakeHubClient(this);
};

function FakeHubClient(hub) {
    this.hub = hub;
}

FakeHubClient.prototype._expired = function (key) {
    return this.hub.expirations[key] && this.hub.expirations[key] <= Date.now();
};

FakeHubClient.prototype.sendCommand = function (args) {
    const hub = this.hub;
    const cmd = String(args[0]).toUpperCase();
    const key = args[1];

    if (cmd === 'SET') {
        const value = args[2];
        let nx = false;
        let pxMs = null;
        for (let i = 3; i < args.length; i++) {
            const flag = String(args[i]).toUpperCase();
            if (flag === 'NX') nx = true;
            if (flag === 'PX') pxMs = Number(args[++i]);
        }
        const exists = hub.values[key] !== undefined && !this._expired(key);
        if (nx && exists)
            return Promise.resolve(null);
        hub.values[key] = value;
        delete hub.expirations[key];
        if (pxMs !== null)
            hub.expirations[key] = Date.now() + pxMs;
        return Promise.resolve('OK');
    }
    if (cmd === 'GET') {
        if (this._expired(key)) {
            delete hub.values[key];
            return Promise.resolve(null);
        }
        return Promise.resolve(hub.values[key] !== undefined ? hub.values[key] : null);
    }
    if (cmd === 'INCR') {
        const next = (Number(hub.values[key]) || 0) + 1;
        hub.values[key] = String(next);
        return Promise.resolve(next);
    }
    if (cmd === 'PUBLISH') {
        const listeners = (hub.subscribers[key] || []).slice();
        const message = args[2];
        setImmediate(function () {
            listeners.forEach(function (listener) {
                listener(message, key);
            });
        });
        return Promise.resolve(listeners.length);
    }
    if (cmd === 'DEL') {
        delete hub.values[key];
        delete hub.expirations[key];
        return Promise.resolve(1);
    }
    return Promise.reject(new Error('Unsupported fake redis command: ' + cmd));
};

FakeHubClient.prototype.subscribe = function (channel, listener) {
    this.hub.subscribers[channel] = this.hub.subscribers[channel] || [];
    this.hub.subscribers[channel].push(listener);
    return Promise.resolve();
};

FakeHubClient.prototype.duplicate = function () {
    return new FakeHubClient(this.hub);
};

FakeHubClient.prototype.quit = function () {
    return Promise.resolve();
};

// ── helpers ───────────────────────────────────────────────────────────────────

const RELAY_TOKEN = 'phase6-relay-both-token';

function clusterNode(hub, prefix) {
    return startServer({
        auth: {
            enabled: true,
            tokens: [
                { token: ADMIN_TOKEN, realm: '*', role: 'admin' },
                { token: RELAY_TOKEN, realm: 'phase6-relay-realm', role: 'both' }
            ]
        },
        cluster: {
            enabled: true,
            prefix: prefix,
            client: hub.createClient(),
            subscriber: hub.createClient()
        }
    });
}

function relayFactory(port) {
    const Factory = require('tyo-mq-client').Factory;
    return new Factory({
        host: '127.0.0.1',
        port: port,
        protocol: 'http',
        auth: { token: RELAY_TOKEN }
    });
}

function connect(port) {
    const socket = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] });
    return waitFor(socket, 'connect').then(() => socket);
}

function authenticate(socket, payload) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('authentication timeout')), 3000);
        function cleanup() {
            clearTimeout(timer);
            socket.off('AUTH_OK', onOk);
            socket.off('AUTH_FAIL', onFail);
        }
        function onOk(info) { cleanup(); resolve({ ok: true, info: info }); }
        function onFail(fail) { cleanup(); resolve({ ok: false, fail: fail }); }
        socket.once('AUTH_OK', onOk);
        socket.once('AUTH_FAIL', onFail);
        socket.emit('AUTHENTICATION', payload);
    });
}

function emitAck(socket, event, payload) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ' + event + ' ack')), 3000);
        socket.emit(event, payload, function (response) {
            clearTimeout(timer);
            resolve(response);
        });
    });
}

// ── tests ─────────────────────────────────────────────────────────────────────

test('management settings changes on one node propagate to peer nodes', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-propagate');
    const nodeB = await clusterNode(hub, 'p6-propagate');
    const optionsA = { host: '127.0.0.1', port: nodeA.port, protocol: 'http' };

    let socket;
    try {
        await delay(300); // let both nodes join the cluster

        await Authorization.authManagementCommand(ADMIN_TOKEN, {
            command: 'add_realm',
            realm: 'cluster-realm',
            required: true
        }, optionsA);
        await Authorization.authManagementCommand(ADMIN_TOKEN, {
            command: 'set_realm_key',
            realm: 'cluster-realm',
            key: 'cluster-psk'
        }, optionsA);
        await delay(400); // propagation

        // Node B must now enforce and accept the key set through node A.
        socket = await connect(nodeB.port);
        const withKey = await authenticate(socket, { realm: 'cluster-realm', role: 'consumer', key: 'cluster-psk' });
        assert.strictEqual(withKey.ok, true, JSON.stringify(withKey));
        assert.deepStrictEqual(withKey.info, { realm: 'cluster-realm', role: 'consumer' });
        socket.disconnect();

        socket = await connect(nodeB.port);
        const withoutKey = await authenticate(socket, { realm: 'cluster-realm', role: 'consumer' });
        assert.strictEqual(withoutKey.ok, false, 'node B must require the synced key');
        assert.strictEqual(withoutKey.fail.code, 401);
    } finally {
        if (socket) socket.disconnect();
        await nodeA.close();
        await nodeB.close();
    }
});

test('authorization token approved on one node authenticates on a peer node', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-approve');
    const nodeB = await clusterNode(hub, 'p6-approve');
    const optionsA = { host: '127.0.0.1', port: nodeA.port, protocol: 'http' };

    let socket;
    try {
        await delay(300);

        const submitted = await Authorization.submitAuthorizationRequest({
            realm: 'cluster-approve-realm',
            role: 'producer',
            client_id: 'cluster-client-1',
            client_name: 'Cluster Client',
            client_token: 'cluster-approved-token'
        }, optionsA);
        await Authorization.decideAuthorizationRequest(ADMIN_TOKEN, {
            request_id: submitted.request_id,
            approved: true,
            role: 'producer'
        }, optionsA);
        await delay(400);

        socket = await connect(nodeB.port);
        const granted = await authenticate(socket, { token: 'cluster-approved-token' });
        assert.strictEqual(granted.ok, true, JSON.stringify(granted));
        assert.deepStrictEqual(granted.info, { realm: 'cluster-approve-realm', role: 'producer' });
    } finally {
        if (socket) socket.disconnect();
        await nodeA.close();
        await nodeB.close();
    }
});

test('manager proof cannot be replayed against a peer node', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-replay');
    const nodeB = await clusterNode(hub, 'p6-replay');

    let socketA;
    let socketB;
    try {
        await delay(300);

        // One signed payload, sent verbatim to both nodes.
        const body = { command: 'get' };
        const payload = {
            body: body,
            proof: adminSignature.createAdminProof(ADMIN_TOKEN, 'AUTH_MANAGEMENT_COMMAND', body)
        };

        socketA = await connect(nodeA.port);
        const first = await emitAck(socketA, 'AUTH_MANAGEMENT_COMMAND', payload);
        assert.strictEqual(first.ok, true, JSON.stringify(first));

        socketB = await connect(nodeB.port);
        const replayed = await emitAck(socketB, 'AUTH_MANAGEMENT_COMMAND', payload);
        assert.strictEqual(replayed.ok, false, 'replayed proof must be rejected cluster-wide');
        assert.strictEqual(replayed.code, 401);
    } finally {
        if (socketA) socketA.disconnect();
        if (socketB) socketB.disconnect();
        await nodeA.close();
        await nodeB.close();
    }
});

test('a node joining later adopts the settings already in the cluster', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-late-join');
    const optionsA = { host: '127.0.0.1', port: nodeA.port, protocol: 'http' };

    let nodeC;
    let socket;
    try {
        await delay(300);

        await Authorization.authManagementCommand(ADMIN_TOKEN, {
            command: 'add_realm',
            realm: 'late-join-realm',
            required: true
        }, optionsA);
        await Authorization.authManagementCommand(ADMIN_TOKEN, {
            command: 'set_realm_key',
            realm: 'late-join-realm',
            key: 'late-join-psk'
        }, optionsA);
        await delay(200);

        nodeC = await clusterNode(hub, 'p6-late-join');
        await delay(400); // bootstrap from redis

        // The late joiner must ENFORCE the synced key, not merely accept it —
        // an unsynced node would let a key-less consumer straight in.
        socket = await connect(nodeC.port);
        const withoutKey = await authenticate(socket, { realm: 'late-join-realm', role: 'consumer' });
        assert.strictEqual(withoutKey.ok, false, 'late joiner must require the synced key');
        assert.strictEqual(withoutKey.fail.code, 401);
        socket.disconnect();

        socket = await connect(nodeC.port);
        const granted = await authenticate(socket, { realm: 'late-join-realm', role: 'consumer', key: 'late-join-psk' });
        assert.strictEqual(granted.ok, true, JSON.stringify(granted));
        assert.deepStrictEqual(granted.info, { realm: 'late-join-realm', role: 'consumer' });
    } finally {
        if (socket) socket.disconnect();
        if (nodeC) await nodeC.close();
        await nodeA.close();
    }
});

test('authorization request submitted on one node is decided from a peer node', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-authreq');
    const nodeB = await clusterNode(hub, 'p6-authreq');
    const optionsB = { host: '127.0.0.1', port: nodeB.port, protocol: 'http' };

    let requesterSocket;
    let clientSocket;
    try {
        await delay(300);

        // Requester connects to node A and keeps the socket open for the
        // approval notification.
        requesterSocket = await connect(nodeA.port);
        const approvedPromise = waitFor(requesterSocket, 'AUTHORIZATION_APPROVED', 6000);
        const submitted = await emitAck(requesterSocket, 'AUTHORIZATION_REQUEST', {
            realm: 'cross-node-auth-realm',
            role: 'consumer',
            client_id: 'cross-node-client',
            client_name: 'Cross Node Client',
            client_token: 'cross-node-client-token'
        });
        assert.strictEqual(submitted.ok, true, JSON.stringify(submitted));
        await delay(300);

        // A manager polling node B sees the request submitted via node A...
        const next = await Authorization.nextAuthorizationRequest(ADMIN_TOKEN, {}, optionsB);
        assert.ok(next.request, 'peer node must see the pending request');
        assert.strictEqual(next.request.request_id, submitted.request_id);
        assert.strictEqual(next.request.realm, 'cross-node-auth-realm');

        // ...and decides it there.
        const decision = await Authorization.decideAuthorizationRequest(ADMIN_TOKEN, {
            request_id: submitted.request_id,
            approved: true,
            role: 'consumer'
        }, optionsB);
        assert.strictEqual(decision.request.status, 'approved');

        // The requester, connected to node A, still gets the notification.
        const approved = await approvedPromise;
        assert.strictEqual(approved.request_id, submitted.request_id);
        assert.strictEqual(approved.realm, 'cross-node-auth-realm');

        // The approved token authenticates against node A too (settings sync).
        await delay(300);
        clientSocket = await connect(nodeA.port);
        const granted = await authenticate(clientSocket, { token: 'cross-node-client-token' });
        assert.strictEqual(granted.ok, true, JSON.stringify(granted));
        assert.deepStrictEqual(granted.info, { realm: 'cross-node-auth-realm', role: 'consumer' });
    } finally {
        if (requesterSocket) requesterSocket.disconnect();
        if (clientSocket) clientSocket.disconnect();
        await nodeA.close();
        await nodeB.close();
    }
});

test('live message from a producer on one node reaches a consumer on a peer node', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-relay');
    const nodeB = await clusterNode(hub, 'p6-relay');

    let producer;
    let consumer;
    let topicConsumer;
    try {
        await delay(300);

        producer = await relayFactory(nodeA.port).createProducer('relay-producer');
        consumer = await relayFactory(nodeB.port).createConsumer('relay-consumer');
        topicConsumer = await relayFactory(nodeB.port).createConsumer('relay-topic-consumer');

        const received = [];
        consumer.subscribe(producer.name, 'cross-node-event', function (message) {
            received.push(message);
        });
        const topicReceived = [];
        topicConsumer.subscribe('org/relay/+/cmd', function (message) {
            topicReceived.push(message);
        }, { mode: 'topic' });
        await delay(400);

        producer.produce('cross-node-event', 'over-the-wire');
        producer.produce('org/relay/m1/cmd', 'topic-over-the-wire');
        await delay(900);

        assert.deepStrictEqual(received, ['over-the-wire'],
            'consumer on peer node must receive exactly one copy');
        assert.deepStrictEqual(topicReceived, ['topic-over-the-wire'],
            'topic subscriber on peer node must receive exactly one copy');
    } finally {
        if (producer) producer.disconnect();
        if (consumer) consumer.disconnect();
        if (topicConsumer) topicConsumer.disconnect();
        await nodeA.close();
        await nodeB.close();
    }
});

test('realm broadcast reaches subscribers connected to peer nodes', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-relay-bcast');
    const nodeB = await clusterNode(hub, 'p6-relay-bcast');

    let producer;
    let consumer;
    try {
        await delay(300);

        producer = await relayFactory(nodeA.port).createProducer('relay-bcast-producer');
        consumer = await relayFactory(nodeB.port).createConsumer('relay-bcast-consumer');

        const received = [];
        consumer.subscribe(producer.name, 'bcast-event', function (message) {
            received.push(message);
        });
        await delay(400);

        producer.produce('bcast-event', 'realm-wide', { broadcast: 'realm' });
        await delay(900);

        assert.deepStrictEqual(received, ['realm-wide'],
            'broadcast must reach the peer node exactly once');
    } finally {
        if (producer) producer.disconnect();
        if (consumer) consumer.disconnect();
        await nodeA.close();
        await nodeB.close();
    }
});

test('E2EE key published on one node is discoverable from peer and late-joining nodes', async () => {
    const hub = new FakeRedisHub();
    const nodeA = await clusterNode(hub, 'p6-e2ee-keys');
    const nodeB = await clusterNode(hub, 'p6-e2ee-keys');

    let consumer;
    let producerB;
    let producerC;
    let nodeC;
    try {
        await delay(300);

        consumer = await relayFactory(nodeA.port).createConsumer('p6-key-consumer');
        producerB = await relayFactory(nodeB.port).createProducer('p6-key-producer');
        await delay(200);

        const published = await consumer.publishKey({
            key_id: 'p6-k1', alg: 'ecdh-es-p256-a256gcm', public_key: 'P6-PUBKEY'
        });
        assert.strictEqual(published.ok, true);
        await delay(400); // mirror → redis → peer change notification → adoption

        // A peer node that was already running sees the key.
        const fromB = await producerB.lookupKey('p6-key-consumer');
        assert.strictEqual(fromB.length, 1, 'peer node must see the published key');
        assert.strictEqual(fromB[0].key_id, 'p6-k1');
        assert.strictEqual(fromB[0].public_key, 'P6-PUBKEY');

        // A node that joins AFTER the publish adopts the directory at startup.
        nodeC = await clusterNode(hub, 'p6-e2ee-keys');
        await delay(400);
        producerC = await relayFactory(nodeC.port).createProducer('p6-late-producer');
        await delay(200);
        const fromC = await producerC.lookupKey('p6-key-consumer');
        assert.strictEqual(fromC.length, 1, 'late-joining node must adopt the directory');
        assert.strictEqual(fromC[0].public_key, 'P6-PUBKEY');
    } finally {
        if (consumer) consumer.disconnect();
        if (producerB) producerB.disconnect();
        if (producerC) producerC.disconnect();
        await nodeA.close();
        await nodeB.close();
        if (nodeC) await nodeC.close();
    }
});

test('cluster enabled by a settings (re)load AFTER start joins the cluster (file-configured nodes used to stay silently single-node)', async () => {
    const { startServer, delay } = require('./helpers');
    const hub = new FakeRedisHub();
    // Node 1: cluster from constructor options (as before) — publishes settings.
    const n1 = await startServer({ cluster: { enabled: true, client: hub.createClient(), subscriber: hub.createClient(), node_id: 'n1' } });
    await n1.server.cluster.ready;
    // Node 2: starts WITHOUT a cluster block (what happens when TYO_MQ_SETTINGS_FILE
    // is still being read), then the settings land and enable it.
    const n2 = await startServer({});
    try {
        assert.strictEqual(n2.server.cluster, null, 'no cluster before the settings land');
        n2.server.options.cluster = { enabled: true, client: hub.createClient(), subscriber: hub.createClient(), node_id: 'n2' };   // raw clients stand in for a file's redis_url
        // The real race: the settings FILE is read asynchronously after start().
        const fs = require('fs'), os = require('os'), path = require('path');
        const file = path.join(os.tmpdir(), 'tyo-mq-test-cluster-late-' + process.pid + '.json');
        fs.writeFileSync(file, JSON.stringify({ cluster: { enabled: true } }));
        n2.server.loadSettings(file);
        for (let i = 0; i < 40 && !n2.server.cluster; i++) await delay(25);
        try { fs.unlinkSync(file); } catch (e) {}
        assert.ok(n2.server.cluster, 'initCluster ran when the settings file landed');
        await n2.server.cluster.ready;
        assert.strictEqual(n2.server.cluster.nodeId, 'n2');
        // The RELAY must be wired too (it used to be wired only at create()): a
        // producer on node 1 reaches a consumer on the late-enabled node 2.
        await delay(200);
        const producer = await relayFactory(n1.port).createProducer('late-relay-producer');
        const consumer = await relayFactory(n2.port).createConsumer('late-relay-consumer');
        const received = [];
        consumer.subscribe(producer.name, 'late-cross-node', function (m) { received.push(m); });
        await delay(400);
        producer.produce('late-cross-node', 'relayed-after-late-join');
        await delay(900);
        assert.deepStrictEqual(received, ['relayed-after-late-join'], 'relay wired on the late-joined node');
        producer.disconnect(); consumer.disconnect();
        // idempotent: a second change does not create a second sync
        const before = n2.server.cluster;
        n2.server.settings.merge({ cluster: { enabled: true, prefix: 'tyo-mq:cluster' } });
        await delay(30);
        assert.strictEqual(n2.server.cluster, before, 'no re-init on later changes');
    } finally { await n2.close(); await n1.close(); }
});

test("a node keeps its OWN `cluster` block (node_id) when it adopts a peer's settings — two nodes with one id would drop each other's relayed messages", async () => {
    const { startServer, delay } = require('./helpers');
    const hub = new FakeRedisHub();
    const n1 = await startServer({ cluster: { enabled: true, client: hub.createClient(), subscriber: hub.createClient(), node_id: 'keep-1', prefix: 'tyo-mq:keep' } });
    await n1.server.cluster.ready;
    // node 1's published document carries its cluster block (node_id keep-1)
    n1.server.settings.merge({ cluster: { enabled: true, node_id: 'keep-1', prefix: 'tyo-mq:keep' }, auth: { realms: { 'apps:keep:r': { required: true } } } });
    await delay(50);
    const n2 = await startServer({ cluster: { enabled: true, client: hub.createClient(), subscriber: hub.createClient(), node_id: 'keep-2', prefix: 'tyo-mq:keep' } });
    try {
        await n2.server.cluster.ready;
        await delay(100);
        const c2 = n2.server.settings.get('cluster') || {};
        assert.notStrictEqual(c2.node_id, 'keep-1', 'peer node_id must not be adopted: ' + JSON.stringify(c2));
        assert.strictEqual(n2.server.cluster.nodeId, 'keep-2');
        // (managed-setting propagation is covered by the first tests in this file)
        // and the relay works (distinct ids)
        const producer = await relayFactory(n1.port).createProducer('keep-producer');
        const consumer = await relayFactory(n2.port).createConsumer('keep-consumer');
        const received = [];
        consumer.subscribe(producer.name, 'keep-event', function (m) { received.push(m); });
        await delay(400);
        producer.produce('keep-event', 'across');
        await delay(900);
        assert.deepStrictEqual(received, ['across']);
        producer.disconnect(); consumer.disconnect();
    } finally { await n2.close(); await n1.close(); }
});

// ── resilience (2026-12-12 gateway outage) ────────────────────────────────────

// A hub client whose first N connects fail, like Redis being unreachable while
// the broker boots, and which can emit node-redis lifecycle events.
const EventEmitter = require('events');
function FlakyHubClient(hub, state) {
    FakeHubClient.call(this, hub);
    EventEmitter.call(this);
    this.state = state;
    this.isOpen = false;
}
Object.setPrototypeOf(FlakyHubClient.prototype, FakeHubClient.prototype);
Object.assign(FlakyHubClient.prototype, EventEmitter.prototype);
FlakyHubClient.prototype.connect = function () {
    if (this.state.failConnects > 0) {
        this.state.failConnects--;
        const err = new Error('connect EHOSTUNREACH 192.0.2.1:6379');
        return Promise.reject(err);
    }
    this.isOpen = true;
    return Promise.resolve();
};
FlakyHubClient.prototype.destroy = function () { this.isOpen = false; this.state.destroyed++; };

function recordingFetch(sent) {
    return function (url, init) {
        sent.push({ title: init.headers.Title, priority: init.headers.Priority, body: init.body, auth: init.headers.Authorization });
        return Promise.resolve({ ok: true, status: 200 });
    };
}

test('a redis socket error on a cluster client is logged, never crashes the broker (unhandled error event)', async () => {
    const ClusterSync = require('../lib/cluster');
    const hub = new FakeRedisHub();
    const state = { failConnects: 0, destroyed: 0 };
    const client = new FlakyHubClient(hub, state);
    const subscriber = new FlakyHubClient(hub, state);
    const sync = new ClusterSync({ client, subscriber, node_id: 'x' });
    const changes = [];
    sync.onStateChange((next, prev) => changes.push(prev + '>' + next));
    await sync.connect();
    assert.strictEqual(sync.state, 'ok');
    // Without a listener this throws "Unhandled 'error' event" and kills the process.
    client.emit('error', Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    assert.strictEqual(sync.state, 'down');
    subscriber.emit('reconnecting');
    client.emit('ready');
    assert.strictEqual(sync.state, 'down', 'still down until BOTH clients are ready');
    subscriber.emit('ready');
    assert.strictEqual(sync.state, 'ok');
    assert.deepStrictEqual(changes, ['connecting>ok', 'ok>down', 'down>ok']);
});

test('cluster sync whose first connect fails (redis down at boot) retries and joins the relay — and alerts', async () => {
    const hub = new FakeRedisHub();
    const state = { failConnects: 1, destroyed: 0 };
    const sent = [];
    const nodeA = await clusterNode(hub, 'p6-retry');
    const nodeB = await startServer({
        auth: {
            enabled: true,
            tokens: [
                { token: ADMIN_TOKEN, realm: '*', role: 'admin' },
                { token: RELAY_TOKEN, realm: 'phase6-relay-realm', role: 'both' }
            ]
        },
        cluster: {
            enabled: true, prefix: 'p6-retry', node_id: 'retry-b', retry_min_ms: 300,
            client: new FlakyHubClient(hub, state), subscriber: new FlakyHubClient(hub, state)
        },
        alerts: { enabled: true, url: 'http://notify.invalid/notify/t', token: 'tkn', crash: false, on_start: false, fetch: recordingFetch(sent) }
    });
    let producer, consumer;
    try {
        await delay(1200);
        assert.strictEqual(state.failConnects, 0, 'the failing connect was attempted');
        assert.ok(state.destroyed >= 1, 'the failed sync was torn down');

        producer = await relayFactory(nodeA.port).createProducer('retry-producer');
        consumer = await relayFactory(nodeB.port).createConsumer('retry-consumer');
        const received = [];
        consumer.subscribe(producer.name, 'retry-event', m => received.push(m));
        await delay(400);
        producer.produce('retry-event', 'after-retry');
        await delay(900);
        assert.deepStrictEqual(received, ['after-retry'], 'node B must receive relayed messages after the retry');

        const titles = sent.map(a => a.title);
        assert.ok(titles.some(t => /retry-b|FAILED to start/.test(t) && /FAILED to start/.test(t)), 'startup failure alerted: ' + titles);
        assert.ok(titles.some(t => /recovered/.test(t)), 'recovery alerted: ' + titles);
        assert.ok(sent.every(a => a.auth === 'Bearer tkn'));
        assert.ok(sent.every(a => !/tkn/.test(a.body) && !/tkn/.test(a.title)), 'token never in alert text');
    } finally {
        if (producer) producer.disconnect();
        if (consumer) consumer.disconnect();
        await nodeB.close();
        await nodeA.close();
    }
});

test('a running cluster that loses redis alerts once after the grace period, and again on recovery', async () => {
    const hub = new FakeRedisHub();
    const state = { failConnects: 0, destroyed: 0 };
    const sent = [];
    const client = new FlakyHubClient(hub, state);
    const subscriber = new FlakyHubClient(hub, state);
    const node = await startServer({
        cluster: { enabled: true, prefix: 'p6-down', node_id: 'down-n', down_alert_after_ms: 200, client, subscriber },
        alerts: { enabled: true, url: 'http://notify.invalid/notify/t', no_token: true, crash: false, on_start: false, fetch: recordingFetch(sent) }
    });
    try {
        await delay(200);
        // A blip shorter than the grace period stays quiet.
        client.emit('error', new Error('read ETIMEDOUT'));
        await delay(50);
        client.emit('ready');
        await delay(300);
        assert.strictEqual(sent.length, 0, 'short blip must not alert: ' + sent.map(a => a.title));

        client.emit('error', new Error('read ETIMEDOUT'));
        await delay(400);
        assert.ok(sent.some(a => /DOWN/.test(a.title) && a.priority === '5'), 'down alerted: ' + sent.map(a => a.title));
        client.emit('ready');
        await delay(50);
        assert.ok(sent.some(a => /recovered/.test(a.title)), 'recovery alerted: ' + sent.map(a => a.title));
    } finally {
        await node.close();
    }
});

test("a node keeps its OWN `alerts` block when it adopts a peer's settings", async () => {
    const hub = new FakeRedisHub();
    const n1 = await startServer({ cluster: { enabled: true, client: hub.createClient(), subscriber: hub.createClient(), node_id: 'al-1', prefix: 'tyo-mq:al' } });
    n1.server.settings.merge({ cluster: { enabled: true, node_id: 'al-1', prefix: 'tyo-mq:al' }, alerts: { enabled: false, name: 'one' } });
    await delay(200);
    const n2 = await startServer({ cluster: { enabled: true, client: hub.createClient(), subscriber: hub.createClient(), node_id: 'al-2', prefix: 'tyo-mq:al' } });
    try {
        n2.server.settings.merge({ alerts: { enabled: false, name: 'two' } });
        await delay(100);
        // A peer publishes a settings document carrying ITS alerts block.
        const ClusterSync = require('../lib/cluster');
        const peer = new ClusterSync({ client: hub.createClient(), subscriber: hub.createClient(), node_id: 'al-peer', prefix: 'tyo-mq:al' });
        await peer.connect();
        await peer.publishSettings({ alerts: { enabled: false, name: 'peer' }, marker: 'from-peer' });
        await delay(400);
        assert.strictEqual(n2.server.settings.get('marker'), 'from-peer', 'node 2 adopted the peer document');
        assert.strictEqual(n2.server.settings.get('alerts').name, 'two', 'node 2 kept its own alerts block');
    } finally { await n2.close(); await n1.close(); }
});

test('alerts dedupe by key within the repeat window and never throw on transport failure', async () => {
    const Alerts = require('../lib/alerts');
    let now = 1000;
    const sent = [];
    const a = new Alerts({ now: () => now, config: { url: 'http://x/notify/t', no_token: true, repeat_ms: 1000, fetch: recordingFetch(sent) } });
    assert.strictEqual(await a.send('k', { title: 't' }), true);
    assert.strictEqual(await a.send('k', { title: 't' }), false);
    now += 1001;
    assert.strictEqual(await a.send('k', { title: 't' }), true);
    const failing = new Alerts({ config: { url: 'http://x', no_token: true, fetch: () => Promise.reject(new Error('net down')) } });
    assert.strictEqual(await failing.send('k', {}), false);
    const disabled = new Alerts({ config: {} });
    assert.strictEqual(disabled.enabled, false);
});

run();
