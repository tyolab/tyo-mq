/**
 * @file cluster.js
 *
 * Cluster settings sync over Redis (Phase 6, tier 1).
 *
 * All tyo-mq nodes in a cluster connect to ONE shared Redis. The managed
 * settings document (auth tokens, realms, keys, persistence) lives under a
 * single key; every change is announced on a pub/sub channel so peers reload
 * it. Signed manager-proof nonces are claimed with SET NX PX so a proof can
 * be used on exactly one node cluster-wide.
 *
 * Keyspace (under `prefix`, default 'tyo-mq:cluster'):
 *   <prefix>:settings            JSON {settings, node_id, updated_at}
 *   <prefix>:settings:rev        monotonically increasing revision counter
 *   <prefix>:settings:changed    pub/sub channel: JSON {revision, node_id}
 *   <prefix>:nonce:<nonce>       claimed manager-proof nonces (PX TTL)
 */

'use strict';

const crypto = require('crypto');

function ClusterSync(options) {
    options = options || {};

    this.prefix = options.prefix || options.channel_prefix || options.channelPrefix || 'tyo-mq:cluster';
    this.nodeId = options.node_id || options.nodeId || crypto.randomBytes(8).toString('hex');
    this.logger = options.logger || null;

    this.client = options.client || null;
    this.subscriber = options.subscriber || null;
    this.ownsClient = !this.client;

    if (!this.client) {
        var redis;
        try {
            redis = require('redis');
        }
        catch (err) {
            throw new Error('Cluster sync requires the redis package. Run npm install.');
        }
        var url = options.redis_url || options.redisUrl || options.url;
        if (!url)
            throw new Error('Cluster sync requires a redis url (cluster.redis_url or storage_options.url)');
        this.client = redis.createClient({url: url});
    }

    if (!this.subscriber) {
        if (typeof this.client.duplicate !== 'function')
            throw new Error('Cluster sync requires a subscriber client (client.duplicate is unavailable)');
        this.subscriber = this.client.duplicate();
    }

    // Connection state, for /health and operator alerts. 'connecting' until
    // both clients are ready, 'ok' while they are, 'down' after a drop (node-redis
    // reconnects on its own and re-subscribes our channels).
    this.state = 'connecting';
    this.lastError = null;
    this._stateListeners = [];
    this._ready = {client: false, subscriber: false};
    this._lastErrorLogAt = 0;
    this._wireEvents(this.client, 'client');
    this._wireEvents(this.subscriber, 'subscriber');
}

/**
 * A redis client with no 'error' listener crashes the whole process on the
 * first socket error (unhandled 'error' event) — that is how a 15 s Redis blip
 * took the gateway bus node down on 2026-12-12. Always listen.
 */
ClusterSync.prototype._wireEvents = function (client, role) {
    if (!client || typeof client.on !== 'function')
        return;
    var self = this;
    client.on('error', function (err) {
        self.lastError = err;
        var now = Date.now();
        if (self.logger && now - self._lastErrorLogAt > 30000) {
            self._lastErrorLogAt = now;
            var fn = self.logger.warn || self.logger.log;
            if (typeof fn === 'function')
                fn.call(self.logger, 'Cluster redis ' + role + ' error (reconnecting): ' + ((err && (err.message || err.code)) || err));
        }
        self._markReady(role, false);
    });
    client.on('end', function () { self._markReady(role, false); });
    client.on('reconnecting', function () { self._markReady(role, false); });
    client.on('ready', function () { self._markReady(role, true); });
};

ClusterSync.prototype._markReady = function (role, ready) {
    this._ready[role] = ready;
    var next;
    if (this._ready.client && this._ready.subscriber)
        next = 'ok';
    else if (this.state === 'connecting' || this.state === 'closed')
        next = this.state;
    else
        next = 'down';
    this._setState(next);
};

ClusterSync.prototype._setState = function (next) {
    if (next === this.state)
        return;
    var prev = this.state;
    this.state = next;
    this._stateListeners.forEach(function (cb) {
        try { cb(next, prev); } catch (err) { /* listener bugs never break sync */ }
    });
};

/** Invoke `callback(state, previous)` on every state change. */
ClusterSync.prototype.onStateChange = function (callback) {
    this._stateListeners.push(callback);
};

ClusterSync.prototype._settingsKey = function () {
    return this.prefix + ':settings';
};

ClusterSync.prototype._revisionKey = function () {
    return this.prefix + ':settings:rev';
};

ClusterSync.prototype._channel = function () {
    return this.prefix + ':settings:changed';
};

ClusterSync.prototype._nonceKey = function (nonce) {
    return this.prefix + ':nonce:' + nonce;
};

ClusterSync.prototype._connectClient = function (client) {
    if (client && typeof client.connect === 'function' && client.isOpen === false)
        return client.connect();
    return Promise.resolve();
};

ClusterSync.prototype.connect = function () {
    var self = this;
    return this._connectClient(this.client).then(function () {
        return self._connectClient(self.subscriber);
    }).then(function () {
        // Clients without ready events (injected fakes) are up once connect resolves.
        self._ready = {client: true, subscriber: true};
        self._setState('ok');
        return self;
    });
};

/**
 * Persist the full settings document and announce the change to peers.
 * Returns the new revision number.
 */
ClusterSync.prototype.publishSettings = function (settings) {
    var self = this;
    var payload = JSON.stringify({
        settings: settings || {},
        node_id: this.nodeId,
        updated_at: new Date().toISOString()
    });

    return this.client.sendCommand(['SET', this._settingsKey(), payload]).then(function () {
        return self.client.sendCommand(['INCR', self._revisionKey()]);
    }).then(function (revision) {
        var message = JSON.stringify({revision: Number(revision), node_id: self.nodeId});
        return self.client.sendCommand(['PUBLISH', self._channel(), message]).then(function () {
            return Number(revision);
        });
    });
};

/**
 * Fetch the current settings document, or null when the cluster is empty.
 */
ClusterSync.prototype.fetchSettings = function () {
    return this.client.sendCommand(['GET', this._settingsKey()]).then(function (raw) {
        if (!raw)
            return null;
        try {
            return JSON.parse(raw);
        }
        catch (err) {
            return null;
        }
    });
};

/**
 * Invoke `callback(settings, revision)` whenever a peer publishes a change.
 * Changes published by this node are ignored.
 */
ClusterSync.prototype.onSettingsChange = function (callback) {
    var self = this;
    return this.subscriber.subscribe(this._channel(), function (raw) {
        var message;
        try {
            message = JSON.parse(raw);
        }
        catch (err) {
            return;
        }
        if (!message || message.node_id === self.nodeId)
            return;
        self.fetchSettings().then(function (doc) {
            if (doc && doc.settings)
                callback(doc.settings, message.revision);
        }).catch(function (err) {
            if (self.logger && self.logger.error)
                self.logger.error('Cluster settings fetch failed: ' + err.message);
        });
    });
};

ClusterSync.prototype._messageChannel = function () {
    return this.prefix + ':messages';
};

/**
 * Relay a produced message to peer nodes so they can deliver it to their
 * locally connected subscribers.
 */
ClusterSync.prototype.publishMessage = function (payload) {
    var message = JSON.stringify({node_id: this.nodeId, payload: payload});
    return this.client.sendCommand(['PUBLISH', this._messageChannel(), message]);
};

/**
 * Invoke `callback(payload)` for every message relayed by a peer node.
 * Messages relayed by this node are ignored.
 */
ClusterSync.prototype.onMessage = function (callback) {
    var self = this;
    return this.subscriber.subscribe(this._messageChannel(), function (raw) {
        var message;
        try {
            message = JSON.parse(raw);
        }
        catch (err) {
            return;
        }
        if (!message || message.node_id === self.nodeId || !message.payload)
            return;
        callback(message.payload);
    });
};

// ── E2EE public-key directory (E2EE.md) ──────────────────────────────────────
// The realm key directory is shared cluster-wide so a KEY_LOOKUP on any node
// sees keys published on any other. Public keys only — never private material.

ClusterSync.prototype._e2eeKeysKey = function () {
    return this.prefix + ':e2eekeys';
};

ClusterSync.prototype._e2eeKeysChannel = function () {
    return this.prefix + ':e2eekeys:changed';
};

/**
 * Fetch the shared key-directory document
 * (map of realm → identity → [key entries]). Returns {} when empty.
 */
ClusterSync.prototype.getE2eeKeys = function () {
    return this.client.sendCommand(['GET', this._e2eeKeysKey()]).then(function (raw) {
        if (!raw)
            return {};
        try {
            return JSON.parse(raw) || {};
        }
        catch (err) {
            return {};
        }
    });
};

ClusterSync.prototype.putE2eeKeys = function (doc) {
    var self = this;
    return this.client.sendCommand(['SET', this._e2eeKeysKey(), JSON.stringify(doc || {})]).then(function () {
        var message = JSON.stringify({node_id: self.nodeId});
        return self.client.sendCommand(['PUBLISH', self._e2eeKeysChannel(), message]);
    });
};

/**
 * Invoke `callback()` whenever a peer updates the shared key directory.
 * Updates published by this node are ignored.
 */
ClusterSync.prototype.onE2eeKeysChange = function (callback) {
    var self = this;
    return this.subscriber.subscribe(this._e2eeKeysChannel(), function (raw) {
        var message;
        try {
            message = JSON.parse(raw);
        }
        catch (err) {
            return;
        }
        if (!message || message.node_id === self.nodeId)
            return;
        callback();
    });
};

ClusterSync.prototype._authRequestsKey = function () {
    return this.prefix + ':authreqs';
};

ClusterSync.prototype._authDecisionChannel = function () {
    return this.prefix + ':authreq:decided';
};

/**
 * Fetch the shared pending-authorization-request document
 * (map of request_id → request). Returns {} when empty.
 */
ClusterSync.prototype.getAuthRequests = function () {
    return this.client.sendCommand(['GET', this._authRequestsKey()]).then(function (raw) {
        if (!raw)
            return {};
        try {
            return JSON.parse(raw) || {};
        }
        catch (err) {
            return {};
        }
    });
};

ClusterSync.prototype.putAuthRequests = function (doc) {
    return this.client.sendCommand(['SET', this._authRequestsKey(), JSON.stringify(doc || {})]);
};

/**
 * Announce a decided authorization request so the node holding the
 * requester's socket can deliver the notification.
 */
ClusterSync.prototype.publishAuthDecision = function (request) {
    var message = JSON.stringify({node_id: this.nodeId, request: request});
    return this.client.sendCommand(['PUBLISH', this._authDecisionChannel(), message]);
};

ClusterSync.prototype.onAuthDecision = function (callback) {
    var self = this;
    return this.subscriber.subscribe(this._authDecisionChannel(), function (raw) {
        var message;
        try {
            message = JSON.parse(raw);
        }
        catch (err) {
            return;
        }
        if (!message || message.node_id === self.nodeId || !message.request)
            return;
        callback(message.request);
    });
};

/**
 * Claim a manager-proof nonce cluster-wide. Resolves true when this node is
 * the first to use it, false when any node has seen it before.
 */
ClusterSync.prototype.claimNonce = function (nonce, ttlMs) {
    return this.client.sendCommand([
        'SET', this._nonceKey(nonce), '1', 'NX', 'PX', String(ttlMs || 10 * 60 * 1000)
    ]).then(function (result) {
        return result === 'OK';
    });
};

ClusterSync.prototype.close = function () {
    this._setState('closed');
    var closing = [];
    [this.subscriber, this.client].forEach(function (client) {
        if (!client)
            return;
        // quit() only works on an open client; a client whose first connect
        // failed (or is still retrying) must be destroyed to stop its timers.
        var stop;
        if (client.isOpen === false && typeof client.destroy === 'function')
            stop = function () { return client.destroy(); };
        else if (client.isOpen === false && typeof client.disconnect === 'function')
            stop = function () { return client.disconnect(); };
        else if (typeof client.quit === 'function')
            stop = function () { return client.quit(); };
        if (!stop)
            return;
        closing.push(Promise.resolve().then(stop).catch(function () {}));
    });
    return Promise.all(closing);
};

/** Tear down abruptly (failed startup): stops node-redis reconnect timers. */
ClusterSync.prototype.destroy = function () {
    this._setState('closed');
    var self = this;
    return Promise.all([this.subscriber, this.client].map(function (client) {
        if (client && typeof client.destroy === 'function')
            return Promise.resolve().then(function () { return client.destroy(); }).catch(function () {});
        return null;
    })).then(function () {
        if (self.client && typeof self.client.destroy === 'function')
            return null;
        return self.close();
    });
};

module.exports = ClusterSync;
