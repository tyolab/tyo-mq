/**
 * Messaging Server 
 */
'esversion: 6';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const pak = require('../package.json');
const env = require('./env');
const adminSignature = require('tyo-mq-protocol').adminSignature;
const attachRemoteNamespace = require('./remote-namespace');
const ClusterSync = require('./cluster');
const Alerts = require('./alerts');
const NonceCache = require('./nonce-cache');
const SubscriptionStore = require('./subscription-store');
const RealmKeys = require('./realm-keys');

// info
var eventManager    = require('tyo-mq-protocol').events;

const AuthStore = require('./auth-store');
const Jwks     = require('./jwks');
const Limits    = require('./limits');
const Constants = require('tyo-mq-protocol').constants;
const Logger    = require('./logger');
const Settings  = require('./settings');
const Storage   = require('./storage');
var SealedSender = require('./sealed-sender');
var Push = require('./push');
var Notify = require('./notify');
var NotifyStore = require('./notify-store');
var NotifyPushStore = require('./notify-push-store');
var PrekeyStore = require('./prekey-store');
var NotifyAuth = require('./notify-auth');
var ChatTicketStore = require('./chat-ticket-store');
var TurnCredentials = require('./turn-credentials');

function Server(options) {
    this.options = options || {};

    // Hot-loadable settings store — seeded with constructor options.
    // Call server.loadSettings(path) to watch a JSON file for live updates.
    this.settings = new Settings(this.options);

    // Convenience alias kept for backwards compatibility; always reads live value.
    Object.defineProperty(this, 'authOptions', {
        get: function () { return this.settings.get('auth') || {}; },
        enumerable: true
    });

    var server = this;
    var remoteNsp = null;
    var remoteIo = null;

    this.logger = new Logger('tyo-mq', { level: Logger.LOG });
    // Let an operator raise/lower verbosity without a code change — e.g.
    // TYO_MQ_LOG_LEVEL=DEBUG to see the per-connection lifecycle when diagnosing
    // a client that "can't connect". Accepts a level name (CRITICAL..TRACE) or a
    // number; an invalid value is warned about and ignored (keeps the default).
    if (process.env.TYO_MQ_LOG_LEVEL !== undefined && String(process.env.TYO_MQ_LOG_LEVEL).trim() !== '') {
        var _logLevel = String(process.env.TYO_MQ_LOG_LEVEL).trim();
        try {
            this.logger.set_level(/^\d+$/.test(_logLevel) ? parseInt(_logLevel, 10) : _logLevel);
        } catch (e) {
            this.logger.warn("Ignoring invalid TYO_MQ_LOG_LEVEL '" + _logLevel + "': " + e.message);
        }
    }
    this.store = Storage.createStore(this.options);

    Object.defineProperty(this, 'remote', {
        get: function () { return remoteNsp; },
        enumerable: true
    });

    // Assigned by create() once the routing internals exist, so the built-in
    // HTTP server can answer the opt-in POST /pub publish endpoint (P4b-1) and
    // the GET /sub SSE subscribe endpoint (P4b-2).
    var httpPublishHandler = null;
    var httpSubscribeHandler = null;
    var httpNotifyHandler = null;
    var httpChatTicketHandler = null;

    var app = http.createServer((req, res) => {
        if (httpNotifyHandler && httpNotifyHandler(req, res))
            return;
        if (httpPublishHandler && httpPublishHandler(req, res))
            return;
        if (httpSubscribeHandler && httpSubscribeHandler(req, res))
            return;
        if (httpChatTicketHandler && httpChatTicketHandler(req, res))
            return;
        if (!handleHttpApiRequest(req, res)) {
            res.writeHead(403);
            res.end();
        }
    });

    // Default to 50 MB so large messages don't silently drop the connection.
    // Callers can override by passing maxHttpBufferSize in options.
    var ioOptions = Object.assign({ maxHttpBufferSize: 50 * 1024 * 1024 }, options);
    var io = require('socket.io')(app, ioOptions);
    // app.listen(this.options.port || Constants.DEFAULT_PORT);

    var DEFAULT_REALM = 'default';
    var REALM_ALL = '*';
    var realms = {};
    var authorizationRequests = [];
    var authorizationRequestMap = {};
    var authorizationRequestClientMap = {};
    // Signed manager proofs are single-use. verifyAdminProof rejects a proof
    // whose timestamp is more than MANAGER_PROOF_MAX_AGE_MS from now, so a
    // nonce only has to be remembered for that window — the plain Set that
    // lived here grew by one entry per manager command for the life of the
    // process. The same constant is passed to verifyAdminProof so the two
    // windows cannot drift apart.
    var MANAGER_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
    var usedManagerNonces = new NonceCache({maxAgeMs: MANAGER_PROOF_MAX_AGE_MS});
    var loadedSettingsFile = null;
    var applyingPersistenceChange = false;
    var clusterSync = null;
    // Set by create(): wires the message relay + peer auth-decision subscriptions
    // onto clusterSync. Kept as a hook so a cluster started AFTER create() (the
    // settings file landing late) gets the relay too, not just settings sync.
    var clusterRelayWirer = null;
    var applyingRemoteSettings = false;

    // ── operator alerts (TYO Notify) — opt-in via the `alerts` settings block
    // Logger proxy: tests (and embedders) swap server.logger after construction.
    var alerts = new Alerts({
        logger: {
            log: function (t) { server.logger && server.logger.log && server.logger.log(t); },
            warn: function (t) { server.logger && server.logger.warn && server.logger.warn(t); }
        },
        fetch: server.options.alerts && typeof server.options.alerts.fetch === 'function' ? server.options.alerts.fetch : null,
        config: server.options.alerts
    });
    server.alerts = alerts;
    var clusterRetryTimer = null;
    var clusterRetryDelayMs = 0;
    var CLUSTER_RETRY_MIN_MS = 5000;
    var CLUSTER_RETRY_MAX_MS = 60000;
    var CLUSTER_DOWN_ALERT_AFTER_MS = 15000;
    var clusterDownTimer = null;
    var clusterDownAlerted = false;
    var clusterStartupAlerted = false;
    var relayFailures = 0;
    var storageStatus = {backend: null, fell_back: false};
    var authStore = null;

    // ── rate limits & quotas (opt-in via the `limits` settings block) ─────
    var limiter = new Limits(function () {
        return server.settings.get('limits') || server.options.limits;
    });

    // Client address for limit accounting. Behind a reverse proxy the
    // socket address is the proxy's — `limits.trust_proxy: true` uses the
    // first X-Forwarded-For hop instead.
    // Behind exactly one trusted reverse proxy (our nginx uses
    // proxy_add_x_forwarded_for, which APPENDS the real client as the LAST hop),
    // the trustworthy address is the RIGHT-most X-Forwarded-For entry. Taking the
    // left-most one trusts a fully client-supplied token, letting a caller spoof
    // its IP and defeat every per-IP rate limit / connection cap. Use the last hop.
    var lastForwardedHop = function (xff) {
        var parts = String(xff).split(',');
        return parts[parts.length - 1].trim();
    };

    // A peer on loopback is the host's own reverse proxy (nginx terminates TLS
    // in front of the TW brokers), so X-Forwarded-For is trustworthy there even
    // without `limits.trust_proxy` — otherwise every client logs as 127.0.0.1
    // and an auth-refusal line names nobody (2026-11-10/11 restarts).
    var isLoopbackAddress = function (addr) {
        return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
    };
    var handshakeIp = function (handshake) {
        var xff = handshake && handshake.headers && handshake.headers['x-forwarded-for'];
        var addr = (handshake && handshake.address) || 'unknown';
        if (xff && (limiter.trustProxy() || isLoopbackAddress(addr)))
            return lastForwardedHop(xff);
        return addr;
    };

    var requestIp = function (req) {
        if (limiter.trustProxy() && req.headers && req.headers['x-forwarded-for'])
            return lastForwardedHop(req.headers['x-forwarded-for']);
        return (req.socket && req.socket.remoteAddress) || 'unknown';
    };

    var approxPayloadBytes = function (payload) {
        if (payload === undefined || payload === null)
            return 0;
        if (typeof payload === 'string')
            return Buffer.byteLength(payload);
        if (Buffer.isBuffer(payload))
            return payload.length;
        try {
            return Buffer.byteLength(JSON.stringify(payload));
        }
        catch (err) {
            return 0;
        }
    };

    // Tell the client it was limited — at most once a second per socket, so
    // the notification itself cannot amplify a flood.
    // Per-reason throttle state for the rate-limit warn below. Keeps a
    // reconnect storm (or a flood) from drowning the log while still surfacing it.
    var rateLimitLogState = {};
    var notifyRateLimited = function (socket, verdict) {
        incMetric('tyo_mq_rate_limited_total', {reason: verdict.reason});

        // Surface every server-initiated block server-side too: a connection or
        // registration silently dropped by the limiter is impossible to diagnose
        // from a Prometheus counter alone (the "client blocked, nothing in the
        // log" case). Throttled to one line / 5s per reason, carrying a
        // suppressed-since count so a storm stays visible without flooding.
        var reason = verdict.reason || 'unknown';
        var logNow = Date.now();
        var st = rateLimitLogState[reason] || (rateLimitLogState[reason] = {last: 0, suppressed: 0});
        if (logNow - st.last >= 5000) {
            var ip = 'unknown';
            try { ip = handshakeIp(socket.handshake); } catch (e) { ip = socket._tyoLimitIp || 'unknown'; }
            var extra = st.suppressed > 0
                ? " (+" + st.suppressed + " more suppressed in the last " + Math.round((logNow - st.last) / 1000) + "s)"
                : "";
            server.logger.warn("Connection/registration RATE-LIMITED — reason=" + reason
                + " ip=" + ip + " socket=" + socket.id
                + " retry_after=" + (verdict.retry_after || 1) + "s" + extra);
            st.last = logNow;
            st.suppressed = 0;
        } else {
            st.suppressed++;
        }

        var now = Date.now();
        if (socket._tyoRateLimitedAt && now - socket._tyoRateLimitedAt < 1000)
            return;
        socket._tyoRateLimitedAt = now;
        socket.emit('RATE_LIMITED', {
            code: 429,
            reason: verdict.reason,
            retry_after: verdict.retry_after || 1
        });
    };

    Object.defineProperty(this, 'cluster', {
        get: function () { return clusterSync; },
        enumerable: true
    });

    var getEnvPath = function () {
        return server.authOptions.env_file || process.env.TYO_MQ_ENV_FILE || '.env';
    };

    var getAdminTokenEnvName = function () {
        return server.authOptions.admin_token_env || 'TYO_MQ_ADMIN_TOKEN';
    };

    var generateToken = function () {
        return crypto.randomBytes(32).toString('hex');
    };

    // Context handed to every namespace plugin (bundled '/remote' included).
    // Deliberately minimal — everything added here is contract forever.
    var namespaceContext = function (name, getOptions) {
        return {
            name: name,
            logger: server.logger,
            getOptions: getOptions,
            getSettings: function (key) { return server.settings.get(key); }
        };
    };

    var ensureRemoteNamespace = function (socketIo) {
        if (remoteNsp && remoteIo === socketIo)
            return remoteNsp;
        remoteIo = socketIo;
        // The live getter lets relay rules in the settings file hot-reload;
        // previously the settings `remote` block was never consulted at all.
        var remoteOptions = function () {
            return server.settings.get('remote') || server.options.remote || {};
        };
        remoteNsp = attachRemoteNamespace(socketIo, remoteOptions(), namespaceContext('/remote', remoteOptions));
        return remoteNsp;
    };

    // ── pluggable namespaces ──────────────────────────────────────────────
    // The `namespaces` setting attaches custom socket.io namespaces from
    // operator-supplied modules — the same pattern as the custom storage
    // backend, and the same contract the bundled '/remote' implements:
    //
    //   "namespaces": {
    //     "/collab": {"module": "./namespaces/collab.js", "options": {...}}
    //   }
    //
    // Modules export attach(io, options, context) and may return an api,
    // exposed as server.namespaces['/collab']. Namespaces attach at create()
    // and when they appear in a settings reload; removal needs a restart
    // (socket.io cannot cleanly detach a namespace with live sockets).
    var customNamespaces = {};
    var namespacesChangeHooked = false;

    var getNamespacesConfig = function () {
        return server.settings.get('namespaces') || server.options.namespaces || {};
    };

    var normalizeNamespaceName = function (name) {
        return name.charAt(0) === '/' ? name : '/' + name;
    };

    var attachConfiguredNamespaces = function () {
        if (!currentIo)
            return;
        var config = getNamespacesConfig();
        Object.keys(config).forEach(function (key) {
            var name = normalizeNamespaceName(key);
            if (customNamespaces[name])
                return; // already attached
            if (name === '/' || name === '/remote') {
                if (server.logger && server.logger.warn)
                    server.logger.warn("Namespace '" + name + "' is reserved — ignoring the configured module");
                return;
            }

            var entry = config[key];
            var modulePath = typeof entry === 'string' ? entry : (entry && (entry.module || entry.module_path));
            if (!modulePath) {
                if (server.logger && server.logger.error)
                    server.logger.error("Namespace '" + name + "' has no module configured — skipped");
                return;
            }

            // A broken namespace must never take the broker down: resolve,
            // load, and attach inside one guard; failures log and skip.
            try {
                var attach = require(path.isAbsolute(modulePath) ? modulePath : path.resolve(process.cwd(), modulePath));
                if (attach && typeof attach.attach === 'function')
                    attach = attach.attach;
                if (typeof attach !== 'function')
                    throw new Error('module must export an attach(io, options, context) function');

                var getOptions = function () {
                    var live = getNamespacesConfig();
                    var liveEntry = live[key] !== undefined ? live[key] : live[name];
                    if (!liveEntry || typeof liveEntry === 'string')
                        return {};
                    return liveEntry.options || {};
                };

                var api = attach(currentIo, getOptions(), namespaceContext(name, getOptions));
                customNamespaces[name] = {module: modulePath, api: api};
                if (server.logger && server.logger.log)
                    server.logger.log("Namespace '" + name + "' attached from " + modulePath);
            }
            catch (err) {
                if (server.logger && server.logger.error)
                    server.logger.error("Namespace '" + name + "' failed to attach: " + (err && err.message || err));
            }
        });
    };

    var initNamespaces = function () {
        attachConfiguredNamespaces();
        if (!namespacesChangeHooked) {
            namespacesChangeHooked = true;
            // Namespaces added to the settings file attach on reload, live.
            server.settings.on('change', attachConfiguredNamespaces);
        }
    };

    // Public: attached namespace APIs by name ('/remote' included).
    Object.defineProperty(this, 'namespaces', {
        get: function () {
            var result = {};
            Object.keys(customNamespaces).forEach(function (name) {
                result[name] = customNamespaces[name].api;
            });
            if (remoteNsp)
                result['/remote'] = remoteNsp;
            return result;
        },
        enumerable: true
    });

    // For the `get` management command: what is attached, from where.
    var publicNamespaces = function () {
        var result = {};
        if (remoteNsp)
            result['/remote'] = {module: 'built-in'};
        Object.keys(customNamespaces).forEach(function (name) {
            result[name] = {module: customNamespaces[name].module};
        });
        return result;
    };

    var hasAdminToken = function (auth) {
        var tokens = (auth && auth.tokens) || [];
        for (var i = 0; i < tokens.length; i++) {
            if (tokens[i].token && tokens[i].realm === REALM_ALL && tokens[i].role === 'admin')
                return true;
        }
        return false;
    };

    var getAdminTokens = function () {
        var tokens = (server.authOptions && server.authOptions.tokens) || [];
        return tokens.filter(function (item) {
            return item && item.token && item.realm === REALM_ALL && item.role === 'admin';
        }).map(function (item) {
            return item.token;
        });
    };

    var validateManagerProofEnvelope = function (proof) {
        if (!proof || !proof.nonce)
            return {ok: false, code: 401, message: 'Missing manager proof'};

        if (usedManagerNonces.has(proof.nonce))
            return {ok: false, code: 401, message: 'Manager proof nonce was already used'};

        return {ok: true};
    };

    var verifyProofWithSecrets = function (secrets, action, body, proof) {
        for (var i = 0; i < secrets.length; i++) {
            if (secrets[i] && adminSignature.verifyAdminProof(secrets[i], action, body || {}, proof,
                    {maxAgeMs: MANAGER_PROOF_MAX_AGE_MS}))
                return true;
        }
        return false;
    };

    var markManagerProofUsed = function (proof) {
        usedManagerNonces.add(proof.nonce);
    };

    var getRealmConfig = function (realm) {
        var auth = server.authOptions || {};
        var authRealms = auth.realms || {};
        return authRealms[realm] || null;
    };

    // A name is "anonymous" when it is the bare ANONYMOUS placeholder or a
    // client-minted unique ANONYMOUS-<uuid> identity (no app_id was configured).
    var isAnonymousName = function (name) {
        return name === Constants.ANONYMOUS
            || (typeof name === 'string' && name.indexOf(Constants.ANONYMOUS + '-') === 0);
    };

    // Whether unnamed (ANONYMOUS / no app_id) producers and consumers may
    // register in a realm. An explicit realms.<id>.allow_anonymous wins;
    // otherwise only the open 'default' realm permits anonymous — configured
    // and named realms reject it unless they opt in.
    var isAnonymousAllowed = function (realmId) {
        var rc = getRealmConfig(realmId);
        if (rc) {
            if (typeof rc.allow_anonymous === 'boolean') return rc.allow_anonymous;
            if (typeof rc.allowAnonymous === 'boolean') return rc.allowAnonymous;
        }
        return realmId === DEFAULT_REALM;
    };

    // The realm's manager secrets, current first, then the previous one while
    // its rotation grace window is open. [] when none.
    var getRealmManagerSecrets = function (realm) {
        var realmConfig = getRealmConfig(realm);
        if (!realmConfig)
            return [];
        RealmKeys.normalizeRealmConfig(realmConfig);
        var out = [];
        var current = realmConfig.manager_key || realmConfig.managerKey;
        if (current) out.push({secret: current, previous: false});
        if (realmConfig.previous_manager_key && RealmKeys.stillValid(realmConfig.previous_manager_until))
            out.push({secret: realmConfig.previous_manager_key, previous: true, until: realmConfig.previous_manager_until});
        return out;
    };

    // The CURRENT manager key only (null when none). Callers that must honour
    // a rotation grace window use getRealmManagerSecrets instead.
    var getRealmManagerKey = function (realm) {
        var secrets = getRealmManagerSecrets(realm);
        return secrets.length ? secrets[0].secret : null;
    };

    // ── ephemeral (disposable) realms ─────────────────────────────────────
    // A realm is created in one of two forms: permanent (the default — lives
    // until an explicit remove_realm) or ephemeral, tagged with an expiry.
    // Expired ephemeral realms are disposed of automatically: config, scoped
    // tokens, runtime state, stored messages, and connected sockets all go.

    var EPHEMERAL_REALM_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

    // '250ms' / '90' / '90s' / '15m' / '2h' / '7d' / bare number (seconds).
    // Returns milliseconds, or null when the value is not a valid duration.
    var parseRealmTtlMs = function (value) {
        if (value === undefined || value === null || value === '')
            return null;
        if (typeof value === 'number')
            return Number.isFinite(value) && value > 0 ? value * 1000 : null;
        var match = String(value).trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i);
        if (!match)
            return null;
        var amount = Number(match[1]);
        if (!amount)
            return null;
        var unit = (match[2] || 's').toLowerCase();
        var factor = unit === 'ms' ? 1
            : unit === 'm' ? 60 * 1000
            : unit === 'h' ? 60 * 60 * 1000
            : unit === 'd' ? 24 * 60 * 60 * 1000
            : 1000;
        return amount * factor;
    };

    var getEphemeralRealmDefaultTtlMs = function () {
        var auth = server.authOptions || {};
        return parseRealmTtlMs(auth.ephemeral_realm_ttl || auth.ephemeralRealmTtl
                || auth.temporary_realm_ttl || auth.temporaryRealmTtl)
            || EPHEMERAL_REALM_DEFAULT_TTL_MS;
    };

    // 'ephemeral' is the canonical flag; 'temporary'/'disposable' are accepted
    // as input aliases (and old settings files tagged temporary still sweep).
    var wantsEphemeralRealm = function (body) {
        return !!(body.ephemeral || body.temporary || body.disposable);
    };

    var isEphemeralRealmConfig = function (rc) {
        return !!(rc && (rc.ephemeral || rc.temporary));
    };

    var verifyGlobalManagerProof = function (action, body, proof) {
        var envelope = validateManagerProofEnvelope(proof);
        if (!envelope.ok)
            return envelope;

        if (verifyProofWithSecrets(getAdminTokens(), action, body, proof)) {
            markManagerProofUsed(proof);
            return {ok: true, scope: 'global'};
        }

        return {ok: false, code: 401, message: 'Invalid manager proof'};
    };

    // Realm-scoped management commands (tyo-mq 0.17+): a realm's own manager_key
    // may sign this whitelisted subset for ITS OWN realm only — never default/*
    // or another realm. Everything else still requires the global admin token.
    var REALM_SCOPED_COMMANDS = {
        set_realm_lifetime: true,
        set_realm_key: true,
        set_realm_acceptance: true,
        set_realm_e2ee: true,
        // A realm's push-wake default and alert copy are that realm's business
        // (its product name, its notification wording) — not the broker admin's.
        set_realm_push: true,
        // Whether `to`-addressed messages reach only their addressee is a
        // property of the realm's own protocol.
        set_realm_routing: true
    };

    // Verify a management proof signed by realms[body.realm].manager_key. Unlike
    // verifyGlobalManagerProof (global admin token, unrestricted), this authorises
    // the holder of a single realm's manager_key to act on that realm alone.
    var verifyRealmManagerProof = function (action, body, proof) {
        var envelope = validateManagerProofEnvelope(proof);
        if (!envelope.ok)
            return envelope;

        var realm = body && body.realm;
        if (typeof realm !== 'string' || !realm || realm === REALM_ALL || realm === DEFAULT_REALM)
            return {ok: false, code: 401, message: 'Invalid manager proof'};

        var secrets = getRealmManagerSecrets(realm);
        for (var si = 0; si < secrets.length; si++) {
            if (verifyProofWithSecrets([secrets[si].secret], action, body, proof)) {
                if (secrets[si].previous)
                    server.logger.info("Realm '" + realm + "': proof signed with the PREVIOUS manager key accepted (rotation grace until "
                        + secrets[si].until + ") — the holder has not switched yet");
                markManagerProofUsed(proof);
                return {ok: true, scope: 'realm', realm: realm};
            }
        }

        return {ok: false, code: 401, message: 'Invalid manager proof'};
    };

    // A realm-scoped caller must never receive the whole broker's settings —
    // narrow a management response's `settings` down to just its own realm.
    var scopeManagementResponseToRealm = function (response, realm) {
        if (!response || !response.ok || !response.settings)
            return response;
        var realms = response.settings.realms || {};
        var scoped = {ok: true, realm: realm, settings: {realms: {}}};
        if (realms[realm])
            scoped.settings.realms[realm] = realms[realm];
        ['revoked', 'removed_tokens', 'disconnected_sockets'].forEach(function (key) {
            if (response[key] !== undefined)
                scoped[key] = response[key];
        });
        return scoped;
    };

    var verifyAuthorizationNextProof = function (body, proof) {
        body = body || {};
        var envelope = validateManagerProofEnvelope(proof);
        if (!envelope.ok)
            return envelope;

        if (verifyProofWithSecrets(getAdminTokens(), 'AUTHORIZATION_NEXT', body, proof)) {
            markManagerProofUsed(proof);
            return {ok: true, scope: 'global'};
        }

        if (!body.realm)
            return {ok: false, code: 401, message: 'Invalid manager proof'};

        // current + previous-within-grace, so a manager service keeps working mid-rotation
        var nextSecrets = getRealmManagerSecrets(body.realm).map(function (s) { return s.secret; });
        if (nextSecrets.length && verifyProofWithSecrets(nextSecrets, 'AUTHORIZATION_NEXT', body, proof)) {
            markManagerProofUsed(proof);
            return {ok: true, scope: 'realm', realm: body.realm};
        }

        return {ok: false, code: 401, message: 'Invalid manager proof'};
    };

    var verifyAuthorizationDecisionProof = function (body, proof, request) {
        body = body || {};
        var envelope = validateManagerProofEnvelope(proof);
        if (!envelope.ok)
            return envelope;

        if (verifyProofWithSecrets(getAdminTokens(), 'AUTHORIZATION_DECIDE', body, proof)) {
            markManagerProofUsed(proof);
            return {ok: true, scope: 'global'};
        }

        if (!request || request.status !== 'pending')
            return {ok: false, code: 401, message: 'Invalid manager proof'};

        var decideSecrets = getRealmManagerSecrets(request.realm).map(function (s) { return s.secret; });
        if (decideSecrets.length && verifyProofWithSecrets(decideSecrets, 'AUTHORIZATION_DECIDE', body, proof)) {
            markManagerProofUsed(proof);
            return {ok: true, scope: 'realm', realm: request.realm};
        }

        return {ok: false, code: 401, message: 'Invalid manager proof'};
    };

    var ensureAdminToken = function () {
        var auth = server.authOptions || {};
        if (!auth.enabled || hasAdminToken(auth))
            return;

        var envFile = getEnvPath();
        var tokenEnv = getAdminTokenEnvName();
        env.loadEnvFile(envFile);

        var token = process.env[tokenEnv];
        if (!token) {
            if (auth.auto_admin_token === false)
                return;

            token = generateToken();
            env.appendEnvValue(envFile, tokenEnv, token);
            if (server.logger)
                server.logger.warn("Generated admin auth token and saved it to " + envFile + " as " + tokenEnv);
        }

        var nextAuth = Object.assign({}, auth, {
            tokens: (auth.tokens || []).concat([{token: token, realm: REALM_ALL, role: 'admin'}])
        });
        server.settings.merge({auth: nextAuth});
    };

    var hashToken = function (token) {
        return crypto.createHash('sha256').update(String(token)).digest('hex');
    };

    // Management tokens (prefix-scoped bearers for POST /api/realms) are held
    // HASHED at rest: a bearer is only ever equality-checked, so the broker
    // never needs the raw value — a leaked store/settings dump yields nothing
    // usable. Same hashToken() the operator already sees as `token_hash` in
    // the manager view and uses for revoke_management_token, so identifiers
    // don't change. One-way, idempotent; raw entries are migrated in place on
    // store sync / boot merge / first use.
    var normalizeManagementTokens = function (auth) {
        if (!auth) return false;
        var list = auth.management_tokens || auth.managementTokens;
        if (!Array.isArray(list)) return false;
        var changed = false;
        list.forEach(function (entry) {
            if (entry && typeof entry.token === 'string' && entry.token) {
                entry.token_hash = hashToken(entry.token);
                delete entry.token;
                changed = true;
            }
        });
        return changed;
    };

    var publicAuthorizationRequest = function (request) {
        if (!request)
            return null;
        return {
            request_id: request.request_id,
            status: request.status,
            realm: request.realm,
            role: request.role,
            client_id: request.client_id,
            client_name: request.client_name,
            client_token_hash: request.client_token_hash,
            challenge_response: request.challenge_response,
            created_at: request.created_at,
            decided_at: request.decided_at || null,
            decision_reason: request.decision_reason || null
        };
    };

    var addRuntimeAuthToken = function (token, realm, role, meta) {
        var auth = server.authOptions || {};
        var tokens = auth.tokens || [];
        for (var i = 0; i < tokens.length; i++) {
            if (tokens[i].token === token)
                return;
        }

        var entry = Object.assign({}, meta || {}, {
            token: token,
            realm: realm,
            role: normalizeRole(role)
        });

        server.settings.merge({
            auth: Object.assign({}, auth, {tokens: tokens.concat([entry])})
        });
    };

    var clone = function (obj) {
        return JSON.parse(JSON.stringify(obj || {}));
    };

    var createStoreFromSettings = function (settings) {
        settings = settings || {};
        var storageOptions = Object.assign({}, settings.storage_options || settings.storageOptions || {});
        var storage = settings.storage || settings.store || 'memory';

        if (storage === 'custom') {
            var modulePath = storageOptions.module || storageOptions.module_path || settings.storage_module;
            if (!modulePath)
                throw new Error('custom storage requires storage_options.module');
            storage = require(path.isAbsolute(modulePath) ? modulePath : path.resolve(process.cwd(), modulePath));
        }

        return Storage.createStore({
            storage: storage,
            storage_options: storageOptions
        });
    };

    var publicPersistenceSettings = function () {
        var allSettings = server.settings.get() || {};
        var storage = allSettings.storage || allSettings.store || 'memory';
        var storageOptions = clone(allSettings.storage_options || allSettings.storageOptions || {});

        if (storage && typeof storage !== 'string')
            storage = 'custom';

        return {
            storage: storage,
            storage_options: storageOptions
        };
    };

    var persistenceSignature = function (settings) {
        settings = settings || {};
        return JSON.stringify({
            storage: settings.storage || settings.store || 'memory',
            storage_options: settings.storage_options || settings.storageOptions || {}
        });
    };

    var publicManagementSettings = function () {
        var auth = publicAuthSettings();
        auth.persistence = publicPersistenceSettings();
        auth.namespaces = publicNamespaces();
        return auth;
    };

    var normalizePersistenceSettings = function (body) {
        var storage = String(body.storage || body.backend || 'memory').toLowerCase();
        var allowed = {memory: true, sqlite: true, redis: true, custom: true};
        if (!allowed[storage])
            return {ok: false, code: 400, message: 'unsupported storage backend'};

        var storageOptions = Object.assign({}, body.storage_options || body.storageOptions || body.options || {});

        if (body.default_ttl !== undefined && body.default_ttl !== '')
            storageOptions.default_ttl = Number(body.default_ttl);
        if (!Number.isFinite(Number(storageOptions.default_ttl)) && storageOptions.default_ttl !== undefined)
            return {ok: false, code: 400, message: 'default_ttl must be a number'};

        if (storage === 'sqlite') {
            if (body.filename)
                storageOptions.filename = body.filename;
            if (body.path)
                storageOptions.filename = body.path;
        }

        if (storage === 'redis') {
            if (body.url)
                storageOptions.url = body.url;
            if (body.prefix)
                storageOptions.prefix = body.prefix;
        }

        if (storage === 'custom') {
            if (body.module)
                storageOptions.module = body.module;
            if (!storageOptions.module && !storageOptions.module_path)
                return {ok: false, code: 400, message: 'custom storage requires a module path'};
        }

        return {
            ok: true,
            settings: {
                storage: storage,
                storage_options: storageOptions
            }
        };
    };

    var swapStore = function (nextStore) {
        var previousStore = server.store;
        if (!nextStore || nextStore === previousStore)
            return;
        server.store = nextStore;

        if (previousStore && typeof previousStore.close === 'function') {
            try {
                var closeResult = previousStore.close();
                if (closeResult && typeof closeResult.catch === 'function')
                    closeResult.catch(function (err) {
                        server.logger.error("Previous storage close failed: " + err.message);
                    });
            }
            catch (err) {
                server.logger.error("Previous storage close failed: " + err.message);
            }
        }
    };

    // A Redis 'error' after startup (connection drop, etc.) is logged, never
    // fatal — durable ops are best-effort until Redis recovers.
    var redisErrorLogger = function (err) {
        server.logger.warn("Redis storage error (durable ops best-effort until it recovers): " + (err && err.message));
    };

    var applyPersistenceSettings = function (persistence) {
        persistence = persistence || {};
        var storage = persistence.storage || persistence.store;
        var storageOptions = persistence.storage_options || persistence.storageOptions || {};

        // Error-tolerant Redis: when a fallback is configured, probe Redis at
        // startup and fall back to disk (sqlite) if it is unreachable, instead
        // of running with broken durability. Async — the swap lands once the
        // probe settles (sub-second against a healthy Redis).
        if (storage === 'redis' && storageOptions.fallback) {
            var runtimeOptions = Object.assign({}, storageOptions, { onError: redisErrorLogger });
            return Storage.createStoreAsync({ storage: 'redis', storage_options: runtimeOptions })
                .then(function (res) {
                    swapStore(res.store);
                    storageStatus = {backend: res.backend || 'redis', fell_back: !!res.fellBack};
                    if (res.fellBack)
                        alerts.send('storage-fallback', {
                            title: 'durable storage fell back to ' + res.backend,
                            message: 'Redis was unreachable at startup (' + (res.error && res.error.message)
                                + '); durable messages persist to local ' + res.backend + ' instead of the shared Redis. '
                                + 'Restart the broker once Redis is healthy to return to Redis.',
                            priority: 4, tags: 'warning', force: true
                        });
                    if (res.fellBack)
                        server.logger.critical("Redis unavailable at startup (" + (res.error && res.error.message)
                            + ") — durable storage FELL BACK to '" + res.backend + "'. Messages persist to disk; "
                            + "Redis is not retried until the next restart.");
                    else
                        server.logger.info("Durable storage: Redis connected.");
                    return res;
                })
                .catch(function (err) {
                    server.logger.error("Persistence init failed: " + err.message);
                });
        }

        swapStore(createStoreFromSettings(persistence));
    };

    var revokeAuthTokens = function (auth, body) {
        var token = body.token || null;
        var tokenHash = body.token_hash || body.tokenHash || null;
        var realm = body.realm || null;
        var clientId = body.client_id || body.clientId || null;
        var allowAdmin = !!body.allow_admin;

        if (!token && !tokenHash && !(realm && clientId))
            return {ok: false, code: 400, message: 'token, token_hash, or realm + client_id is required'};

        var removed = [];
        var kept = [];

        auth.tokens.forEach(function (entry) {
            var matches = false;
            if (token && entry.token === token)
                matches = true;
            if (tokenHash && entry.token && hashToken(entry.token) === tokenHash)
                matches = true;
            if (realm && clientId && entry.realm === realm && entry.client_id === clientId)
                matches = true;

            if (matches) {
                if (entry.realm === REALM_ALL && entry.role === 'admin' && !allowAdmin) {
                    kept.push(entry);
                    return;
                }
                removed.push(entry);
                return;
            }

            kept.push(entry);
        });

        if (removed.length === 0)
            return {ok: false, code: 404, message: 'matching revocable token not found'};

        auth.tokens = kept;
        return {
            ok: true,
            revoked: removed.map(function (entry) {
                return {
                    realm: entry.realm,
                    role: entry.role,
                    client_id: entry.client_id || null,
                    client_name: entry.client_name || null,
                    token_hash: entry.token ? hashToken(entry.token) : null
                };
            })
        };
    };

    var publicAuthSettings = function () {
        var auth = clone(server.authOptions || {});
        auth.tokens = (auth.tokens || []).map(function (token) {
            return {
                realm: token.realm,
                role: token.role,
                client_id: token.client_id || null,
                client_name: token.client_name || null,
                token_hash: token.token ? hashToken(token.token) : null
            };
        });
        if (auth.realms) {
            Object.keys(auth.realms).forEach(function (realm) {
                var realmConfig = auth.realms[realm] || {};
                if (realmConfig.manager_key || realmConfig.managerKey) {
                    delete realmConfig.manager_key;
                    delete realmConfig.managerKey;
                    realmConfig.manager_key_configured = true;
                }
                if (realmConfig.previous_manager_key) {
                    delete realmConfig.previous_manager_key;
                    realmConfig.previous_manager_key_configured = true; // previous_manager_until stays (not secret)
                }
                if (realmConfig.key || realmConfig.preshared_key || realmConfig.presharedKey || realmConfig.key_hash) {
                    delete realmConfig.key;
                    delete realmConfig.preshared_key;
                    delete realmConfig.presharedKey;
                    delete realmConfig.key_hash;   // a digest, but still nothing a manager UI needs
                    realmConfig.key_configured = true;
                }
                if (realmConfig.previous_key_hash) {
                    delete realmConfig.previous_key_hash;
                    realmConfig.previous_key_configured = true;
                }
                if (realmConfig.auth_secret || realmConfig.authSecret) {
                    delete realmConfig.auth_secret;
                    delete realmConfig.authSecret;
                    realmConfig.auth_secret_configured = true;
                }
            });
        }
        if (auth.jwt_secret)
            auth.jwt_secret = '<configured>';
        if (auth.auth_secret)
            auth.auth_secret = '<configured>';
        if (auth.external_validators || auth.externalValidators) {
            auth.external_validators = (auth.external_validators || auth.externalValidators || []).map(function (entry) {
                entry = entry || {};
                var publicValidator = {
                    realm_prefix: entry.realm_prefix || entry.realmPrefix || null,
                    auth_url: entry.auth_url || entry.authUrl || null,
                    auth_secret_configured: !!(entry.auth_secret || entry.authSecret)
                };
                // Offline jwks entries: config is public (URL/iss/aud), the
                // cached keys are never echoed.
                if (entry.jwks_url || entry.jwksUrl) {
                    publicValidator.jwks_url = entry.jwks_url || entry.jwksUrl;
                    publicValidator.iss = entry.iss || null;
                    publicValidator.aud = entry.aud || null;
                }
                return publicValidator;
            });
            delete auth.externalValidators;
        }
        if (auth.management_tokens || auth.managementTokens) {
            auth.management_tokens = (auth.management_tokens || auth.managementTokens || []).map(function (entry) {
                entry = entry || {};
                var publicEntry = {
                    realm_prefix: entry.realm_prefix || entry.realmPrefix || null,
                    // held hashed at rest; a not-yet-migrated raw entry hashes the same
                    token_hash: entry.token_hash || (entry.token ? hashToken(entry.token) : null)
                };
                if (entry.ephemeral_only || entry.ephemeralOnly)
                    publicEntry.ephemeral_only = true;
                if (entry.max_ttl || entry.maxTtl)
                    publicEntry.max_ttl = entry.max_ttl || entry.maxTtl;
                return publicEntry;
            });
            delete auth.managementTokens;
        }
        return auth;
    };

    var writeSettingsFile = function () {
        if (!loadedSettingsFile)
            return;
        var dir = path.dirname(loadedSettingsFile);
        if (!fs.existsSync(dir))
            fs.mkdirSync(dir, {recursive: true});
        var data = server.settings.get();
        // With the SQLite auth store active, the growing sections (realms,
        // tokens, management tokens) live in the database — the JSON file
        // keeps only static, operator-edited config. Entries hand-added to
        // the file are still imported into the store on reload.
        if (authStore && data && data.auth) {
            data = clone(data);
            delete data.auth.realms;
            delete data.auth.tokens;
            delete data.auth.management_tokens;
            delete data.auth.managementTokens;
        }
        fs.writeFileSync(loadedSettingsFile, JSON.stringify(data, null, 2) + '\n');
    };

    // ── SQLite auth store (opt-in) ────────────────────────────────────────
    // Configured with settings/options `auth_store` ({filename} or true).
    // Realms, tokens, and management tokens are then persisted row-level in
    // SQLite (WAL) instead of being rewritten into the settings JSON file on
    // every change. The in-memory settings object stays the runtime source;
    // every settings change is written through to the store as a diff.

    var getAuthStoreConfig = function () {
        var cfg = server.settings.get('auth_store');
        if (cfg === undefined || cfg === null)
            cfg = server.options.auth_store !== undefined ? server.options.auth_store : server.options.authStore;
        if (!cfg)
            return null;
        if (cfg === true)
            cfg = {};
        if (typeof cfg === 'string')
            cfg = {filename: cfg};
        if (cfg.enabled === false)
            return null;
        return cfg;
    };

    var syncAuthStore = function () {
        if (!authStore)
            return;
        try {
            // One-way: any raw realm key / management token still in memory is
            // hashed before it touches disk; expired rotation leftovers dropped.
            RealmKeys.normalizeRealms((server.authOptions || {}).realms);
            normalizeManagementTokens(server.authOptions || {});
            authStore.sync(server.authOptions || {});
        }
        catch (err) {
            if (server.logger && server.logger.error)
                server.logger.error("Auth store sync failed: " + (err && err.message || err));
        }
    };

    var initAuthStore = function () {
        if (authStore)
            return;
        var cfg = getAuthStoreConfig();
        if (!cfg)
            return;

        var filename = cfg.filename || cfg.file || cfg.path
            || (loadedSettingsFile
                ? path.join(path.dirname(loadedSettingsFile), 'tyo-mq.auth.sqlite')
                : 'tyo-mq.auth.sqlite');

        try {
            authStore = new AuthStore({filename: filename});
        }
        catch (err) {
            if (server.logger && server.logger.error)
                server.logger.error("Auth store unavailable, falling back to settings-file persistence: " + err.message);
            return;
        }

        // The store is authoritative for what it holds; realms/tokens from
        // the settings file or constructor options are imported (union), so
        // first boot migrates existing data automatically.
        var stored = authStore.load();
        var current = clone(server.authOptions || {});
        // Hash any raw realm key coming from either source before they merge,
        // so the first boot after this change migrates existing data one-way.
        RealmKeys.normalizeRealms(stored.realms);
        RealmKeys.normalizeRealms(current.realms);
        normalizeManagementTokens(stored);
        normalizeManagementTokens(current);

        // Keyed by the raw token, or by token_hash for management tokens held
        // hashed at rest (normalised above) — an entry without a raw token must
        // never fall out of the union.
        var tokenKey = function (entry) {
            if (!entry) return null;
            return (typeof entry.token === 'string' && entry.token) ? entry.token
                : (typeof entry.token_hash === 'string' && entry.token_hash) ? entry.token_hash : null;
        };
        var unionTokens = function (fromStore, fromSettings) {
            var byToken = {};
            (fromStore || []).forEach(function (entry) {
                var k = tokenKey(entry);
                if (k) byToken[k] = entry;
            });
            (fromSettings || []).forEach(function (entry) {
                var k = tokenKey(entry);
                if (k && !byToken[k]) byToken[k] = entry;
            });
            return Object.keys(byToken).map(function (key) { return byToken[key]; });
        };

        server.settings.merge({
            auth: {
                realms: Object.assign({}, current.realms || {}, stored.realms || {}),
                tokens: unionTokens(stored.tokens, current.tokens),
                management_tokens: unionTokens(stored.management_tokens,
                    current.management_tokens || current.managementTokens)
            }
        });

        syncAuthStore(); // import settings-sourced entries into the store
        server.settings.on('change', syncAuthStore); // write-through from here on

        if (server.logger && server.logger.log)
            server.logger.log("Auth store: realms and tokens persisted to " + filename
                + " (" + Object.keys(server.authOptions.realms || {}).length + " realm(s), "
                + (server.authOptions.tokens || []).length + " token(s))");
    };

    // Public: consistent online backup of the auth store (no-op when the
    // store is not enabled). Returns true when a backup was written.
    this.backupAuthStore = function (destination) {
        if (!authStore)
            return false;
        authStore.backup(destination);
        return true;
    };

    var persistSettings = function () {
        writeSettingsFile();
        if (clusterSync && !applyingRemoteSettings) {
            clusterSync.publishSettings(server.settings.get()).catch(function (err) {
                server.logger.error("Cluster settings publish failed: " + err.message);
            });
        }
    };

    // A peer published new settings: adopt them as the source of truth and
    // refresh the local file cache, without re-publishing (echo guard).
    var applyRemoteSettings = function (remoteSettings, revision) {
        // The `cluster` block is per NODE (node_id, prefix, redis url), not a
        // managed setting: adopting a peer's copy — and writing it to this
        // node's settings file — gave two nodes the same node_id after a
        // restart, and the relay's own-message filter then dropped every
        // peer message (silent split; found 2026-12-01). Keep ours.
        // Same for `alerts` (where THIS node reports its failures — token file
        // paths and names are per node): a peer's copy must never replace or
        // remove ours.
        var merged = Object.assign({}, remoteSettings || {});
        ['cluster', 'alerts'].forEach(function (key) {
            var local = server.settings.get(key);
            if (local !== undefined) merged[key] = local;
            else delete merged[key];
        });
        applyingRemoteSettings = true;
        try {
            server.settings.replace(merged);
        }
        finally {
            applyingRemoteSettings = false;
        }
        writeSettingsFile();
        server.logger.info("Cluster settings applied" + (revision !== undefined ? " (revision " + revision + ")" : ""));
    };

    var initCluster = function () {
        if (clusterSync)
            return;

        // The raw constructor options keep injected redis clients intact;
        // the settings store (JSON-cloned) covers file-based configuration.
        var config = server.options.cluster || server.settings.get('cluster');
        if (!config || !config.enabled)
            return;

        var allSettings = server.settings.get() || {};
        var storageOptions = allSettings.storage_options || allSettings.storageOptions || {};

        try {
            clusterSync = new ClusterSync({
                prefix: config.prefix || config.channel_prefix || config.channelPrefix,
                redis_url: config.redis_url || config.redisUrl || config.url || storageOptions.url,
                client: config.client,
                subscriber: config.subscriber,
                node_id: config.node_id || config.nodeId,
                logger: server.logger
            });
        }
        catch (err) {
            server.logger.error("Cluster sync init failed: " + err.message);
            clusterSync = null;
            return;
        }

        var sync = clusterSync;
        sync.onStateChange(function (state) {
            if (clusterSync !== sync) return;
            onClusterStateChange(sync, state);
        });
        // node-redis may keep retrying the first connect instead of rejecting;
        // a node stuck 'connecting' is just as cut off as a failed one.
        var startupWatch = setTimeout(function () {
            if (clusterSync !== sync || sync.state === 'ok' || sync.failed || clusterStartupAlerted) return;
            clusterStartupAlerted = true;
            alerts.send('cluster-startup-failed', {
                title: 'cluster sync not connected',
                message: 'Cluster sync has not connected to Redis ' + Math.round(clusterTunable('down_alert_after_ms', CLUSTER_DOWN_ALERT_AFTER_MS) / 1000)
                    + 's after start' + (sync.lastError ? ' (' + (sync.lastError.message || sync.lastError.code) + ')' : '')
                    + '. This node is cut off from the cross-node relay until it does.',
                priority: 5, tags: 'rotating_light', force: true
            });
        }, clusterTunable('down_alert_after_ms', CLUSTER_DOWN_ALERT_AFTER_MS));
        if (startupWatch.unref) startupWatch.unref();

        clusterSync.ready = clusterSync.connect().then(function () {
            return clusterSync.onSettingsChange(function (settings, revision) {
                applyRemoteSettings(settings, revision);
            });
        }).then(function () {
            // Keep the local E2EE key directory in step with peers: adopt the
            // shared document now (a late-joining node gets the full
            // directory) and on every peer update.
            return clusterSync.onE2eeKeysChange(function () {
                adoptClusterKeys();
            });
        }).then(function () {
            return adoptClusterKeys();
        }).then(function () {
            return clusterSync.fetchSettings();
        }).then(function (doc) {
            if (doc && doc.settings)
                applyRemoteSettings(doc.settings);
            else
                return clusterSync.publishSettings(server.settings.get());
        }).then(function () {
            server.logger.log("Cluster sync active (node " + sync.nodeId + ")");
            alerts.setName(sync.nodeId);
            if (clusterRetryDelayMs || clusterStartupAlerted) {
                alerts.send('cluster-recovered', {
                    title: 'cluster sync recovered',
                    message: 'Cluster sync is active again on node ' + sync.nodeId + '; the cross-node relay is back.',
                    priority: 3, tags: 'white_check_mark', force: true
                });
            }
            clusterRetryDelayMs = 0;
            clusterStartupAlerted = false;
        }).catch(function (err) {
            // Never leave a dead sync in place: initCluster() is a no-op while
            // clusterSync is set, so a single failed start (Redis unreachable at
            // boot) used to cut this node out of the cluster until a manual
            // restart — the 2026-12-12 gateway relay outage. Tear down and retry.
            sync.failed = true;
            clusterRetryDelayMs = Math.min(clusterTunable('retry_max_ms', CLUSTER_RETRY_MAX_MS),
                clusterRetryDelayMs ? clusterRetryDelayMs * 2 : clusterTunable('retry_min_ms', CLUSTER_RETRY_MIN_MS));
            server.logger.error("Cluster sync startup failed: " + err.message
                + " — retrying in " + Math.round(clusterRetryDelayMs / 1000) + "s");
            if (!clusterStartupAlerted) {
                clusterStartupAlerted = true;
                alerts.send('cluster-startup-failed', {
                    title: 'cluster sync FAILED to start',
                    message: 'Cluster sync could not start (' + err.message + '). This node is cut off from the '
                        + 'cross-node relay until it connects; retrying with backoff.',
                    priority: 5, tags: 'rotating_light', force: true
                });
            }
            if (clusterSync === sync)
                clusterSync = null;
            sync.destroy();
            scheduleClusterRetry();
        });
        if (clusterRelayWirer) clusterRelayWirer();
    };

    // Alerts config follows the settings file (hot-reloadable). The first
    // load also announces the (re)start — a crash-restart by systemd is
    // otherwise invisible — and arms the crash alert.
    var startAlertSent = false;
    var crashHandlerInstalled = false;
    var configureAlerts = function (settings) {
        var cfg = (settings && settings.alerts) || server.options.alerts || {};
        alerts.configure(cfg);
        if (!alerts.enabled)
            return;
        if (!crashHandlerInstalled && cfg.crash !== false) {
            crashHandlerInstalled = true;
            process.on('uncaughtException', function (err) {
                // Keep Node's crash semantics (log + exit 1 so systemd restarts
                // us), but get a push out first, bounded to 3 s.
                try { console.error(err && err.stack ? err.stack : err); } catch (e) { /* ignore */ }
                var done = function () { process.exit(1); };
                setTimeout(done, 3000);
                alerts.send('crash', {
                    title: 'CRASHED',
                    message: 'Broker process crashed: ' + (err && (err.message || err.code) || String(err))
                        + '. systemd will restart it; check the journal.',
                    priority: 5, tags: 'boom', force: true
                }).then(done, done);
            });
        }
        if (!startAlertSent && cfg.on_start !== false) {
            startAlertSent = true;
            alerts.send('start', {
                title: 'started',
                message: 'tyo-mq ' + pak.version + ' started (pid ' + process.pid + '). '
                    + 'If you did not restart it, it crashed or the host rebooted — check the journal.',
                priority: 3, tags: 'arrows_counterclockwise', force: true
            });
        }
    };

    var clusterTunable = function (name, fallback) {
        var config = server.options.cluster || server.settings.get('cluster') || {};
        var v = Number(config[name]);
        return v > 0 ? v : fallback;
    };

    var scheduleClusterRetry = function () {
        if (clusterRetryTimer) return;
        clusterRetryTimer = setTimeout(function () {
            clusterRetryTimer = null;
            initCluster();
        }, clusterRetryDelayMs || clusterTunable('retry_min_ms', CLUSTER_RETRY_MIN_MS));
        if (clusterRetryTimer.unref) clusterRetryTimer.unref();
    };

    // A running cluster that loses Redis: node-redis reconnects and re-subscribes
    // by itself; we only report it. Alert after it stays down a while (a blip is
    // noise), and once more on recovery.
    var onClusterStateChange = function (sync, state) {
        if (state === 'down') {
            server.logger.error("Cluster sync DOWN (redis connection lost) — relay paused, reconnecting");
            if (!clusterDownTimer) {
                clusterDownTimer = setTimeout(function () {
                    clusterDownTimer = null;
                    if (clusterSync !== sync || sync.state === 'ok') return;
                    clusterDownAlerted = true;
                    alerts.send('cluster-down', {
                        title: 'cluster sync DOWN',
                        message: 'Lost the cluster Redis connection'
                            + (sync.lastError ? ' (' + (sync.lastError.message || sync.lastError.code) + ')' : '')
                            + ' for over ' + Math.round(clusterTunable('down_alert_after_ms', CLUSTER_DOWN_ALERT_AFTER_MS) / 1000) + 's. '
                            + 'Messages produced on other nodes are not reaching this node\'s consumers.',
                        priority: 5, tags: 'rotating_light', force: true
                    });
                }, clusterTunable('down_alert_after_ms', CLUSTER_DOWN_ALERT_AFTER_MS));
                if (clusterDownTimer.unref) clusterDownTimer.unref();
            }
        }
        else if (state === 'ok') {
            if (clusterDownTimer) {
                clearTimeout(clusterDownTimer);
                clusterDownTimer = null;
            }
            if (clusterDownAlerted) {
                server.logger.log("Cluster sync reconnected (node " + sync.nodeId + ")");
                clusterDownAlerted = false;
                alerts.send('cluster-recovered', {
                    title: 'cluster sync recovered',
                    message: 'Cluster Redis connection is back on node ' + sync.nodeId + '; relay resumed.',
                    priority: 3, tags: 'white_check_mark', force: true
                });
            }
        }
    };

    var clusterStatus = function () {
        var config = server.options.cluster || server.settings.get('cluster');
        if (!config || !config.enabled)
            return null;
        if (!clusterSync)
            return clusterRetryTimer ? 'retrying' : 'off';
        return clusterSync.state;
    };

    var NONCE_CLAIM_TTL_MS = 10 * 60 * 1000; // 2x the proof timestamp window

    // Cluster-wide replay protection: a manager proof nonce may be used on
    // exactly one node. Resolves true when this node won the claim (or no
    // cluster is configured — the local nonce set still protects the node).
    var claimClusterNonce = function (proof) {
        if (!clusterSync || !proof || !proof.nonce)
            return Promise.resolve(true);
        return clusterSync.claimNonce(proof.nonce, NONCE_CLAIM_TTL_MS).catch(function (err) {
            server.logger.error("Cluster nonce claim failed: " + err.message);
            return true; // fail open: redis outage must not lock out managers
        });
    };

    // ── shared authorization requests ─────────────────────────────────────
    // In a cluster, pending authorization requests live in Redis so a manager
    // can poll and decide them from any node. The local in-memory maps keep
    // working unchanged for single-node deployments.

    var mirrorAuthRequestToCluster = function (request) {
        if (!clusterSync)
            return;
        clusterSync.getAuthRequests().then(function (doc) {
            Object.keys(doc).forEach(function (id) {
                var existing = doc[id];
                if (existing.status === 'pending' && existing.realm === request.realm
                        && existing.client_id === request.client_id) {
                    existing.status = 'superseded';
                    existing.superseded_at = request.created_at;
                }
            });
            doc[request.request_id] = request;
            return clusterSync.putAuthRequests(doc);
        }).catch(function (err) {
            server.logger.error("Cluster auth request mirror failed: " + err.message);
        });
    };

    var findNextAuthorizationRequest = function (filter) {
        if (!clusterSync)
            return Promise.resolve(nextPendingAuthorizationRequest(filter));
        return clusterSync.getAuthRequests().then(function (doc) {
            var pending = Object.keys(doc).map(function (id) { return doc[id]; })
                .filter(function (request) {
                    if (request.status !== 'pending') return false;
                    if (filter && filter.realm && request.realm !== filter.realm) return false;
                    return true;
                })
                .sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
            return pending[0] || null;
        }).catch(function (err) {
            server.logger.error("Cluster auth request lookup failed: " + err.message);
            return nextPendingAuthorizationRequest(filter);
        });
    };

    var lookupAuthorizationRequest = function (requestId) {
        var local = authorizationRequestMap[requestId];
        if (!clusterSync)
            return Promise.resolve(local);
        return clusterSync.getAuthRequests().then(function (doc) {
            return doc[requestId] || local;
        }).catch(function () {
            return local;
        });
    };

    var persistAuthDecisionToCluster = function (request) {
        if (!clusterSync)
            return;
        clusterSync.getAuthRequests().then(function (doc) {
            doc[request.request_id] = request;
            return clusterSync.putAuthRequests(doc);
        }).then(function () {
            return clusterSync.publishAuthDecision(request);
        }).catch(function (err) {
            server.logger.error("Cluster auth decision publish failed: " + err.message);
        });
    };

    var isLocalRequester = function (request) {
        return !clusterSync || !request.node_id || request.node_id === clusterSync.nodeId;
    };

    var syncLocalAuthRequest = function (request) {
        var local = authorizationRequestMap[request.request_id];
        if (local && local !== request) {
            local.status = request.status;
            local.decided_at = request.decided_at;
            local.decision_reason = request.decision_reason;
            local.role = request.role;
        }
    };

    // ── shared E2EE key directory ─────────────────────────────────────────
    // In a cluster the realm key directory (E2EE.md) is mirrored to Redis so
    // a KEY_LOOKUP on any node sees keys published on any other. The local
    // in-memory directory keeps working unchanged for single-node brokers.

    // Serialize this node's read-modify-write updates so two local publishes
    // cannot race each other (cross-node races remain last-writer-wins, the
    // same tolerance as the shared authorization-request document).
    var keyDirectoryMirrorChain = Promise.resolve();

    var mirrorKeyDirectoryToCluster = function (realmId, identity, list) {
        if (!clusterSync)
            return;
        keyDirectoryMirrorChain = keyDirectoryMirrorChain.then(function () {
            return clusterSync.getE2eeKeys().then(function (doc) {
                doc[realmId] = doc[realmId] || {};
                doc[realmId][identity] = list;
                return clusterSync.putE2eeKeys(doc);
            });
        }).catch(function (err) {
            server.logger.error("Cluster key-directory mirror failed: " + err.message);
        });
    };

    var purgeRealmKeysFromCluster = function (realmId) {
        if (!clusterSync)
            return;
        keyDirectoryMirrorChain = keyDirectoryMirrorChain.then(function () {
            return clusterSync.getE2eeKeys().then(function (doc) {
                if (!doc[realmId])
                    return;
                delete doc[realmId];
                return clusterSync.putE2eeKeys(doc);
            });
        }).catch(function (err) {
            server.logger.error("Cluster key-directory purge failed: " + err.message);
        });
    };

    var renameRealmKeysInCluster = function (fromRealmId, toRealmId) {
        if (!clusterSync)
            return;
        keyDirectoryMirrorChain = keyDirectoryMirrorChain.then(function () {
            return clusterSync.getE2eeKeys().then(function (doc) {
                if (!doc[fromRealmId])
                    return;
                if (!doc[toRealmId])
                    doc[toRealmId] = doc[fromRealmId];
                delete doc[fromRealmId];
                return clusterSync.putE2eeKeys(doc);
            });
        }).catch(function (err) {
            server.logger.error("Cluster key-directory rename failed: " + err.message);
        });
    };

    // Replace the local per-realm directories with the shared document. The
    // KEY_PUBLISH caps are re-applied defensively so a peer's document can
    // never balloon this node's memory beyond what local publishes could.
    var adoptClusterKeys = function () {
        if (!clusterSync)
            return Promise.resolve();
        return clusterSync.getE2eeKeys().then(function (doc) {
            Object.keys(doc).forEach(function (realmId) {
                var identities = doc[realmId] || {};
                var realm = getRealm(realmId);
                realm.keys = realm.keys || {};
                Object.keys(identities).forEach(function (identity) {
                    var list = (identities[identity] || []).filter(function (entry) {
                        return entry && typeof entry.public_key === 'string'
                            && entry.public_key.length <= Constants.E2EE_MAX_PUBLIC_KEY_LENGTH
                            && typeof entry.key_id === 'string'
                            && entry.key_id.length <= Constants.E2EE_MAX_KEY_ID_LENGTH;
                    }).slice(0, Constants.E2EE_MAX_KEYS_PER_IDENTITY);
                    realm.keys[identity] = list;
                });
            });
        }).catch(function (err) {
            server.logger.error("Cluster key-directory adoption failed: " + err.message);
        });
    };

    // ── opt-in HTTP observability surface (Phase 5, revised) ─────────────────
    //
    // Enabled with `http_api: { enabled: true }` (constructor options or
    // settings file) and served on the SAME port as the socket server.
    // Read-only: /health, /api/metrics, /api/stats, /api/realms/{realm}/dlq.
    // Disabled by default — without the option no HTTP endpoint exists.

    var currentIo = null;
    var metricsCounters = {};

    var incMetric = function (name, labels) {
        var labelKeys = labels ? Object.keys(labels).sort() : [];
        var key = name + '|' + labelKeys.map(function (k) { return k + '=' + labels[k]; }).join(',');
        var entry = metricsCounters[key] = metricsCounters[key] || {name: name, labels: labels || {}, value: 0};
        entry.value++;
    };

    var escapeLabelValue = function (value) {
        return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    };

    var renderPrometheusMetrics = function () {
        var lines = [];
        var byName = {};
        Object.keys(metricsCounters).forEach(function (key) {
            var entry = metricsCounters[key];
            byName[entry.name] = byName[entry.name] || [];
            byName[entry.name].push(entry);
        });

        Object.keys(byName).sort().forEach(function (name) {
            lines.push('# TYPE ' + name + ' counter');
            byName[name].forEach(function (entry) {
                var labelKeys = Object.keys(entry.labels).sort();
                var labelStr = labelKeys.length
                    ? '{' + labelKeys.map(function (k) {
                        return k + '="' + escapeLabelValue(entry.labels[k]) + '"';
                    }).join(',') + '}'
                    : '';
                lines.push(name + labelStr + ' ' + entry.value);
            });
        });

        var connected = connectionsCurrent();
        if (connected !== null) {
            lines.push('# TYPE tyo_mq_connections_current gauge');
            lines.push('tyo_mq_connections_current ' + connected);
        }

        return lines.join('\n') + '\n';
    };

    var connectionsCurrent = function () {
        if (currentIo && currentIo.engine && typeof currentIo.engine.clientsCount === 'number')
            return currentIo.engine.clientsCount;
        return null;
    };

    var buildStats = function () {
        var stats = {realms: {}, connections_current: connectionsCurrent()};
        Object.keys(realms).forEach(function (realmId) {
            var realm = realms[realmId];
            var producers = {total: 0, online: 0};
            var consumers = {total: 0, online: 0};
            Object.keys(realm.producers || {}).forEach(function (name) {
                producers.total++;
                if (realm.producers[name].socket) producers.online++;
            });
            Object.keys(realm.consumers || {}).forEach(function (name) {
                consumers.total++;
                if (realm.consumers[name].socket) consumers.online++;
            });
            stats.realms[realmId] = {
                producers: producers,
                consumers: consumers,
                subscriptions: Object.keys(realm.subscriptions || {}).length
            };
        });
        if (clusterSync)
            stats.cluster_node_id = clusterSync.nodeId;
        return stats;
    };

    // Public: snapshot of realm/producer/consumer/subscription counts.
    this.getStats = function () {
        return buildStats();
    };

    var getHttpApiConfig = function () {
        var config = server.options.http_api || server.options.httpApi
            || server.settings.get('http_api') || server.settings.get('httpApi');
        return (config && config.enabled) ? config : null;
    };

    // ── HTTP publish (P4b-1) ──────────────────────────────────────────────
    // Opt-in and OFF by default. Enabled by an `http_publish: { enabled: true }`
    // options/settings block OR the TYO_MQ_HTTP_PUBLISH_ENABLED=1 env var.
    // Returns the config object when enabled, else null (the endpoint 404s so it
    // is behaviour-neutral for production/tyoman until explicitly turned on).
    var getHttpPublishConfig = function () {
        var config = server.options.http_publish || server.options.httpPublish
            || server.settings.get('http_publish') || server.settings.get('httpPublish');
        if (config && config.enabled)
            return config;
        var env = process.env.TYO_MQ_HTTP_PUBLISH_ENABLED;
        if (env === '1' || env === 'true') {
            if (config && typeof config === 'object')
                return Object.assign({}, config, {enabled: true});
            return {enabled: true};
        }
        return null;
    };

    // Max POST /pub body — mirrors the sealed/produce 64KiB precedent.
    var HTTP_PUBLISH_MAX_BODY = 64 * 1024;

    // ── TYO Notify (public ntfy-style push surface) ─────────────────────────
    // OFF by default. Enable with `notify: { enabled: true }` in settings/options
    // or TYO_MQ_NOTIFY=1. Publish/subscribe are PUBLIC (no token) but confined to
    // ONE reserved realm (default 'notify'), isolated from every account realm.
    // See docs/specs/2026-08-20-tyo-notify-service-design.md.
    var getNotifyConfig = function () {
        var config = server.options.notify || server.settings.get('notify');
        var enabled = (config && config.enabled) ||
            process.env.TYO_MQ_NOTIFY === '1' || process.env.TYO_MQ_NOTIFY === 'true';
        if (!enabled)
            return null;
        var realm = (config && config.realm) || process.env.TYO_MQ_NOTIFY_REALM || 'notify';
        // UnifiedPush registration is OFF by default on this PUBLIC surface: it
        // would let anyone register arbitrary public URLs and turn the broker into
        // an authenticated-looking HTTP reflector/amplifier (attacker content is
        // POSTed from the broker's IP). Opt in explicitly per deployment.
        var allowUp = (config && config.unifiedpush === true) ||
            process.env.TYO_MQ_NOTIFY_UNIFIEDPUSH === '1' || process.env.TYO_MQ_NOTIFY_UNIFIEDPUSH === 'true';
        // 'null' is the no-op test transport (never configured in production, so
        // harmless to allow). 'unifiedpush' is the reflector risk → opt-in only.
        var allowedTransports = allowUp
            ? ['fcm', 'apns', 'null', 'unifiedpush']
            : ['fcm', 'apns', 'null'];
        // NOTE: `realm` is a RESERVED public realm. Operators must not provision an
        // account realm with this name (default 'notify'); account realms are
        // `apps:*`-prefixed, so a collision is a config error, not reachable input.
        return {enabled: true, realm: String(realm), allowedTransports: allowedTransports};
    };

    // Notify body cap — ntfy messages are tiny, so bound tightly (NOT the 64KiB
    // produce cap): a large body would otherwise be charged ~1 byte to the
    // limiter and bloat the ring. The memory-only per-topic ring is bounded by
    // BOTH topic count and per-topic depth so its worst case is small on a
    // ~566MB VM (500 x 20 x 4KiB ≈ 40MiB adversarial ceiling; typical use far less).
    var NOTIFY_MAX_BODY = 4 * 1024;
    var notifyRing = new Notify.NotifyRing({maxTopics: 500, maxPerTopic: 20});

    // Private-topic claim store — lazy, unlike notifyRing (always constructed):
    // it touches disk on construction, so it must not be created when Notify
    // is disabled. See docs/specs/2026-08-26-tyo-notify-private-topics-design.md.
    var notifyStore = null;
    var getNotifyStore = function () {
        if (notifyStore) return notifyStore;
        if (!NotifyStore.isSupported()) return null;
        var cfg = server.options.notify_store || server.settings.get('notify_store') || {};
        notifyStore = new NotifyStore({filename: cfg.filename || 'tyo-mq.notify.sqlite'});
        return notifyStore;
    };
    var notifyNonceSeen = new NotifyAuth.NonceSeen();

    // ── secure-chat anonymous-tier attachment-capability tickets ────────────
    // The broker mints a one-shot capability ticket to an authenticated (possibly
    // anonymous) chat socket via CHAT_TICKET_REQUEST, and the store backend redeems
    // it over the service-token-gated POST /chat/attachments/verify-ticket. OFF
    // until a DEDICATED CHAT_BROKER_SERVICE_TOKEN is provisioned (that enables the
    // verify side; the issue side also honours an explicit `chat.enabled` /
    // TYO_MQ_CHAT flag). The store is in-memory + process-local on purpose: a
    // capability that survives a broker restart is a bug, and tickets live <=120s.
    // See docs/specs/2026-10-04-secure-chat-anonymous-tier-design.md.
    // TURN relay credentials (lib/turn-credentials.js): per-identity and
    // whole-realm hourly limits, process-local (a credential is stateless).
    var turnRate = new TurnCredentials.RateWindow();
    var turnRealmRate = new TurnCredentials.RateWindow();
    var CHAT_VERIFY_MAX_BODY = 4 * 1024;
    var chatTicketOpts = (server.options && server.options.chat) || {};
    var chatTicketStore = new ChatTicketStore({
        ttlMs: chatTicketOpts.ticket_ttl_ms,
        uploadCapPerWindow: chatTicketOpts.upload_cap_per_window
    });
    var getChatConfig = function () {
        var config = server.options.chat || server.settings.get('chat') || {};
        var serviceToken = config.service_token || process.env.CHAT_BROKER_SERVICE_TOKEN || null;
        var enabled = (config.enabled === true) ||
            process.env.TYO_MQ_CHAT === '1' || process.env.TYO_MQ_CHAT === 'true' ||
            !!serviceToken;   // provisioning the service token implicitly enables the pair
        if (!enabled)
            return null;
        return {
            enabled: true,
            serviceToken: serviceToken,
            // Optional realm lock — the broker binds a socket to a realm (not a
            // uid), so a realm check is the broker-level scope for who may mint.
            // Unset by default: app realm naming stays an app concern.
            realm: config.realm || process.env.TYO_MQ_CHAT_REALM || null
        };
    };

    // Always-on per-IP fixed-window limits for the PUBLIC notify surface,
    // independent of the operator's OPTIONAL `limits` config (which defaults to
    // unlimited). Fail-closed: these ALWAYS apply whenever Notify is enabled.
    var NOTIFY_PUBLISH_PER_MIN = 120;   // ~2/s sustained per IP
    var NOTIFY_REGISTER_PER_MIN = 30;
    var notifyRateBuckets = {pub: new Map(), reg: new Map()}; // ip -> {ws, n}
    var notifyRateOk = function (kind, ip, now) {
        now = now || Date.now();
        var limit = kind === 'reg' ? NOTIFY_REGISTER_PER_MIN : NOTIFY_PUBLISH_PER_MIN;
        var m = notifyRateBuckets[kind];
        // Opportunistic sweep so the per-IP map cannot grow without bound.
        if (m.size > 20000)
            m.forEach(function (v, k) { if (now - v.ws >= 60000) m.delete(k); });
        var e = m.get(ip);
        if (!e || (now - e.ws) >= 60000) { e = {ws: now, n: 0}; m.set(ip, e); }
        e.n++;
        return e.n <= limit;
    };

    // Reject prototype-pollution vectors in realm/event path keys — same posture
    // as the sealed + push code (which guard realm/identity keys explicitly).
    var isUnsafePubKey = function (key) {
        return key === '__proto__' || key === 'constructor' || key === 'prototype';
    };

    var httpAuthOk = function (req) {
        if (!isAuthEnabled())
            return true;
        var header = req.headers['authorization'] || '';
        var match = header.match(/^Bearer\s+(.+)$/i);
        if (!match)
            return false;
        var provided = hashToken(match[1]);
        return getAdminTokens().some(function (token) {
            return hashToken(token) === provided;
        });
    };

    var sendJson = function (res, status, body) {
        res.writeHead(status, {'content-type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify(body));
    };

    var managementTokens = function () {
        var auth = server.authOptions || {};
        normalizeManagementTokens(auth);
        return (auth.management_tokens || auth.managementTokens || []).filter(function (entry) {
            return entry && entry.token_hash && entry.realm_prefix;
        });
    };

    var managementTokenForRequest = function (req) {
        var header = req.headers['authorization'] || '';
        var match = header.match(/^Bearer\s+(.+)$/i);
        if (!match)
            return null;
        var provided = hashToken(match[1]);
        var tokens = managementTokens();
        for (var i = 0; i < tokens.length; i++) {
            if (tokens[i].token_hash === provided) {
                return {
                    realm_prefix: tokens[i].realm_prefix,
                    ephemeral_only: !!(tokens[i].ephemeral_only || tokens[i].ephemeralOnly),
                    max_ttl: tokens[i].max_ttl || tokens[i].maxTtl || null
                };
            }
        }
        return null;
    };

    // A management token may only touch realms under its prefix, and never the
    // wildcard/default realms or the bare prefix itself.
    var realmAllowedForPrefix = function (realm, prefix) {
        if (!prefix || typeof realm !== 'string')
            return false;
        if (realm === REALM_ALL || realm === DEFAULT_REALM)
            return false;
        return realm.indexOf(prefix) === 0 && realm.length > prefix.length;
    };

    // The provisioning limits that apply to a realm, derived from every
    // management token whose prefix owns it (strictest wins). Used to cap a
    // realm-scoped set_realm_lifetime so a realm owner can never outlive what
    // its provisioning token allowed. Returns {ephemeral_only, max_ttl_ms}
    // (max_ttl_ms null = uncapped; no matching token = no limits).
    var managementCapForRealm = function (realm) {
        var cap = {ephemeral_only: false, max_ttl_ms: null};
        managementTokens().forEach(function (entry) {
            if (!realmAllowedForPrefix(realm, entry.realm_prefix))
                return;
            if (entry.ephemeral_only || entry.ephemeralOnly)
                cap.ephemeral_only = true;
            var ms = parseRealmTtlMs(entry.max_ttl || entry.maxTtl);
            if (ms)
                cap.max_ttl_ms = cap.max_ttl_ms ? Math.min(cap.max_ttl_ms, ms) : ms;
        });
        return cap;
    };

    // Clamp a realm-scoped set_realm_lifetime to the provisioning token's
    // limits: an ephemeral_only prefix forbids making the realm permanent, and
    // max_ttl caps how far the expiry may be pushed out. Mutates body in place.
    // Admin (global-scope) proofs skip this and stay unrestricted.
    var enforceRealmScopedLimits = function (body) {
        if (!body || body.command !== 'set_realm_lifetime')
            return;
        var cap = managementCapForRealm(body.realm);
        if (cap.ephemeral_only) {
            delete body.temporary;
            body.ephemeral = true; // may never be flipped permanent
        }
        if (cap.max_ttl_ms) {
            var requestedMs = body.ttl !== undefined ? parseRealmTtlMs(body.ttl) : null;
            if (!requestedMs)
                requestedMs = getEphemeralRealmDefaultTtlMs();
            body.ttl = Math.ceil(Math.min(requestedMs, cap.max_ttl_ms) / 1000);
        }
    };

    // Read a bounded JSON request body. Calls back with (err, obj); an empty
    // body yields {}. Rejects bodies over maxBytes to avoid unbounded buffering.
    var readJsonBody = function (req, maxBytes, callback) {
        var chunks = [];
        var total = 0;
        var done = false;
        var finish = function (err, obj) {
            if (done) return;
            done = true;
            callback(err, obj);
        };
        req.on('data', function (chunk) {
            total += chunk.length;
            if (total > maxBytes) {
                finish(new Error('request body too large'), null);
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', function () {
            var raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) { finish(null, {}); return; }
            try { finish(null, JSON.parse(raw)); }
            catch (err) { finish(err, null); }
        });
        req.on('error', function (err) { finish(err, null); });
    };

    // Read a bounded raw request body. Calls back with (err, buffer, tooLarge).
    // Unlike readJsonBody it never parses — POST /pub carries opaque bytes whose
    // Content-Type the broker preserves and echoes to subscribers.
    var readRawBody = function (req, maxBytes, callback) {
        var chunks = [];
        var total = 0;
        var over = false;
        var done = false;
        var finish = function (err, buf, tooLarge) {
            if (done) return;
            done = true;
            callback(err, buf, tooLarge);
        };
        req.on('data', function (chunk) {
            if (over) return; // over the cap: keep draining, discard the rest
            total += chunk.length;
            if (total > maxBytes) {
                over = true;
                finish(null, null, true); // respond 413 now; the stream drains itself
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', function () { finish(null, Buffer.concat(chunks), false); });
        req.on('error', function (err) { finish(err, null, false); });
    };

    // POST /api/realms — create or rotate a realm's manager_key. Returns 404 when
    // the endpoint is unconfigured (auth off or no management tokens), 401 without a
    // valid management bearer token, 400 on an invalid body, 403 for a realm outside
    // the token's prefix, otherwise creates or rotates the realm via
    // applyAuthManagementCommand and returns {ok, realm, created,
    // manager_key_configured, ephemeral, expires_at}. New realms accept
    // {ephemeral: true, ttl: '2h'} to create the disposable form; rotating an
    // existing realm's key never changes its lifetime (use set_realm_lifetime).
    var handleCreateRealmRequest = function (req, res) {
        if (!isAuthEnabled() || managementTokens().length === 0) {
            sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
            return;
        }
        var entry = managementTokenForRequest(req);
        if (!entry) {
            sendJson(res, 401, {ok: false, code: 401, message: 'management token required'});
            return;
        }
        var creationVerdict = limiter.realmCreationAllowed(requestIp(req));
        if (!creationVerdict.ok) {
            incMetric('tyo_mq_rate_limited_total', {reason: creationVerdict.reason});
            sendJson(res, 429, {ok: false, code: 429, message: 'realm creation rate limit reached', retry_after: creationVerdict.retry_after});
            return;
        }
        readJsonBody(req, 64 * 1024, function (err, body) {
            if (err) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid JSON body'});
                return;
            }
            body = body || {};
            var realm = body.realm;
            var managerKey = body.manager_key || body.managerKey;
            if (typeof realm !== 'string' || !realm) {
                sendJson(res, 400, {ok: false, code: 400, message: 'realm is required'});
                return;
            }
            if (typeof managerKey !== 'string' || !managerKey) {
                sendJson(res, 400, {ok: false, code: 400, message: 'manager_key is required'});
                return;
            }
            if (!realmAllowedForPrefix(realm, entry.realm_prefix)) {
                sendJson(res, 403, {ok: false, code: 403, message: 'realm outside managed prefix'});
                return;
            }
            var existed = !!(server.authOptions.realms && server.authOptions.realms[realm]);
            var createBody = {command: 'add_realm', realm: realm, required: true, manager_key: managerKey};
            // New realms come in two forms: permanent (default) or ephemeral/
            // disposable — auto-disposed once the ttl lapses.
            if (wantsEphemeralRealm(body))
                createBody.ephemeral = true;
            if (body.ttl !== undefined)
                createBody.ttl = body.ttl;

            // A management token marked ephemeral_only can never mint a
            // permanent realm, whatever the request says — the guarantee for
            // public playgrounds where realms must always clean themselves
            // up. max_ttl (when set) caps the requested lifetime.
            if (entry.ephemeral_only || entry.ephemeralOnly) {
                createBody.ephemeral = true;
                var capMs = parseRealmTtlMs(entry.max_ttl || entry.maxTtl);
                if (capMs) {
                    var requestedMs = body.ttl !== undefined ? parseRealmTtlMs(body.ttl) : null;
                    var effectiveMs = requestedMs ? Math.min(requestedMs, capMs)
                        : Math.min(getEphemeralRealmDefaultTtlMs(), capMs);
                    createBody.ttl = Math.ceil(effectiveMs / 1000);
                }
            }
            // Rotating an existing realm's key honours `grace` (e.g. "24h"): the
            // previous key keeps verifying proofs until the window lapses.
            var result = existed
                ? applyAuthManagementCommand({command: 'set_realm_manager_key', realm: realm, manager_key: managerKey, grace: body.grace})
                : applyAuthManagementCommand(createBody);
            if (!result || !result.ok) {
                var code = (result && result.code) || 500;
                sendJson(res, code, {ok: false, code: code, message: (result && result.message) || 'realm update failed'});
                return;
            }
            var realmConfig = (server.authOptions.realms || {})[realm] || {};
            sendJson(res, 200, {
                ok: true,
                realm: realm,
                created: !existed,
                manager_key_configured: true,
                ephemeral: isEphemeralRealmConfig(realmConfig),
                expires_at: realmConfig.expires_at || null
            });
        });
    };

    var handleHttpApiRequest = function (req, res) {
        var config = getHttpApiConfig();
        if (!config)
            return false;

        var pathname;
        try {
            pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        }
        catch (err) {
            return false;
        }

        if (req.method === 'POST' && pathname === '/api/realms') {
            handleCreateRealmRequest(req, res);
            return true;
        }

        if (req.method !== 'GET')
            return false; // the rest of the surface is read-only by design

        if ((pathname === '/health' || pathname === '/healthz') && config.health !== false) {
            sendJson(res, 200, {
                status: 'ok',
                version: pak.version,
                uptime_seconds: Math.floor(process.uptime()),
                node_id: clusterSync ? clusterSync.nodeId : null,
                cluster: clusterStatus(),
                storage: storageStatus.backend ? storageStatus : undefined
            });
            return true;
        }

        if (pathname === '/api/metrics' && config.metrics !== false) {
            if (config.metrics_auth !== false && !httpAuthOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'Bearer admin token required'});
                return true;
            }
            res.writeHead(200, {'content-type': 'text/plain; version=0.0.4; charset=utf-8'});
            res.end(renderPrometheusMetrics());
            return true;
        }

        if (pathname === '/api/stats' && config.stats !== false) {
            if (!httpAuthOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'Bearer admin token required'});
                return true;
            }
            sendJson(res, 200, buildStats());
            return true;
        }

        var dlqMatch = pathname.match(/^\/api\/realms\/([^\/]+)\/dlq$/);
        if (dlqMatch && config.stats !== false) {
            if (!httpAuthOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'Bearer admin token required'});
                return true;
            }
            if (!server.store || typeof server.store.listDlq !== 'function') {
                sendJson(res, 501, {ok: false, code: 501, message: 'Storage backend has no DLQ support'});
                return true;
            }
            server.store.listDlq(dlqMatch[1]).then(function (entries) {
                sendJson(res, 200, {realm: dlqMatch[1], entries: entries || []});
            }).catch(function (err) {
                sendJson(res, 500, {ok: false, code: 500, message: err.message});
            });
            return true;
        }

        return false;
    };

    // Kick every socket authenticated into the realm. Removing (or expiring)
    // a realm must actually evict its clients, not just its configuration.
    var disconnectRealmSockets = function (realmId) {
        if (!currentIo)
            return 0;
        var count = 0;
        currentIo.of('/').sockets.forEach(function (socket) {
            if (getSocketRealmId(socket) === realmId) {
                socket.disconnect(true);
                count++;
            }
        });
        return count;
    };

    // Drop the realm's durable messages and DLQ entries from the store, when
    // the backend supports it. Best-effort: a purge failure is logged, never
    // allowed to block the realm removal itself.
    var purgeRealmStorage = function (realmId) {
        if (!server.store || typeof server.store.purgeRealm !== 'function')
            return;
        var logFailure = function (err) {
            if (server.logger && server.logger.error)
                server.logger.error("Realm '" + realmId + "' storage purge failed: " + (err && err.message || err));
        };
        try {
            var result = server.store.purgeRealm(realmId);
            if (result && typeof result.catch === 'function')
                result.catch(logFailure);
        }
        catch (err) {
            logFailure(err);
        }
    };

    var applyAuthManagementCommand = function (body) {
        body = body || {};
        var command = body.command;
        var auth = clone(server.authOptions || {});
        auth.realms = auth.realms || {};
        auth.tokens = auth.tokens || [];

        if (command === 'get') {
            return {ok: true, settings: publicManagementSettings()};
        }

        if (command === 'reload_settings') {
            if (!loadedSettingsFile)
                return {ok: false, code: 400, message: 'No settings file is being watched'};
            try {
                server.settings.reloadSync();
            }
            catch (err) {
                return {ok: false, code: 500, message: 'Settings reload failed: ' + err.message};
            }
            return {ok: true, settings: publicManagementSettings()};
        }

        if (command === 'set_global_auth') {
            auth.enabled = !!body.enabled;
        }
        else if (command === 'set_persistence') {
            var normalized = normalizePersistenceSettings(body);
            if (!normalized.ok)
                return normalized;

            try {
                applyPersistenceSettings(normalized.settings);
            }
            catch (err) {
                return {ok: false, code: 400, message: err.message};
            }

            var nextPersistenceSettings = clone(server.settings.get());
            nextPersistenceSettings.storage = normalized.settings.storage;
            nextPersistenceSettings.storage_options = normalized.settings.storage_options;
            applyingPersistenceChange = true;
            try {
                server.settings.replace(nextPersistenceSettings);
            }
            finally {
                applyingPersistenceChange = false;
            }
            persistSettings();
            return {ok: true, settings: publicManagementSettings()};
        }
        else if (command === 'add_realm') {
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            if (auth.realms[body.realm])
                return {ok: false, code: 409, message: 'realm already exists'};
            auth.realms[body.realm] = {required: body.required !== false};
            if (body.manager_key || body.managerKey)
                auth.realms[body.realm].manager_key = body.manager_key || body.managerKey;
            if (body.key || body.preshared_key || body.presharedKey)
                auth.realms[body.realm].key_hash = RealmKeys.hashRealmKey(body.key || body.preshared_key || body.presharedKey);
            if (body.require_acceptance !== undefined && body.require_acceptance !== null)
                auth.realms[body.realm].require_acceptance = !!body.require_acceptance;
            if (body.e2ee === 'opportunistic' || body.e2ee === 'required')
                auth.realms[body.realm].e2ee = body.e2ee;
            // A realm is either permanent (default) or ephemeral/disposable:
            // tagged with an expiry and disposed of automatically when it
            // lapses. Passing a ttl alone implies ephemeral.
            if (wantsEphemeralRealm(body) || body.ttl !== undefined) {
                var ttlMs = body.ttl !== undefined
                    ? parseRealmTtlMs(body.ttl)
                    : getEphemeralRealmDefaultTtlMs();
                if (!ttlMs)
                    return {ok: false, code: 400, message: 'invalid ttl — use e.g. 300, "30m", "2h", "7d"'};
                auth.realms[body.realm].ephemeral = true;
                auth.realms[body.realm].expires_at = Date.now() + ttlMs;
            }
        }
        else if (command === 'rename_realm') {
            if (!body.from || !body.to)
                return {ok: false, code: 400, message: 'from and to are required'};
            if (!auth.realms[body.from])
                return {ok: false, code: 404, message: 'realm not found'};
            if (auth.realms[body.to])
                return {ok: false, code: 409, message: 'target realm already exists'};
            auth.realms[body.to] = auth.realms[body.from];
            delete auth.realms[body.from];
            auth.tokens.forEach(function (token) {
                if (token.realm === body.from)
                    token.realm = body.to;
            });
            if (realms[body.from] && !realms[body.to]) {
                realms[body.to] = realms[body.from];
                delete realms[body.from];
            }
            renameRealmKeysInCluster(body.from, body.to);
        }
        else if (command === 'remove_realm') {
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            if (body.realm === DEFAULT_REALM || body.realm === REALM_ALL)
                return {ok: false, code: 400, message: 'cannot remove the "' + body.realm + '" realm'};
            if (!auth.realms[body.realm])
                return {ok: false, code: 404, message: 'realm not found'};
            delete auth.realms[body.realm];
            // Drop tokens scoped to the removed realm — they would be orphaned.
            var tokensBefore = auth.tokens.length;
            auth.tokens = auth.tokens.filter(function (token) {
                return token.realm !== body.realm;
            });
            body._removed_tokens = tokensBefore - auth.tokens.length;
            // Drop in-memory runtime state (producers/consumers/subscriptions).
            if (realms[body.realm])
                delete realms[body.realm];
            // Full disposal: evict the realm's connected sockets and purge its
            // durable messages/DLQ — a removed realm must not keep operating.
            body._disconnected_sockets = disconnectRealmSockets(body.realm);
            purgeRealmStorage(body.realm);
            if (server._subscriptionStore) {
                try { server._subscriptionStore.delRealm(body.realm); } catch (e) { /* best-effort */ }
            }
            purgeRealmKeysFromCluster(body.realm);
        }
        else if (command === 'set_realm_auth') {
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            auth.realms[body.realm] = auth.realms[body.realm] || {};
            auth.realms[body.realm].required = !!body.required;
        }
        else if (command === 'set_realm_manager_key') {
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            if (!auth.realms[body.realm])
                return {ok: false, code: 404, message: 'realm not found'};
            // A manager key is an HMAC secret, so it stays raw — the win here is
            // rotation with overlap: with `grace`, the key being replaced keeps
            // verifying proofs as previous_manager_key until the window lapses,
            // so the holder can switch without a flag day.
            var mkRc = auth.realms[body.realm];
            RealmKeys.normalizeRealmConfig(mkRc);
            var newManagerKey = body.manager_key || body.managerKey;
            if (newManagerKey) {
                var mkGraceMs = parseRealmTtlMs(body.grace);
                if (body.grace !== undefined && body.grace !== null && body.grace !== '' && !mkGraceMs)
                    return {ok: false, code: 400, message: 'invalid grace (e.g. "24h")'};
                mkGraceMs = RealmKeys.clampGraceMs(mkGraceMs);
                if (mkGraceMs && mkRc.manager_key && mkRc.manager_key !== newManagerKey) {
                    mkRc.previous_manager_key = mkRc.manager_key;
                    mkRc.previous_manager_until = new Date(Date.now() + mkGraceMs).toISOString();
                } else {
                    delete mkRc.previous_manager_key;
                    delete mkRc.previous_manager_until;
                }
                mkRc.manager_key = newManagerKey;
            } else {
                delete mkRc.manager_key;
                delete mkRc.previous_manager_key;
                delete mkRc.previous_manager_until;
            }
        }
        else if (command === 'set_realm_key') {
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            if (!auth.realms[body.realm])
                return {ok: false, code: 404, message: 'realm not found'};
            // Stored HASHED (realm-keys.js). With `grace` (e.g. '24h'), the key
            // being replaced stays accepted as previous_key_hash until the
            // window lapses — rotation without a flag day. Without `grace`, or
            // when clearing, any previous key is dropped too.
            var setRc = auth.realms[body.realm];
            RealmKeys.normalizeRealmConfig(setRc);
            var newKey = body.key || body.preshared_key || body.presharedKey;
            if (newKey) {
                var keyGraceMs = parseRealmTtlMs(body.grace);
                if (body.grace !== undefined && body.grace !== null && body.grace !== '' && !keyGraceMs)
                    return {ok: false, code: 400, message: 'invalid grace (e.g. "24h")'};
                keyGraceMs = RealmKeys.clampGraceMs(keyGraceMs);
                var newKeyHash = RealmKeys.hashRealmKey(newKey);
                if (keyGraceMs && setRc.key_hash && setRc.key_hash !== newKeyHash) {
                    setRc.previous_key_hash = setRc.key_hash;
                    setRc.previous_key_until = new Date(Date.now() + keyGraceMs).toISOString();
                } else {
                    delete setRc.previous_key_hash;
                    delete setRc.previous_key_until;
                }
                setRc.key_hash = newKeyHash;
            } else {
                delete setRc.key_hash;
                delete setRc.previous_key_hash;
                delete setRc.previous_key_until;
            }
            if (body.require_key !== undefined && body.require_key !== null)
                setRc.require_key = !!body.require_key;
        }
        else if (command === 'set_realm_acceptance') {
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            auth.realms[body.realm] = auth.realms[body.realm] || {};
            auth.realms[body.realm].require_acceptance = !!body.required;
        }
        else if (command === 'set_realm_e2ee') {
            // E2EE.md: per-realm policy — 'off' (default, no change), 'opportunistic'
            // (encrypt when the recipient's key is known, else cleartext), or
            // 'required' (the broker refuses to accept an unencrypted PRODUCE).
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            var e2eePolicy = body.e2ee || body.policy;
            if (e2eePolicy !== 'off' && e2eePolicy !== 'opportunistic' && e2eePolicy !== 'required')
                return {ok: false, code: 400, message: "e2ee must be 'off', 'opportunistic', or 'required'"};
            auth.realms[body.realm] = auth.realms[body.realm] || {};
            if (e2eePolicy === 'off')
                delete auth.realms[body.realm].e2ee;
            else
                auth.realms[body.realm].e2ee = e2eePolicy;
        }
        else if (command === 'set_realm_routing') {
            // Per-realm direct routing for `to`-addressed messages (see
            // getRealmDirectRouting). `direct: true` turns it on; false/omitted
            // removes the flag. Persisted like every other realm field.
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            if (body.direct !== undefined && typeof body.direct !== 'boolean')
                return {ok: false, code: 400, message: "direct must be true or false"};
            auth.realms[body.realm] = auth.realms[body.realm] || {};
            if (body.direct)
                auth.realms[body.realm].direct_routing = true;
            else
                delete auth.realms[body.realm].direct_routing;
        }
        else if (command === 'set_realm_push') {
            // Per-realm push-wake policy (see wakePolicyFor): `default_wake`
            // ('silent' | 'alert') for messages that carry no per-message hint,
            // plus the GENERIC alert copy {title, body, collapse_id, thread_id,
            // extra} — bounded by Push.normalizeWakeAlert, never message content.
            // Persisted like every other realm field (auth store write-through).
            // 'silent' / omitted with no alert copy removes the block.
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            var defaultWake = body.default_wake;
            if (defaultWake !== undefined && defaultWake !== null
                    && defaultWake !== Push.WAKE_KIND_SILENT && defaultWake !== Push.WAKE_KIND_ALERT)
                return {ok: false, code: 400, message: "default_wake must be 'silent' or 'alert'"};
            auth.realms[body.realm] = auth.realms[body.realm] || {};
            var pushCfg = {};
            if (defaultWake === Push.WAKE_KIND_ALERT)
                pushCfg.default_wake = Push.WAKE_KIND_ALERT;
            if (body.alert && typeof body.alert === 'object' && !Array.isArray(body.alert)) {
                var normalized = Push.normalizeWakeAlert(body.alert, body.realm);
                pushCfg.alert = {
                    title: normalized.title, body: normalized.body,
                    collapse_id: normalized.collapse_id, thread_id: normalized.thread_id,
                    extra: normalized.extra
                };
            }
            if (Object.keys(pushCfg).length)
                auth.realms[body.realm].push = pushCfg;
            else
                delete auth.realms[body.realm].push;
        }
        else if (command === 'set_realm_lifetime') {
            // Convert between the two realm forms: {ephemeral: false} makes a
            // disposable realm permanent; {ephemeral: true, ttl} (or a bare
            // ttl, which extends/resets the expiry) makes it disposable.
            if (!body.realm)
                return {ok: false, code: 400, message: 'realm is required'};
            if (body.realm === DEFAULT_REALM || body.realm === REALM_ALL)
                return {ok: false, code: 400, message: 'cannot change the lifetime of the "' + body.realm + '" realm'};
            if (!auth.realms[body.realm])
                return {ok: false, code: 404, message: 'realm not found'};
            var flagGiven = body.ephemeral !== undefined || body.temporary !== undefined;
            var wantEphemeral = flagGiven ? wantsEphemeralRealm(body) : true;
            if (!wantEphemeral) {
                delete auth.realms[body.realm].ephemeral;
                delete auth.realms[body.realm].temporary;
                delete auth.realms[body.realm].expires_at;
            }
            else {
                var lifetimeTtlMs = body.ttl !== undefined
                    ? parseRealmTtlMs(body.ttl)
                    : getEphemeralRealmDefaultTtlMs();
                if (!lifetimeTtlMs)
                    return {ok: false, code: 400, message: 'invalid ttl — use e.g. 300, "30m", "2h", "7d"'};
                delete auth.realms[body.realm].temporary;
                auth.realms[body.realm].ephemeral = true;
                auth.realms[body.realm].expires_at = Date.now() + lifetimeTtlMs;
            }
        }
        else if (command === 'add_management_token') {
            if (!body.token || typeof body.token !== 'string')
                return {ok: false, code: 400, message: 'token is required'};
            if (!body.realm_prefix || typeof body.realm_prefix !== 'string')
                return {ok: false, code: 400, message: 'realm_prefix is required'};
            auth.management_tokens = auth.management_tokens || auth.managementTokens || [];
            delete auth.managementTokens;
            normalizeManagementTokens(auth);
            // Stored as token_hash only — the raw bearer is never kept.
            var newTokenHash = hashToken(body.token);
            var mgmtExists = auth.management_tokens.some(function (entry) {
                return entry && entry.token_hash === newTokenHash;
            });
            if (mgmtExists)
                return {ok: false, code: 409, message: 'management token already exists'};
            var managementEntry = {
                token_hash: newTokenHash,
                realm_prefix: body.realm_prefix
            };
            if (body.ephemeral_only || body.ephemeralOnly)
                managementEntry.ephemeral_only = true;
            if (body.max_ttl || body.maxTtl) {
                if (!parseRealmTtlMs(body.max_ttl || body.maxTtl))
                    return {ok: false, code: 400, message: 'invalid max_ttl — use e.g. 300, "30m", "2h", "7d"'};
                managementEntry.max_ttl = body.max_ttl || body.maxTtl;
            }
            auth.management_tokens.push(managementEntry);
        }
        else if (command === 'revoke_management_token') {
            if (!body.token_hash)
                return {ok: false, code: 400, message: 'token_hash is required'};
            normalizeManagementTokens(auth);
            var mgmtTokens = auth.management_tokens || auth.managementTokens || [];
            var mgmtBefore = mgmtTokens.length;
            mgmtTokens = mgmtTokens.filter(function (entry) {
                return !(entry && entry.token_hash === body.token_hash);
            });
            if (mgmtTokens.length === mgmtBefore)
                return {ok: false, code: 404, message: 'management token not found'};
            auth.management_tokens = mgmtTokens;
            delete auth.managementTokens;
        }
        else if (command === 'set_external_auth') {
            if (body.auth_url) {
                try {
                    new URL(String(body.auth_url));
                }
                catch (err) {
                    return {ok: false, code: 400, message: 'auth_url must be a valid URL'};
                }
            }
            if (body.realm && body.realm_prefix)
                return {ok: false, code: 400, message: 'pass either realm or realm_prefix, not both'};
            if (body.auth_url && body.jwks_url)
                return {ok: false, code: 400, message: 'pass either auth_url or jwks_url, not both'};
            if (body.jwks_url) {
                // Offline jwks validators are prefix-scoped only.
                if (!body.realm_prefix)
                    return {ok: false, code: 400, message: 'jwks_url requires realm_prefix scope'};
                var jwksParsed;
                try {
                    jwksParsed = new URL(String(body.jwks_url));
                }
                catch (err) {
                    return {ok: false, code: 400, message: 'jwks_url must be a valid URL'};
                }
                if (jwksParsed.protocol !== 'https:'
                        && !(jwksParsed.protocol === 'http:' && Jwks.isLoopbackHost(jwksParsed.hostname)))
                    return {ok: false, code: 400, message: 'jwks_url must use https (http allowed for loopback only)'};
                if (!body.iss || typeof body.iss !== 'string')
                    return {ok: false, code: 400, message: 'iss is required with jwks_url'};
                if (!body.aud || typeof body.aud !== 'string')
                    return {ok: false, code: 400, message: 'aud is required with jwks_url'};
            }

            // Scoped to one realm: the validator lives on the realm config and
            // can only authorize tokens into that realm.
            if (body.realm) {
                if (!auth.realms[body.realm])
                    return {ok: false, code: 404, message: 'realm not found'};
                var realmAuthConfig = auth.realms[body.realm];
                if (body.auth_url)
                    realmAuthConfig.auth_url = String(body.auth_url);
                else
                    delete realmAuthConfig.auth_url;
                // Omitted secret keeps the current one; empty string clears it.
                if (body.auth_secret !== undefined && body.auth_secret !== null) {
                    if (body.auth_secret)
                        realmAuthConfig.auth_secret = String(body.auth_secret);
                    else
                        delete realmAuthConfig.auth_secret;
                }
                if (!realmAuthConfig.auth_url)
                    delete realmAuthConfig.auth_secret;
            }
            // Scoped to a realm prefix: one validator entry per prefix, only
            // able to authorize tokens into realms under that prefix. Either
            // a live callback (auth_url) or an offline jwks entry (jwks_url +
            // iss + aud); an empty url clears the prefix's entry.
            else if (body.realm_prefix) {
                var prefix = String(body.realm_prefix);
                var validators = (auth.external_validators || auth.externalValidators || [])
                    .filter(function (entry) {
                        return entry && entry.realm_prefix !== prefix;
                    });
                if (body.jwks_url) {
                    validators.push({
                        realm_prefix: prefix,
                        jwks_url: String(body.jwks_url),
                        iss: String(body.iss),
                        aud: String(body.aud)
                    });
                }
                else if (body.auth_url) {
                    var validatorEntry = {realm_prefix: prefix, auth_url: String(body.auth_url)};
                    // Omitted secret keeps the previous entry's secret.
                    var previous = (auth.external_validators || auth.externalValidators || [])
                        .filter(function (entry) { return entry && entry.realm_prefix === prefix; })[0];
                    if (body.auth_secret !== undefined && body.auth_secret !== null) {
                        if (body.auth_secret)
                            validatorEntry.auth_secret = String(body.auth_secret);
                    }
                    else if (previous && previous.auth_secret)
                        validatorEntry.auth_secret = previous.auth_secret;
                    validators.push(validatorEntry);
                }
                auth.external_validators = validators;
                delete auth.externalValidators;
            }
            // Global fallback (original behavior).
            else {
                if (body.auth_url)
                    auth.auth_url = String(body.auth_url);
                else
                    delete auth.auth_url;
                // Omitted secret keeps the current one (managers can't read it
                // back); an explicit empty string clears it.
                if (body.auth_secret !== undefined && body.auth_secret !== null) {
                    if (body.auth_secret)
                        auth.auth_secret = String(body.auth_secret);
                    else
                        delete auth.auth_secret;
                }
            }
        }
        else if (command === 'revoke_token') {
            var revoked = revokeAuthTokens(auth, body);
            if (!revoked.ok)
                return revoked;
            body._revoked = revoked.revoked;
        }
        else {
            return {ok: false, code: 400, message: 'unknown management command'};
        }

        var nextSettings = clone(server.settings.get());
        nextSettings.auth = auth;
        server.settings.replace(nextSettings);
        persistSettings();
        var result = {ok: true, settings: publicManagementSettings()};
        if (body._revoked)
            result.revoked = body._revoked;
        if (body._removed_tokens !== undefined)
            result.removed_tokens = body._removed_tokens;
        if (body._disconnected_sockets !== undefined)
            result.disconnected_sockets = body._disconnected_sockets;
        return result;
    };

    var nextPendingAuthorizationRequest = function (filter) {
        filter = filter || {};
        for (var i = 0; i < authorizationRequests.length; i++) {
            var request = authorizationRequests[i];
            if (request.status !== 'pending')
                continue;
            if (filter.realm && request.realm !== filter.realm)
                continue;
            return request;
        }
        return null;
    };

    var authorizationClientKey = function (realm, clientId) {
        return String(realm) + '\n' + String(clientId);
    };

    var saveLatestAuthorizationRequest = function (request) {
        var key = authorizationClientKey(request.realm, request.client_id);
        var previous = authorizationRequestClientMap[key];
        if (previous && previous.status === 'pending') {
            previous.status = 'superseded';
            previous.superseded_at = request.created_at;
            delete authorizationRequestMap[previous.request_id];
        }

        authorizationRequestClientMap[key] = request;
        authorizationRequests.push(request);
        authorizationRequestMap[request.request_id] = request;
    };

    var getRealm = function (realmId) {
        realmId = realmId || DEFAULT_REALM;
        // 'keys': the optional E2EE public-key directory for this realm — see
        // E2EE.md. identity -> [{key_id, alg, public_key, updated_at}, ...].
        // 'prekeys': the optional Signal prekey directory (secure-chat) —
        // identity -> {identity_key, signed_prekey, signed_prekey_sig,
        // registration_id, device_id, one_time: [...]}. In-memory / single-node.
        // 'deviceLists': multi-device — account -> {seq, record, sig}, the
        // phone-signed device list (secure-chat spec 2026-11-16 §Device list).
        realms[realmId] = realms[realmId] || {producers: {}, consumers: {}, subscriptions: {}, keys: {}, prekeys: {}, sealedUak: {}, deviceLists: {}};
        return realms[realmId];
    };

    // ── Multi-device helpers (secure-chat spec 2026-11-16, Phase 1) ──────────
    // Device 1 is the phone and keeps the bare account name; linked devices
    // 2..5 use `<account>.<N>` as their consumer name AND as their key in the
    // prekey directory, so bundles, durable rows, stats and eviction need no
    // schema change — a device is just another named identity of the account.
    var DEVICE_MAX = 5;
    var DEVLIST_PREFIX = 'tyo-devlist-v1\n';
    // Proof-of-possession at linked-device registration (1.12.0). The token is
    // per ACCOUNT (or anonymous), so the thing that binds `<account>.N` to its
    // owner is the shared identity key: DEVICE_CHALLENGE hands out a nonce, and
    // the registering frame carries device_proof {nonce, sig} with
    // sig = XEdDSA(identity key, DEVREG_PREFIX || account || "\n" || N || "\n" || nonce).
    var MultiDevice = require('./multi-device');
    var DEVICE_CHALLENGE_TTL_MS = 60000;
    var deviceNameParts = function (name) {
        var m = /^(.+)\.([2-9])$/.exec(String(name || ''));
        if (m && Number(m[2]) <= DEVICE_MAX) return {account: m[1], device: Number(m[2])};
        return {account: String(name || ''), device: 1};
    };
    var directoryKeyFor = function (account, device) {
        return device === 1 ? account : account + '.' + device;
    };
    var canonicalJson = function (v) {
        if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
        if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canonicalJson(v[k]); }).join(',') + '}';
        return JSON.stringify(v);
    };
    // Validate a device-list wire form {record, sig} against the account's
    // device-1 identity key (XEdDSA over DEVLIST_PREFIX || record). Returns
    // {ok:true, account, seq, parsed} or {ok:false, code, message}.
    var verifyDeviceList = function (realm, wire) {
        if (!wire || typeof wire.record !== 'string' || typeof wire.sig !== 'string')
            return {ok: false, code: 400, message: 'record (canonical JSON string) and sig (base64) are required'};
        if (wire.record.length > 8192 || wire.sig.length > 128)
            return {ok: false, code: 400, message: 'record or sig too large'};
        var parsed;
        try { parsed = JSON.parse(wire.record); } catch (e) { return {ok: false, code: 400, message: 'record is not JSON'}; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {ok: false, code: 400, message: 'record must be an object'};
        if (canonicalJson(parsed) !== wire.record)
            return {ok: false, code: 400, message: 'record is not canonical JSON (sorted keys, no whitespace)'};
        var allowed = {account: 1, devices: 1, secrets: 1, seq: 1, v: 1};
        var keys = Object.keys(parsed);
        for (var i = 0; i < keys.length; i++) if (!allowed[keys[i]]) return {ok: false, code: 400, message: 'unknown record key ' + keys[i]};
        if (parsed.v !== 1) return {ok: false, code: 400, message: 'record v must be 1'};
        if (typeof parsed.account !== 'string' || !parsed.account || parsed.account.length > 256) return {ok: false, code: 400, message: 'record.account required'};
        if (parsed.secrets !== 'phone' && parsed.secrets !== 'all') return {ok: false, code: 400, message: "record.secrets must be 'phone' or 'all'"};
        if (!Number.isInteger(parsed.seq) || parsed.seq < 1 || parsed.seq > Number.MAX_SAFE_INTEGER) return {ok: false, code: 400, message: 'record.seq must be a positive integer'};
        if (!Array.isArray(parsed.devices) || !parsed.devices.length || parsed.devices.length > DEVICE_MAX) return {ok: false, code: 400, message: 'record.devices must list 1..' + DEVICE_MAX + ' devices'};
        var last = 0;
        for (var d = 0; d < parsed.devices.length; d++) {
            var dev = parsed.devices[d];
            if (!dev || typeof dev !== 'object' || !Number.isInteger(dev.id) || dev.id < 1 || dev.id > DEVICE_MAX || dev.id <= last)
                return {ok: false, code: 400, message: 'record.devices ids must be unique, ascending, within 1..' + DEVICE_MAX};
            var dk = Object.keys(dev);
            for (var j = 0; j < dk.length; j++) if (dk[j] !== 'id' && dk[j] !== 'reg' && dk[j] !== 'label' && dk[j] !== 'added') return {ok: false, code: 400, message: 'unknown device key ' + dk[j]};
            last = dev.id;
        }
        if (parsed.devices[0].id !== 1) return {ok: false, code: 400, message: 'record.devices must include device 1'};
        var bundle = realm && realm.prekeys && realm.prekeys[parsed.account];
        if (!bundle || !bundle.identity_key) return {ok: false, code: 409, message: 'publish the device-1 prekey bundle before the device list'};
        if (!MultiDevice.verifyDeviceListSig(bundle.identity_key, wire.record, wire.sig))
            return {ok: false, code: 403, message: "signature does not verify against the account's identity key"};
        return {ok: true, account: parsed.account, seq: parsed.seq, parsed: parsed};
    };
    var deviceIdsOf = function (record) {
        try { return (JSON.parse(record).devices || []).map(function (d) { return Number(d.id); }); } catch (e) { return null; }
    };
    // Enforcement (1.11.1, Eric 2026-11-17): when the account HAS a stored device
    // list, a linked device N that is not on it is refused — at registration,
    // PREKEY_PUBLISH and SEALED_CERT_REQUEST. Accounts without a list (the old
    // single-device model) and device 1 are never refused. Returns a message or null.
    var deviceListRefusal = function (realm, account, device) {
        if (device === 1 || !realm || !realm.deviceLists) return null;
        var cur = Object.prototype.hasOwnProperty.call(realm.deviceLists, account) ? realm.deviceLists[account] : null;
        if (!cur) return null;
        var ids = cur.ids || deviceIdsOf(cur.record) || [];
        if (ids.indexOf(device) !== -1) return null;
        return "device " + device + " is not on the account's device list (seq " + cur.seq + ")";
    };

    // Live counts for the registration/subscription quotas.
    var realmSubscriptionCount = function (realm) {
        var total = 0;
        Object.keys(realm.subscriptions || {}).forEach(function (event) {
            total += Object.keys(realm.subscriptions[event] || {}).length;
        });
        return total;
    };

    var realmRegistrationCount = function (realm) {
        return Object.keys(realm.producers || {}).length
            + Object.keys(realm.consumers || {}).length;
    };

    var getSocketRealmId = function (socket) {
        return (socket.tyoAuth && socket.tyoAuth.realm) || DEFAULT_REALM;
    };

    var getSocketRealm = function (socket) {
        return getRealm(getSocketRealmId(socket));
    };

    // Live socket id for `identity` in `realm`'s registry (consumer or
    // producer meta — either can hold the live `.socket` id, see
    // setupConsumer/setupProducer), or null if offline/unknown.
    var findRecipientSocket = function (realm, identity) {
        if (!realm) return null;
        var meta = (realm.consumers && realm.consumers[identity]) || (realm.producers && realm.producers[identity]);
        return (meta && meta.socket) ? meta.socket : null;
    };

    // Fixed-window per-connection rate limiter for anonymous sealed sends
    // (SEALED_DELIVER has no registered identity to key a quota on, so the
    // budget is pinned to the live socket instead).
    var sealedSendAdmitted = function (socket) {
        var now = Date.now();
        if (!socket._sealedWindow || now - socket._sealedWindow.start >= 60000) {
            socket._sealedWindow = { start: now, count: 0 };
        }
        socket._sealedWindow.count += 1;
        return socket._sealedWindow.count <= Constants.SEALED_SENDS_PER_MIN;
    };

    // Fixed-window per-connection rate limiter for PUSH_REGISTER/PUSH_UNREGISTER
    // (defence-in-depth on top of the per-identity registry cap).
    var pushRegisterAdmitted = function (socket) {
        var now = Date.now();
        if (!socket._pushRegWindow || now - socket._pushRegWindow.start >= 60000) {
            socket._pushRegWindow = { start: now, count: 0 };
        }
        socket._pushRegWindow.count += 1;
        return socket._pushRegWindow.count <= Push.PUSH_REGISTERS_PER_MIN;
    };

    // Global auth toggle — true if auth.enabled is set in current settings.
    var isAuthEnabled = function () {
        return !!(server.settings.get('auth') && server.settings.get('auth').enabled);
    };

    // Per-realm auth requirement.  Resolution order:
    //   1. auth.realms[realmId].required  (explicit per-realm override)
    //   2. auth.enabled                   (global default)
    // Returns true when auth is required for this realm.
    // auth.unauthenticated_grace_ms — see the connection handler. Default 2 min.
    var unauthenticatedGraceMs = function () {
        var a = server.authOptions || {};
        var v = a.unauthenticated_grace_ms !== undefined ? a.unauthenticated_grace_ms : a.unauthenticatedGraceMs;
        if (v === undefined && server.options && server.options.auth)
            v = server.options.auth.unauthenticated_grace_ms !== undefined ? server.options.auth.unauthenticated_grace_ms : server.options.auth.unauthenticatedGraceMs;
        if (v === undefined || v === null) return 120 * 1000;
        v = Number(v);
        return Number.isFinite(v) && v > 0 ? v : 0;
    };
    // One warn line per client address per minute — a zombie population reconnects
    // in bursts, and the line is for attribution, not for counting.
    var graceLogAt = {};
    var logAuthGraceDisconnect = function (socket, realmWanted, graceMs) {
        var ip = handshakeIp(socket.handshake);
        var now = Date.now();
        if (graceLogAt[ip] && now - graceLogAt[ip] < 60 * 1000) return;
        graceLogAt[ip] = now;
        if (Object.keys(graceLogAt).length > 1000) graceLogAt = {};
        server.logger.warn("AUTH GRACE: disconnecting unauthenticated socket " + socket.id + " after " + Math.round(graceMs / 1000)
            + " s (realm='" + realmWanted + "', ip=" + ip + ") — further sockets from this address are not logged for 60 s");
    };

    var isAuthRequiredForRealm = function (realmId) {
        if (!isAuthEnabled()) return false;
        var auth = server.settings.get('auth') || {};
        if (realmId && auth.realms && auth.realms[realmId]) {
            var rc = auth.realms[realmId];
            if (typeof rc.required === 'boolean') return rc.required;
        }
        return true;
    };

    var normalizeRole = function (role) {
        return role || 'both';
    };

    // Roles a client may declare for itself on connection. 'manager' and
    // 'admin' are deliberately excluded — those are only granted via tokens.
    var CONNECT_ROLES = ['producer', 'consumer', 'both'];

    // MQTT-style topic matching: '+' matches exactly one level, '#' matches
    // any number of trailing levels (must be the last segment).
    var topicMatches = function (pattern, topic) {
        if (pattern === topic)
            return true;
        var p = String(pattern).split('/');
        var t = String(topic).split('/');
        for (var i = 0; i < p.length; i++) {
            if (p[i] === '#')
                return i === p.length - 1;
            if (i >= t.length)
                return false;
            if (p[i] !== '+' && p[i] !== t[i])
                return false;
        }
        return p.length === t.length;
    };

    // The realm PSK is held HASHED (realm-keys.js). A config still carrying a
    // raw key (older settings file / store row) is normalised in place on first
    // use, so correctness never waits for a migration.
    var getRealmPresharedKeyHash = function (realmId) {
        var rc = getRealmConfig(realmId);
        if (!rc)
            return null;
        RealmKeys.normalizeRealmConfig(rc);
        return rc.key_hash || null;
    };

    // Does a presented raw key open this realm? Current key first; then the
    // PREVIOUS key while its rotation grace window is open — logged, so old-key
    // use can be watched down to zero before it stops working.
    var realmKeyAccepted = function (realmId, presented) {
        var rc = getRealmConfig(realmId);
        if (!rc)
            return false;
        RealmKeys.normalizeRealmConfig(rc);
        if (RealmKeys.realmKeyMatches(presented, rc.key_hash))
            return true;
        if (rc.previous_key_hash && RealmKeys.stillValid(rc.previous_key_until)
                && RealmKeys.realmKeyMatches(presented, rc.previous_key_hash)) {
            server.logger.info("Realm '" + realmId + "': PREVIOUS pre-shared key accepted (rotation grace until "
                + rc.previous_key_until + ") — a client still holds the old key");
            return true;
        }
        return false;
    };

    // Per-realm DIRECT ROUTING: when on, a PRODUCE that carries `to` is
    // delivered, enqueued and woken ONLY for the consumer named by `to` — and
    // the HTTP-SSE history copy is not recorded for it. Off (default), `to` is
    // pass-through metadata and the message fans out to every subscriber of
    // the event, each of which sees to/from in the clear: on a chat realm that
    // is the pairing metadata sealed sender exists to hide (Hilia, 2026-11-11),
    // plus a durable copy and a push wake for every offline device. Per realm
    // because other realms use `to` with their own semantics.
    var getRealmDirectRouting = function (realmId) {
        var rc = getRealmConfig(realmId);
        return !!(rc && (rc.direct_routing || rc.directRouting));
    };

    // E2EE.md: per-realm E2EE policy — 'off' (default) | 'opportunistic' | 'required'.
    var getRealmE2eePolicy = function (realmId) {
        var rc = getRealmConfig(realmId);
        var policy = rc && rc.e2ee;
        return (policy === 'opportunistic' || policy === 'required') ? policy : 'off';
    };

    // Sealed-sender commands are gated on the realm's E2EE policy: any policy
    // other than 'off' (i.e. 'opportunistic' or 'required') enables sealed sender.
    var sealedEnabledForRealm = function (realmId) {
        return getRealmE2eePolicy(realmId) !== 'off'; // opportunistic|required enables sealed sender
    };

    // Per-realm push-wake policy. The broker cannot tell a chat message from a
    // receipt (both are ciphertext), so the SENDER says per message what a
    // queued message deserves — `wake: "alert" | "silent" | false` as a
    // top-level field on SEALED_DELIVER and in PRODUCE options. A message with
    // no hint gets the realm's default (auth.realms[<realm>].push.default_wake,
    // 'silent' unless configured), so older clients keep today's behaviour and a
    // notify-only or pub/sub realm never starts emitting alerts by accident.
    // Alert copy is REALM config, never message content:
    //   push.alert = {title, body, collapse_id, thread_id, extra}
    // The broker hardcodes no product name. The hint reveals only
    // "control vs content" to the broker — which size and timing already give away.
    var wakePolicyFor = function (realmId, hint) {
        var rc = getRealmConfig(realmId) || {};
        var pc = (rc.push && typeof rc.push === 'object') ? rc.push : {};
        var kind;
        if (hint === false || hint === 'false' || hint === 'none' || hint === 'off')
            kind = false;
        else if (hint === Push.WAKE_KIND_ALERT || hint === Push.WAKE_KIND_SILENT || hint === Push.WAKE_KIND_CALL)
            kind = hint;
        else
            kind = pc.default_wake === Push.WAKE_KIND_ALERT ? Push.WAKE_KIND_ALERT : Push.WAKE_KIND_SILENT;
        // 'call' (a call OFFER) = a PushKit push for an identity with an
        // apns-voip endpoint, an ordinary alert for everyone else. `at` dates
        // the frame so a deferred re-wake can never ring a phone late.
        return {
            kind: kind,
            alert: (kind === Push.WAKE_KIND_ALERT || kind === Push.WAKE_KIND_CALL) ? Push.normalizeWakeAlert(pc.alert, realmId) : null,
            at: Date.now()
        };
    };

    // Consumers (and 'both') need the realm pre-shared key only when the realm
    // says so.  Default: required exactly when a key is configured.
    var isKeyRequiredForRealm = function (realmId) {
        if (!isAuthEnabled()) return false;
        var rc = getRealmConfig(realmId);
        if (!rc) return false;
        if (typeof rc.require_key === 'boolean') return rc.require_key;
        if (typeof rc.requireKey === 'boolean') return rc.requireKey;
        return !!getRealmPresharedKeyHash(realmId);
    };

    // Producers (and 'both') must be accepted into the realm unless the realm
    // waives it.  Falls back to the realm's general auth requirement so realms
    // with required: false stay fully open.
    var isAcceptanceRequiredForRealm = function (realmId) {
        if (!isAuthEnabled()) return false;
        var rc = getRealmConfig(realmId);
        if (rc) {
            if (typeof rc.require_acceptance === 'boolean') return rc.require_acceptance;
            if (typeof rc.requireAcceptance === 'boolean') return rc.requireAcceptance;
        }
        return isAuthRequiredForRealm(realmId);
    };

    var roleAllows = function (role, allowed) {
        role = normalizeRole(role);
        if (role === 'admin' || role === 'manager' || role === 'both')
            return true;
        return allowed.indexOf(role) >= 0;
    };

    var sendAuthFail = function (socket, code, message) {
        socket.emit('AUTH_FAIL', {code: code, message: message});
    };

    var decodeBase64UrlJson = function (value) {
        value = value.replace(/-/g, '+').replace(/_/g, '/');
        while (value.length % 4)
            value += '=';
        return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    };

    var encodeBase64Url = function (value) {
        return Buffer.from(value).toString('base64')
            .replace(/=/g, '')
            .replace(/\+/g, '-')
            .replace(/\//g, '_');
    };

    var validateJwtToken = function (token, secret) {
        var parts = token.split('.');
        if (parts.length !== 3)
            return null;

        var header = decodeBase64UrlJson(parts[0]);
        if (header.alg !== 'HS256')
            return null;

        var expected = encodeBase64Url(
            crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest()
        );
        var expectedBuffer = Buffer.from(expected);
        var actualBuffer = Buffer.from(parts[2]);
        if (expectedBuffer.length !== actualBuffer.length || !crypto.timingSafeEqual(expectedBuffer, actualBuffer))
            return null;

        var payload = decodeBase64UrlJson(parts[1]);
        var now = Math.floor(Date.now() / 1000);
        if (payload.exp && payload.exp <= now)
            return null;
        if (payload.nbf && payload.nbf > now)
            return null;
        if (!payload.realm || !payload.role)
            return null;

        return {realm: String(payload.realm), role: String(payload.role)};
    };

    // Read the realm claim from a JWT WITHOUT verifying its signature, so the
    // per-realm signing key can be looked up before verification. Returns null
    // for anything that is not a well-formed HS256 JWT carrying a realm claim.
    // Pass `anyAlg` to peek a realm hint from non-HS256 tokens too (used ONLY
    // to select an external/jwks validator — never on the manager-key verify
    // path, which stays HS256-gated).
    var peekJwtRealm = function (token, anyAlg) {
        try {
            var parts = token.split('.');
            if (parts.length !== 3)
                return null;
            var header = decodeBase64UrlJson(parts[0]);
            if (header.alg !== 'HS256' && !anyAlg)
                return null;
            var payload = decodeBase64UrlJson(parts[1]);
            return payload && payload.realm ? String(payload.realm) : null;
        }
        catch (err) {
            return null;
        }
    };

    // Offline JWKS validator instances, one per distinct jwks entry. Keyed by
    // the entry's identifying fields so an admin change (new URL/iss/aud)
    // transparently gets a fresh instance with an empty key cache.
    var jwksValidatorInstances = {};
    var getJwksValidatorFor = function (entry) {
        var key = [
            entry.realm_prefix || '',
            entry.jwks_url || entry.jwksUrl || '',
            entry.iss || '',
            entry.aud || ''
        ].join(' ');
        if (!jwksValidatorInstances[key])
            jwksValidatorInstances[key] = Jwks.createJwksValidator(entry, {logger: server.logger});
        return jwksValidatorInstances[key];
    };

    // Pick the external validator for a token, most specific scope first:
    //   1. the realm's own auth_url            (auth.realms[r].auth_url)
    //   2. a prefix-scoped validator           (auth.external_validators[],
    //      longest matching realm_prefix wins; either a live callback
    //      {auth_url} or an offline jwks entry {jwks_url, iss, aud})
    //   3. the global auth_url                 (backwards compatible)
    // Scoped validators can only authorize tokens INTO their own realm /
    // prefix — the caller enforces `scope` on the response — so one org's
    // auth server can never mint access to another org's realm.
    var resolveExternalValidator = function (realmHint) {
        var auth = server.authOptions || {};

        if (realmHint) {
            var rc = getRealmConfig(realmHint);
            if (rc && (rc.auth_url || rc.authUrl)) {
                return {
                    kind: 'callback',
                    url: rc.auth_url || rc.authUrl,
                    secret: rc.auth_secret || rc.authSecret || auth.auth_secret,
                    scope: {realm: String(realmHint)}
                };
            }

            var validators = auth.external_validators || auth.externalValidators || [];
            var best = null;
            validators.forEach(function (entry) {
                if (!entry || !entry.realm_prefix)
                    return;
                if (!entry.auth_url && !(entry.jwks_url || entry.jwksUrl))
                    return;
                if (String(realmHint).indexOf(entry.realm_prefix) !== 0)
                    return;
                if (!best || entry.realm_prefix.length > best.realm_prefix.length)
                    best = entry;
            });
            if (best) {
                if (best.jwks_url || best.jwksUrl) {
                    return {
                        kind: 'jwks',
                        entry: best,
                        scope: {prefix: String(best.realm_prefix)}
                    };
                }
                return {
                    kind: 'callback',
                    url: best.auth_url,
                    secret: best.auth_secret || auth.auth_secret,
                    scope: {prefix: String(best.realm_prefix)}
                };
            }
        }

        if (auth.auth_url)
            return {kind: 'callback', url: auth.auth_url, secret: auth.auth_secret, scope: null};
        return null;
    };

    var validateExternalToken = function (token, validator, realm) {
        return new Promise(function (resolve, reject) {
            var parsed = new URL(validator.url);
            var payload = {token: token};
            if (realm)
                payload.realm = String(realm);
            var body = JSON.stringify(payload);
            var headers = {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body)
            };
            // Shared secret proving the request comes from this server, so the
            // validator can refuse token-probing from anyone else.
            if (validator.secret)
                headers['x-mq-auth-secret'] = validator.secret;
            var client = parsed.protocol === 'https:' ? https : http;
            var req = client.request({
                method: 'POST',
                protocol: parsed.protocol,
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                headers: headers
            }, function (res) {
                var chunks = '';
                res.setEncoding('utf8');
                res.on('data', function (chunk) { chunks += chunk; });
                res.on('end', function () {
                    if (res.statusCode < 200 || res.statusCode >= 300)
                        return resolve(null);

                    try {
                        var data = chunks ? JSON.parse(chunks) : {};
                        if (data.valid === false || data.ok === false)
                            return resolve(null);
                        if (!data.realm || !data.role)
                            return resolve(null);
                        resolve({realm: String(data.realm), role: String(data.role)});
                    }
                    catch (err) {
                        reject(err);
                    }
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });
    };

    var validateToken = function (token, desiredRealm) {
        var auth = server.authOptions || {};

        if (auth.validator && typeof auth.validator === 'function')
            return Promise.resolve(auth.validator(token));

        // Local credentials are checked first; the external auth_url (if any)
        // is only consulted for tokens nothing local recognizes. Enabling an
        // external validator therefore cannot break already-configured tokens.

        // Per-realm JWT: verify against the realm's own manager_key, looked up
        // from the token's (unverified) realm claim. This keeps realms isolated
        // — a token minted for one realm cannot be verified with another's key.
        // Falls through when the realm has no key or verification fails.
        var realmClaim = peekJwtRealm(token);
        if (realmClaim) {
            // Current key first, then the previous one while its rotation grace
            // window is open — so user tokens minted with the old key keep
            // working until the window lapses, not just until the rotation.
            var realmSecrets = getRealmManagerSecrets(realmClaim);
            for (var rsi = 0; rsi < realmSecrets.length; rsi++) {
                try {
                    var realmResult = validateJwtToken(token, realmSecrets[rsi].secret);
                    if (realmResult) {
                        if (realmSecrets[rsi].previous)
                            server.logger.info("Realm '" + realmClaim + "': JWT verified with the PREVIOUS manager key (rotation grace until "
                                + realmSecrets[rsi].until + ") — the minter has not switched yet");
                        return Promise.resolve(realmResult);
                    }
                }
                catch (err) {
                    // try the next secret, then fall through to the global secret / static tokens
                }
            }
        }

        if (auth.jwt_secret) {
            try {
                var jwtResult = validateJwtToken(token, auth.jwt_secret);
                if (jwtResult)
                    return Promise.resolve(jwtResult);
            }
            catch (err) {
                // fall through to static tokens / external auth
            }
        }

        var tokens = auth.tokens || [];
        for (var i = 0; i < tokens.length; i++) {
            if (tokens[i].token === token) {
                return Promise.resolve({
                    realm: String(tokens[i].realm || DEFAULT_REALM),
                    role: normalizeRole(tokens[i].role)
                });
            }
        }

        // External validation, scoped to the realm the client is asking for
        // (falling back to the JWT's realm claim when no realm was declared —
        // peeked from ANY alg here, so RS256 jwks tokens self-select their
        // validator; a forged claim only picks which validator runs, the
        // signature/scope checks still decide).
        var realmHint = desiredRealm || realmClaim || peekJwtRealm(token, true) || null;
        var validator = resolveExternalValidator(realmHint);
        if (validator) {
            var externalResult = validator.kind === 'jwks'
                ? getJwksValidatorFor(validator.entry).verify(token, Date.now())
                : validateExternalToken(token, validator, realmHint);
            return externalResult.then(function (result) {
                if (!result)
                    return null;
                // A scoped validator only speaks for its own realm(s): a
                // response naming any other realm is discarded.
                if (validator.scope) {
                    if (validator.scope.realm && result.realm !== validator.scope.realm)
                        return null;
                    if (validator.scope.prefix && String(result.realm).indexOf(validator.scope.prefix) !== 0)
                        return null;
                }
                return result;
            });
        }

        return Promise.resolve(null);
    };

    /**
     * 
     * @param {*} eventStr 
     * @returns 
     */
    var getEventSubscriptions = function (realmId, eventStr) {
        var realm = getRealm(realmId);
        realm.subscriptions[eventStr] = realm.subscriptions[eventStr] || {};
        return realm.subscriptions[eventStr];
    };

    /**
     * 
     * @param {*} eventStr 
     * @param {*} consumer 
     * @returns 
     */
    var getEventSubscriber = function (realmId, eventStr, consumer) {
        consumer = consumer || Constants.ANONYMOUS;
        var subscriptions = getEventSubscriptions(realmId, eventStr);

        subscriptions[consumer] = subscriptions[consumer] || {subscribeTos: new Set()};
        return subscriptions[consumer];
    };

    /**
     * @todo
     * Each event may be unqiue, deal with later
     * 
     * @param {*} producer 
     */

    var getProducerMetaInfo = function (realmId, producer) {
        producer = producer || Constants.ANONYMOUS;
        var realm = getRealm(realmId);
        realm.producers[producer] = realm.producers[producer] || {subscribers: new Set(), realm: realmId};
        return realm.producers[producer];
    };

    /**
     * 
     * @param {*} consumer 
     */

    var getConsumerMetaInfo = function (realmId, consumer) {
        consumer = consumer || Constants.ANONYMOUS;
        var realm = getRealm(realmId);
        realm.consumers[consumer] = realm.consumers[consumer] || {name: consumer, subscribeTos: new Set(), realm: realmId};
        return realm.consumers[consumer];
    };

    /**
     * 
     * @param {*} consumer 
     */

    var deleteConsumerFromSubscriptions = function (realmId, consumer) {
        var subscriptions = getRealm(realmId).subscriptions;
        for (var event in subscriptions) {
            if (subscriptions[event][consumer])
                delete subscriptions[event][consumer];
        }
    };

    /**
     * Actually we don't need to delete the subscription if the consumer lost connection, do we? 
     */

    var deleteProducerFromSubscriptions = function (realmId, producer) {
        var subscriptions = getRealm(realmId).subscriptions;
        for (var event in subscriptions) {
            for (var consumer in subscriptions[event]) {
                var subscription = getEventSubscriber(realmId, event, consumer);

                subscription.subscribeTos.forEach(function (name) {
                    if (name == producer) {
                        delete subscriptions[event][consumer];

                        var size = 0;
                        for (var key in subscriptions[event])
                            ++size;

                        if (size === 0)
                            delete subscriptions[event];
                    }
                });
            }
        }
    };

    // ── Idle registration eviction ──────────────────────────────────────────
    // Consumer/producer entries are kept after a disconnect so that a reconnect
    // keeps its subscriptions (see getConsumerMetaInfo). A high-churn broker
    // (many short-lived / anonymous names) can opt in to a periodic sweep that
    // removes entries which have stayed offline past a grace TTL, to bound the
    // mapping tables.
    //
    // OPT-IN (off by default). Eviction deletes a registration AND its routing
    // entries; a client that is merely busy (e.g. a Node process running a long
    // synchronous job) misses heartbeats, is marked offline, and — if evicted
    // mid-job — comes back with its subscriptions forgotten, which can leave it
    // permanently silent until a broker restart (the tyostocks regression).
    // It was previously on-by-default, which is why that surfaced. Enable it
    // only where transient-name growth is a real concern, via settings.json:
    //   "idle_eviction": { "enabled": true, "ttl_ms": 300000, "interval_ms": 60000 }
    // Even when enabled, entries with active subscriptions/subscribers are never
    // evicted (see hasActiveLinks below).
    var idleEvictionTimer = null;
    var ephemeralRealmTimer = null;

    var getIdleEvictionConfig = function () {
        var cfg = server.settings.get('idle_eviction')
            || server.options.idle_eviction || server.options.idleEviction || {};
        return {
            enabled:    cfg.enabled === true,                       // default: OFF (opt-in)
            ttlMs:      cfg.ttl_ms      || cfg.ttlMs      || 300000, // 5 min offline grace
            intervalMs: cfg.interval_ms || cfg.intervalMs || 60000   // sweep once a minute
        };
    };

    // Run one eviction pass. An entry is eligible only once its socket is null
    // (fully disconnected), it has been idle past the TTL, AND it has no active
    // links — no live subscriptions (consumer) and no subscribers (producer).
    //
    // The link guard is critical: eviction exists to reclaim TRANSIENT names
    // (short-lived / anonymous producers that fire and vanish), NOT live clients
    // that are merely offline for a while. A consumer that is busy — e.g. a
    // Node client running a long synchronous job (a backtest) — misses its
    // heartbeats and is marked offline, but it still holds its subscriptions and
    // WILL reconnect. Deleting it here also runs deleteConsumerFromSubscriptions,
    // wiping its routing table entries; when it reconnects the broker no longer
    // remembers what it was subscribed to, so recovery depends entirely on the
    // client re-issuing every SUBSCRIBE — and any client whose re-subscribe is
    // imperfect goes permanently silent until the broker is restarted (the
    // tyostocks wedge). Keeping subscribed/subscribed-to entries lets the normal
    // reconnect path (re-identify → broker still has subscribeTos) restore
    // delivery with no dependence on client re-subscription.
    var sweepIdleRegistrations = function () {
        var cfg = getIdleEvictionConfig();
        if (!cfg.enabled)
            return 0;

        var cutoff = Date.now() - cfg.ttlMs;
        var removed = 0;

        var hasActiveLinks = function (meta) {
            return (meta.subscribeTos && meta.subscribeTos.size > 0)
                || (meta.subscribers  && meta.subscribers.size  > 0);
        };

        var evictable = function (meta) {
            return !meta.socket && meta.online === false
                && meta.offline_at && meta.offline_at <= cutoff
                && !hasActiveLinks(meta);
        };

        Object.keys(realms).forEach(function (realmId) {
            var realm = realms[realmId];

            Object.keys(realm.consumers || {}).forEach(function (name) {
                if (evictable(realm.consumers[name])) {
                    delete realm.consumers[name];
                    deleteConsumerFromSubscriptions(realmId, name);
                    if (server._subscriptionStore) {
                        try { server._subscriptionStore.delConsumer(realmId, name); } catch (e) { /* best-effort */ }
                    }
                    removed++;
                    if (server.logger && server.logger.info)
                        server.logger.info("Idle eviction: removed offline consumer '" + name + "' from realm '" + realmId + "'");
                }
            });

            Object.keys(realm.producers || {}).forEach(function (name) {
                if (evictable(realm.producers[name])) {
                    delete realm.producers[name];
                    deleteProducerFromSubscriptions(realmId, name);
                    removed++;
                    if (server.logger && server.logger.info)
                        server.logger.info("Idle eviction: removed offline producer '" + name + "' from realm '" + realmId + "'");
                }
            });
        });

        return removed;
    };

    // (Re)start the sweep from the CURRENT config. Idempotent: safe to call
    // again after a settings hot-reload so idle_eviction.{enabled,ttl_ms,
    // interval_ms} from the settings file take effect — the initial file read is
    // async, so at start() time the config is often still the built-in default;
    // the settings 'change' handler calls this again once the file has loaded.
    var startIdleEviction = function () {
        var cfg = getIdleEvictionConfig();
        if (idleEvictionTimer) {
            clearInterval(idleEvictionTimer);
            idleEvictionTimer = null;
        }
        if (!cfg.enabled) {
            if (server.logger && server.logger.info)
                server.logger.info("Idle eviction: disabled");
            return;
        }
        idleEvictionTimer = setInterval(function () {
            try { sweepIdleRegistrations(); }
            catch (err) {
                if (server.logger && server.logger.error)
                    server.logger.error("Idle eviction sweep failed: " + (err && err.message || err));
            }
        }, cfg.intervalMs);
        if (idleEvictionTimer.unref)
            idleEvictionTimer.unref(); // never keep the process alive on our account
        if (server.logger && server.logger.info)
            server.logger.info("Idle eviction: enabled (ttl " + Math.round(cfg.ttlMs / 1000)
                + "s, sweep every " + Math.round(cfg.intervalMs / 1000)
                + "s; entries with active subscriptions/subscribers are never evicted)");
    };

    // Public: stop the sweep timer (shutdown / tests).
    this.stopIdleEviction = function () {
        if (idleEvictionTimer) {
            clearInterval(idleEvictionTimer);
            idleEvictionTimer = null;
        }
        return this;
    };

    // Public: run a single eviction pass immediately; returns the count removed.
    this.sweepIdleRegistrations = function () {
        return sweepIdleRegistrations();
    };

    // ── ephemeral-realm disposal sweep ────────────────────────────────────
    // Disposes every ephemeral realm whose expiry has lapsed, through the same
    // path as an explicit remove_realm (config + tokens + runtime state +
    // sockets + stored messages, then persisted/cluster-published). Runs once
    // a minute and once at startup, so expired realms left in a settings file
    // by a previous run are cleaned on boot. Returns the count disposed.
    var sweepEphemeralRealms = function () {
        var auth = server.authOptions || {};
        var realmConfigs = auth.realms || {};
        var now = Date.now();
        var disposed = 0;

        Object.keys(realmConfigs).forEach(function (realmId) {
            var rc = realmConfigs[realmId] || {};
            if (!isEphemeralRealmConfig(rc) || !rc.expires_at || rc.expires_at > now)
                return;
            var result = applyAuthManagementCommand({command: 'remove_realm', realm: realmId});
            if (result && result.ok) {
                disposed++;
                if (server.logger && server.logger.info)
                    server.logger.info("Ephemeral realm '" + realmId + "' expired — disposed"
                        + " (tokens removed: " + (result.removed_tokens || 0)
                        + ", sockets disconnected: " + (result.disconnected_sockets || 0) + ")");
            }
            else if (server.logger && server.logger.error)
                server.logger.error("Ephemeral realm '" + realmId + "' disposal failed: "
                    + ((result && result.message) || 'unknown error'));
        });

        return disposed;
    };

    var startEphemeralRealmSweep = function () {
        if (ephemeralRealmTimer)
            return;
        ephemeralRealmTimer = setInterval(function () {
            try { sweepEphemeralRealms(); }
            catch (err) {
                if (server.logger && server.logger.error)
                    server.logger.error("Ephemeral realm sweep failed: " + (err && err.message || err));
            }
        }, 60000);
        if (ephemeralRealmTimer.unref)
            ephemeralRealmTimer.unref(); // never keep the process alive on our account
    };

    // Public: stop the sweep timer (shutdown / tests).
    this.stopEphemeralRealmSweep = function () {
        if (ephemeralRealmTimer) {
            clearInterval(ephemeralRealmTimer);
            ephemeralRealmTimer = null;
        }
        return this;
    };

    // Public: run a single disposal pass immediately; returns the count disposed.
    this.sweepEphemeralRealms = function () {
        return sweepEphemeralRealms();
    };

    /**
     *
     * @param {*} producer
     */

    var getSubscribersByProducer = function (realmId, producer) {
        var ids = {};
        var subscriptions = getRealm(realmId).subscriptions;

        for (var key in subscriptions) {
            var event = key;
            for (var consumer in subscriptions[event]) {
                var subscription = getEventSubscriber(realmId, event, consumer);

                if (subscription.subscribeTos)
                    subscription.subscribeTos.forEach(function (name) {
                        if (name === producer) {
                            if (!ids[subscription.id]) {
                                ids[subscription.id] = {};
                                ids[subscription.id].events = new Set();
                                ids[subscription.id].name = subscription.name;
                            }
                            ids[subscription.id].events.add(event);
                        }
                    });
            }
        }

        return ids;
    };

    /**
     * 
     * @param {*} p 
     */

    this.start = function (p) {
        var self = this;

        var port = p || this.options.port || Constants.DEFAULT_PORT;
        ensureAdminToken();

        if (self.logger) {
            self.logger.log("                                        ");
            self.logger.log(" | |_ _   _  ___        _ __ ___   __ _ ");
            self.logger.log(" | __| | | |/ _ \\ _____| '_ ` _ \\ / _` |");
            self.logger.log(" | |_| |_| | (_) |_____| | | | | | (_| |");
            self.logger.log("  \\__|\\__, |\\___/      |_| |_| |_|\\__, |");
            self.logger.log("      |___/                          |_|");
            self.logger.log("                                        ");
            self.logger.log('Message server version: ' + pak.version);
            self.logger.log('Now listening on localhost:' + port);
        }

        this.create(io);

        // creating the message server
        app.listen(port);
        if (process.send && typeof process.send === 'function')
            process.send("Server started");
    };

    /**
     * Load and hot-watch a JSON settings file.
     *
     * Settings in the file are deep-merged into the current settings on every
     * change.  Auth rules (tokens, realm requirements) take effect immediately
     * for all new connections and authorization checks — no restart needed.
     *
     * Example settings file:
     * {
     *   "auth": {
     *     "enabled": true,
     *     "realms": {
     *       "acme":   { "required": true, "key": "consumer-psk", "require_acceptance": true },
     *       "public": { "required": false }
     *     },
     *     "tokens": [
     *       { "token": "secret", "realm": "acme", "role": "both" }
     *     ]
     *   }
     * }
     *
     * Send SIGHUP to the process to force a reload without a file change.
     *
     * @param {string} filePath  Path to the JSON settings file.
     * @param {object} [opts]    Options forwarded to Settings#watch().
     * @returns {Server}         this, for chaining.
     */
    this.loadSettings = function (filePath, opts) {
        var self = this;
        loadedSettingsFile = path.resolve(filePath);

        if (!fs.existsSync(loadedSettingsFile)) {
            var dir = path.dirname(loadedSettingsFile);
            if (!fs.existsSync(dir))
                fs.mkdirSync(dir, {recursive: true});

            // Seed the open 'default' realm so token-less clients — those that
            // connect without specifying a realm — can produce and consume out
            // of the box even when auth.enabled is true. Named realms stay
            // governed by auth.enabled and their own `required` flag.
            var seedAuth = this.settings.get('auth') || {};
            if (!(seedAuth.realms && seedAuth.realms[DEFAULT_REALM]))
                this.settings.merge({auth: {realms: {'default': {required: false}}}});

            fs.writeFileSync(loadedSettingsFile, JSON.stringify(this.settings.get(), null, 2) + '\n');
        }

        this.settings.on('change', function (next, prev) {
            configureAlerts(next);
            // The initial file read is asynchronous, so an `auth_store`
            // configured only in the settings file may arrive after create()
            // already ran — activate it as soon as the config shows up.
            initAuthStore();

            var prevAuth = prev.auth || {};
            var nextAuth = next.auth || {};

            // Log realm-level auth changes so operators can verify hot-reload worked.
            var prevRealms = prevAuth.realms || {};
            var nextRealms = nextAuth.realms || {};
            var allRealms  = Object.keys(Object.assign({}, prevRealms, nextRealms));

            allRealms.forEach(function (r) {
                var wasRequired = prevRealms[r] && prevRealms[r].required;
                var isRequired  = nextRealms[r] && nextRealms[r].required;
                if (wasRequired !== isRequired)
                    self.logger.log("Settings reload: realm '" + r + "' auth.required changed: " + wasRequired + " → " + isRequired);
            });

            var wasEnabled = !!prevAuth.enabled;
            var isNowEnabled = !!nextAuth.enabled;
            if (wasEnabled !== isNowEnabled)
                self.logger.log("Settings reload: auth.enabled changed: " + wasEnabled + " → " + isNowEnabled);

            var tokenCountPrev = (prevAuth.tokens || []).length;
            var tokenCountNext = (nextAuth.tokens || []).length;
            if (tokenCountPrev !== tokenCountNext)
                self.logger.log("Settings reload: auth.tokens count changed: " + tokenCountPrev + " → " + tokenCountNext);

            if (!applyingPersistenceChange && persistenceSignature(prev) !== persistenceSignature(next)) {
                try {
                    applyPersistenceSettings(next);
                    self.logger.log("Settings reload: persistence storage changed to " + (next.storage || next.store || 'memory'));
                }
                catch (err) {
                    self.logger.error("Settings reload: persistence update failed: " + err.message);
                }
            }

            ensureAdminToken();
            // Same async-first-read race as idle eviction below: start() ran
            // initCluster() before the settings file landed, so a cluster block
            // configured ONLY in the file (the documented setup) never started
            // syncing — silently (found 2026-12-01 on a two-node smoke test).
            // initCluster is idempotent: a no-op once running or when disabled.
            initCluster();
            // Re-apply idle-eviction config: the first file read is async, so
            // start() may have run with the built-in default TTL/interval before
            // the settings file landed. This also honours runtime tuning/disabling.
            startIdleEviction();
            self.logger.log("Settings hot-reloaded from " + filePath);
        });

        this.settings.on('error', function (err) {
            self.logger.error("Settings error: " + err.message);
        });

        this.settings.watch(filePath, opts);
        return this;
    };

    /**
     * Force a reload of the watched settings file (no-op if none is watched).
     * Useful for testing or triggering a reload programmatically.
     *
     * @returns {Server}
     */
    this.reloadSettings = function () {
        this.settings.reload();
        return this;
    };

     /**
      * Create the queue
      */

     this.create = function (io) {
        //
        var self = this;
        // Per-instance sealed-sender config (loaded from process.env at
        // construction, NOT once at module require time) so tests can set
        // env before each startServer(). null => sealed sender disabled.
        var sealedConfig = SealedSender.loadConfig(process.env);
        server.logger.log('Sealed sender: ' + (SealedSender.isConfigured(sealedConfig) ? 'enabled' : 'disabled (no TYO_MQ_SEALED_SERVER_* env)'));
        // Guaranteed-once sealed replay (opt-in ack mode): how long to wait
        // for the client's per-message SEALED_MESSAGE ack before leaving the
        // entry queued for the next drain. Broker-internal tunable (not a
        // protocol constant), env-overridable per instance.
        var sealedReplayAckTimeoutMs = Number(process.env.TYO_MQ_SEALED_REPLAY_ACK_TIMEOUT_MS) > 0
            ? Number(process.env.TYO_MQ_SEALED_REPLAY_ACK_TIMEOUT_MS)
            : 30000;
        // The ONLINE delivery ack (lost-ack requeue) gets its own, shorter
        // window: a live client acks in milliseconds, and the only thing the
        // timeout buys is "how late does a message to a just-killed phone
        // arrive" — 30 s was the measured cost in the field; 10 s is plenty.
        var sealedOnlineAckTimeoutMs = Number(process.env.TYO_MQ_SEALED_ONLINE_ACK_TIMEOUT_MS) > 0
            ? Number(process.env.TYO_MQ_SEALED_ONLINE_ACK_TIMEOUT_MS)
            : 10000;
        // Per-instance push-wake config (same lifecycle as sealedConfig). null
        // => push disabled (no wake ever fires). The token registry is
        // node-local, like the sealed UAK registry. Sealed durable-inbox TTL is
        // read here so it applies to sealed enqueue REGARDLESS of whether push
        // is configured (it is the durable-inbox decoupling, not a push toggle).
        var pushConfig;
        try {
            pushConfig = Push.loadConfig(process.env);
        } catch (e) {
            server.logger.error('Push wake config invalid: ' + e.message + ' — push disabled');
            pushConfig = null;
        }
        // Give each FCM/APNs transport a logger for its token-free auth-failure
        // warn (OUR creds/env are wrong; the device token is NOT pruned). A
        // broker can now carry several transports at once, so iterate the map.
        if (pushConfig && pushConfig.transports) {
            Object.keys(pushConfig.transports).forEach(function (name) {
                if (name === 'fcm' || name === 'apns')
                    pushConfig.transports[name].logger = server.logger;
            });
        }
        // Chat/sealed push-wake registry (PUSH_REGISTER). DURABLE: it was
        // in-memory only, so every restart silently dropped every registered
        // endpoint — a backgrounded phone (whose socket.io reconnect does not
        // re-send PUSH_REGISTER) stayed unpushable until the user next opened
        // the app (iOS field finding, 2026-10-15; three deploys that day each
        // switched iOS notifications off). Same pattern as the Notify registry:
        // SQLite backing tape, hydrated on boot, write-through on
        // register/unregister, pruned on `gone`. Best-effort: a store failure
        // leaves the registry in-memory, never breaking a registration.
        var pushStore = null;
        if (Push.isConfigured(pushConfig) && NotifyPushStore.isSupported()) {
            try {
                var psCfg = server.options.push_store || server.settings.get('push_store') || {};
                pushStore = new NotifyPushStore({filename: psCfg.filename || 'tyo-mq.push.sqlite'});
            } catch (e) {
                server.logger.warn('Push registry store unavailable (registrations in-memory only, lost on restart): ' + e.message);
                pushStore = null;
            }
        }
        var pushRegistry = new Push.TokenRegistry({store: pushStore});
        if (pushStore) {
            var hydratedPush = 0;
            try { hydratedPush = pushStore.all().length; } catch (e) { /* log only */ }
            server.logger.log('Push registry: durable (hydrated ' + hydratedPush + ' endpoint(s) from ' + pushStore.filename + ')');
        }
        // TYO Notify phone-push registry — topic→device, keyed (notifyRealm, topic).
        // Node-local like pushRegistry (cluster mirror is a flagged follow-up).
        // BOUNDED (this one is public): global topic cap + 30-day idle TTL so an
        // attacker cannot grow it without limit by registering random topics.
        // Durable backing store so phone-push registrations SURVIVE A RESTART
        // (an in-memory-only registry silently went dark for every device on
        // each deploy). Only touch disk when Notify is actually enabled and the
        // runtime supports node:sqlite; otherwise the registry stays in-memory
        // (harmless — it's never consulted when Notify is off).
        var notifyPushStore = null;
        if (getNotifyConfig() && NotifyPushStore.isSupported()) {
            try {
                var npsCfg = server.options.notify_store || server.settings.get('notify_store') || {};
                notifyPushStore = new NotifyPushStore({filename: npsCfg.push_filename || 'tyo-mq.notify-push.sqlite'});
            } catch (e) {
                server.logger.warn('Notify push store unavailable (in-memory only): ' + e.message);
                notifyPushStore = null;
            }
        }
        // Idle TTL for Notify push registrations. It was a fixed 30 days: a topic
        // that gets one message a month (contact-mail) had its phone pruned
        // between messages, and the next publish reached nobody until the app
        // was next opened (2026-11-23). FCM/APNs tell us when a token is dead
        // (`gone` → pruned at once); idle age is not evidence. Default is now a
        // year, `notify.registry_ttl` ("90d", "12h", ms, or 0 = never) overrides.
        var notifyCfgForTtl = server.options.notify || server.settings.get('notify') || {};
        var notifyRegistryTtlMs = Push.parseRegistryTtlMs(notifyCfgForTtl.registry_ttl, Push.NOTIFY_REGISTRY_TTL_DEFAULT_MS);
        var notifyRegistry = new Push.TokenRegistry({maxIdentities: 5000, ttlMs: notifyRegistryTtlMs, store: notifyPushStore, logger: server.logger});

        // Durable backing store for the Signal prekey directory (realm.prekeys)
        // so a published X3DH/PQXDH bundle SURVIVES A BROKER RESTART. Without it
        // the directory was node-local in-memory: a restart wiped every account's
        // bundle, and because a long-lived account only publishes at registration
        // (replenishPrekeys not yet landed), a fresh contact's PREKEY_TAKE then got
        // found:false and the accepter's first send failed with NoSession. Enabled
        // on the sealed/E2EE broker profile (where prekeys are actually used) or via
        // an explicit `prekey_store` setting; a notify-only broker never creates the
        // file. Best-effort: any store failure falls back to in-memory (harmless
        // beyond the pre-existing restart gap), never breaking a live publish/take.
        // The same store carries the sealed-sender UAK registry (SEALED_UAK_SET),
        // which had the same restart gap with a worse failure mode: every sealed
        // delivery 404'd until the client reconnected and re-set its UAK, and
        // senders fell back to the plain inbox — handing the broker the to/from
        // pair sealed sender exists to withhold.
        var prekeyStore = null;
        var prekeyStoreCfg = server.options.prekey_store || server.settings.get('prekey_store') || null;
        if ((SealedSender.isConfigured(sealedConfig) || prekeyStoreCfg) && PrekeyStore.isSupported()) {
            try {
                prekeyStore = new PrekeyStore({filename: (prekeyStoreCfg && prekeyStoreCfg.filename) || 'tyo-mq.prekeys.sqlite'});
                var hydrated = 0;
                prekeyStore.allBundles().forEach(function (row) {
                    getRealm(row.realm).prekeys[row.identity] = row.bundle;
                    hydrated++;
                });
                server.logger.log('Prekey directory: durable (hydrated ' + hydrated + ' bundle(s) from ' + prekeyStore.filename + ')');
                var hydratedUak = 0;
                prekeyStore.allSealedUaks().forEach(function (row) {
                    var r = getRealm(row.realm);
                    r.sealedUak = r.sealedUak || {};
                    r.sealedUak[row.identity] = { uak: row.rec.uak, mode: row.rec.mode };
                    hydratedUak++;
                });
                server.logger.log('Sealed UAK registry: durable (hydrated ' + hydratedUak + ' record(s) from ' + prekeyStore.filename + ')');
                var hydratedLists = 0;
                prekeyStore.allDeviceLists().forEach(function (row) {
                    getRealm(row.realm).deviceLists[row.account] = { seq: Number(row.seq), record: row.record, sig: row.sig, ids: deviceIdsOf(row.record) };
                    hydratedLists++;
                });
                if (hydratedLists) server.logger.log('Device lists: durable (hydrated ' + hydratedLists + ' account(s) from ' + prekeyStore.filename + ')');
            } catch (e) {
                server.logger.warn('Prekey store unavailable (directory in-memory only, lost on restart): ' + e.message);
                prekeyStore = null;
            }
        }
        server._prekeyStore = prekeyStore; // tests / introspection only (public key material)

        // Durable backing store for the plaintext pub/sub ROUTING TABLE so a
        // named consumer's subscriptions SURVIVE A BROKER RESTART (see
        // lib/subscription-store.js for the 2026-11-11 loss this closes: a
        // consumer that had not reconnected since the last restart did not
        // exist for routing, so a guaranteed PRODUCE to it was dropped with no
        // enqueue and no wake). On by default when the runtime has node:sqlite;
        // `subscription_store: false` disables it, `{filename}` relocates it.
        // Hydrated consumers start OFFLINE (no socket) — exactly the state an
        // offline consumer is in between disconnect and reconnect — so the
        // offline branch of deliverToSubscription (durable enqueue + wake)
        // applies to them. Best-effort: a store failure leaves the table
        // in-memory, never breaking a subscribe.
        var subscriptionStore = null;
        var subStoreCfg = server.options.subscription_store !== undefined ? server.options.subscription_store : server.settings.get('subscription_store');
        if (subStoreCfg !== false && SubscriptionStore.isSupported()) {
            try {
                subscriptionStore = new SubscriptionStore({filename: (subStoreCfg && subStoreCfg.filename) || 'tyo-mq.subscriptions.sqlite'});
                var hydratedSubs = 0;
                subscriptionStore.all().forEach(function (row) {
                    var realm = getRealm(row.realm);
                    var consumerMeta = getConsumerMetaInfo(row.realm, row.consumer);
                    consumerMeta.subscribeTos.add(row.producer);
                    var sub = getEventSubscriber(row.realm, row.event_str, row.consumer);
                    sub.name = row.consumer;
                    sub.id = consumerMeta.id;
                    sub.acked = false;
                    sub.durable = row.durable;
                    sub.consumer_id = row.consumer_id || row.consumer;
                    sub.ack_required = row.ack_required;
                    sub.ack_timeout_ms = row.ack_timeout_ms != null ? row.ack_timeout_ms : 30 * 1000;
                    sub.retry = row.retry || null;
                    sub.group = row.group || null;
                    sub.mode = row.mode === 'topic' ? 'topic' : null;
                    sub.subscribeTos.add(row.producer);
                    if (sub.mode === 'topic') {
                        realm.topicPatterns = realm.topicPatterns || {};
                        realm.topicPatterns[row.event_str] = String(row.event).toLowerCase();
                    }
                    if (row.producer !== Constants.ALL_PUBLISHERS)
                        getProducerMetaInfo(row.realm, row.producer).subscribers.add(row.consumer);
                    hydratedSubs++;
                });
                server.logger.log('Subscriptions: durable (hydrated ' + hydratedSubs + ' subscription(s) from ' + subscriptionStore.filename + ')');
            } catch (e) {
                server.logger.warn('Subscription store unavailable (routing table in-memory only, lost on restart): ' + e.message);
                subscriptionStore = null;
            }
        }
        server._subscriptionStore = subscriptionStore;

        var sealedInboxTtlSeconds = Push.sealedInboxTtlSeconds(process.env);
        server.logger.log('Push wake: ' + (Push.isConfigured(pushConfig) ? ('enabled (' + pushConfig.transportNames.join(', ') + (Push.transportFor(pushConfig, Push.TRANSPORT_APNS_VOIP) ? ' + apns-voip' : '') + ')') : 'disabled (no TYO_MQ_PUSH_TRANSPORT env)'));
        // Exposed for tests / introspection only (never carries token material off-box).
        // Tally of push-wake DECISIONS since boot — which kind the sender asked
        // for and what became of it — per recipient identity and, pair-free, per
        // sender. Exists because a client bug can make its own user sends carry
        // `wake:false` (Android's shared suppress flag, 2026-10-19) and the only
        // symptom is "messages arrive late": this makes a suppressed-wake spike
        // countable from the broker without shipping anything. Bounded.
        var WAKE_STATS_MAX_IDENTITIES = 5000;
        var wakeStatsSince = new Date().toISOString();
        var wakeStats = {};        // realm -> recipient identity -> counts
        var wakeStatsBySender = {}; // realm -> sender identity -> {total, suppressed}
        var bumpBounded = function (map, key, init) {
            var entry = map[key];
            if (!entry) {
                var keys = Object.keys(map);
                if (keys.length >= WAKE_STATS_MAX_IDENTITIES) delete map[keys[0]];
                entry = map[key] = init();
            }
            return entry;
        };
        var recordWakeDecision = function (realmId, identity, sender, kind, res) {
            try {
                var kindLabel = kind === false ? 'suppressed' : (kind === Push.WAKE_KIND_ALERT ? 'alert' : (kind === Push.WAKE_KIND_CALL ? 'call' : 'silent'));
                var outcome = (res && res.skipped) ? String(res.skipped) : 'sent';
                incMetric('tyo_mq_push_wake_total', {realm: realmId, kind: kindLabel, outcome: outcome});
                // One line per decision (1.12.8): "did the broker wake that phone?"
                // was unanswerable from the journal after the fact (held-reply
                // report, 2026-12-02). Identity only — never a token or payload.
                server.logger.log("push wake: realm='" + realmId + "' identity='" + identity + "' kind=" + kindLabel + " outcome=" + outcome +
                    (res && res.sent !== undefined ? " sent=" + res.sent : '') + (res && res.fallback ? " fallback=" + res.fallback : '') + (sender ? " from='" + String(sender).slice(0, 48) + "'" : ''));
                var now = new Date().toISOString();
                var r = wakeStats[realmId] = wakeStats[realmId] || {};
                var e = bumpBounded(r, identity, function () {
                    return {total: 0, alert: 0, call: 0, silent: 0, suppressed: 0, sent: 0, skipped: {}, last_at: null, last_suppressed_at: null};
                });
                e.total++;
                e[kindLabel]++;
                if (outcome === 'sent') e.sent++;
                else e.skipped[outcome] = (e.skipped[outcome] || 0) + 1;
                e.last_at = now;
                if (kindLabel === 'suppressed') e.last_suppressed_at = now;
                if (sender) {
                    var bs = wakeStatsBySender[realmId] = wakeStatsBySender[realmId] || {};
                    var se = bumpBounded(bs, sender, function () { return {total: 0, suppressed: 0, last_suppressed_at: null}; });
                    se.total++;
                    if (kindLabel === 'suppressed') { se.suppressed++; se.last_suppressed_at = now; }
                }
            } catch (e) { /* diagnostics must never break delivery */ }
        };
        server._push = { config: pushConfig, registry: pushRegistry, store: pushStore, sealedInboxTtlSeconds: sealedInboxTtlSeconds, wakeStats: wakeStats, wakeStatsBySender: wakeStatsBySender };
        initAuthStore();
        ensureAdminToken();
        initCluster();
        currentIo = io;
        initNamespaces();
        startIdleEviction();
        sweepEphemeralRealms();
        startEphemeralRealmSweep();

        // When attached to an external http server (not our own `app`), serve
        // the opt-in HTTP API from there too. Only our own paths are answered;
        // everything else is left to the host server's handlers.
        if (io.httpServer && io.httpServer !== app && !io.httpServer._tyoMqHttpApiAttached) {
            io.httpServer._tyoMqHttpApiAttached = true;
            io.httpServer.on('request', function (req, res) {
                if (handleNotifyRequest(req, res))
                    return;
                if (handleHttpPublishRequest(req, res))
                    return;
                if (handleHttpSubscribeRequest(req, res))
                    return;
                if (handleHttpChatTicketRequest(req, res))
                    return;
                handleHttpApiRequest(req, res);
            });
        }

        var remoteNamespace = ensureRemoteNamespace(io);

        // maintain a request table for whom is requesting what
        // 1 success, 

        // Pending chunk transfers keyed by "<socketId>:<transferId>"
        var pendingChunks = {};
        // Reassembly guards (1.12.3). Chunks are buffered in memory until the
        // last one arrives; nothing bounded that beyond the socket's lifetime,
        // and `total`/`index` were trusted. A connected client could hold the
        // broker's memory with transfers it never finishes — on brokers without
        // `limits` (mq) nothing else slows it down. Per socket: at most
        // CHUNK_MAX_TRANSFERS in flight and CHUNK_MAX_PENDING_BYTES buffered;
        // per transfer: total ≤ CHUNK_MAX_TOTAL, each part ≤ CHUNK_MAX_PART_LEN,
        // idle > CHUNK_IDLE_MS dropped; a repeated index is ignored (it used to
        // count toward completion and produce a message with holes).
        var CHUNK_MAX_TOTAL = 256;                       // × 256 KB client chunks = 64 MB message
        var CHUNK_MAX_PART_LEN = 1024 * 1024;            // client sends 256 KB; allow a different client up to 1 MB
        var CHUNK_MAX_TRANSFERS = 8;
        var CHUNK_MAX_PENDING_BYTES = 32 * 1024 * 1024;
        var CHUNK_IDLE_MS = Number(process.env.TYO_MQ_CHUNK_IDLE_MS) > 0 ? Number(process.env.TYO_MQ_CHUNK_IDLE_MS) : 60 * 1000;   // env override exists for tests
        var pendingChunkStats = {};                      // socket.id -> {count, bytes}
        function chunkStats (sid) { return pendingChunkStats[sid] || (pendingChunkStats[sid] = {count: 0, bytes: 0}); }
        function dropTransfer (key, sid) {
            var t = pendingChunks[key];
            if (!t) return;
            delete pendingChunks[key];
            var st = pendingChunkStats[sid];
            if (st) { st.count = Math.max(0, st.count - 1); st.bytes = Math.max(0, st.bytes - t.bytes); if (!st.count) delete pendingChunkStats[sid]; }
        }
        function sweepStaleTransfers (sid, now) {
            var prefix = sid + ':';
            Object.keys(pendingChunks).forEach(function (key) {
                if (key.indexOf(prefix) !== 0) return;
                var t = pendingChunks[key];
                if (now - t.updatedAt > CHUNK_IDLE_MS) {
                    server.logger.warn("PRODUCE_CHUNK: dropped stale transfer (" + t.received + "/" + t.total + " parts, idle " + Math.round((now - t.updatedAt) / 1000) + "s, socket=" + sid + ")");
                    dropTransfer(key, sid);
                }
            });
        }
        var pendingAcks = {};
        // Per-realm serialization of queue-cap checks (see enqueueDurableMessage)
        var enqueueCapChains = {};

        function parseDurationMs(value, fallbackMs) {
            if (value === undefined || value === null || value === '')
                return fallbackMs;
            if (typeof value === 'number')
                return value * 1000;
            var raw = String(value).trim();
            var match = raw.match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/i);
            if (!match)
                return fallbackMs;
            var amount = Number(match[1]);
            var unit = (match[2] || 's').toLowerCase();
            if (unit === 'ms')
                return amount;
            if (unit === 'm')
                return amount * 60 * 1000;
            return amount * 1000;
        }

        function normalizeRetryPolicy(subscription) {
            subscription = subscription || {};
            var retry = subscription.retry || {};
            var maxAttempts = retry.max_attempts || retry.maxAttempts || subscription.max_attempts || subscription.maxAttempts || 3;
            var delay = retry.delay || subscription.retry_delay || subscription.retryDelay || '5s';
            return {
                max_attempts: Math.max(1, Number(maxAttempts) || 3),
                delay_ms: parseDurationMs(delay, 5000),
                backoff: retry.backoff || subscription.backoff || 'fixed'
            };
        }

        function retryDelayMs(policy, attempt) {
            if (policy.backoff === 'exponential')
                return policy.delay_ms * Math.pow(2, Math.max(0, attempt - 1));
            return policy.delay_ms;
        }

        // ── delivery machinery ────────────────────────────────────────────
        // Realm-parameterized so it can run without an originating socket
        // (e.g. for messages relayed from another cluster node).

        function sendMessage (id, event, message, from) {
            if (!id) {
                server.logger.error("sendMessage: null socket — event: " + event
                    + (from ? ", from: " + JSON.stringify(from) : "")
                    + ", message: " + JSON.stringify(message));
                return;
            }
            server.logger.debug("sendMessage → " + id + "  event: " + event + "  message: " + JSON.stringify(message));
            server.send(id, event, message);
        }

        function sendVolatileMessage (id, event, message) {
            if (!id) {
                server.logger.error("sendVolatileMessage: null socket — event: " + event + ", message: " + JSON.stringify(message));
                return;
            }
            server.logger.debug("sendVolatileMessage → " + id + "  event: " + event + "  message: " + JSON.stringify(message));
            server.volatile(event, message, id);
        }

        function getRealmSocketIds (realmId) {
            var ids = new Set();
            var realm = getRealm(realmId);
            Object.keys(realm.producers).forEach(function (name) {
                if (realm.producers[name].socket)
                    ids.add(realm.producers[name].socket);
            });
            Object.keys(realm.consumers).forEach(function (name) {
                if (realm.consumers[name].socket)
                    ids.add(realm.consumers[name].socket);
            });
            return ids;
        }

        function broadcastVolatileMessage (realmId, event, message) {
            server.logger.debug("broadcastVolatileMessage  event: " + event + "  message: " + JSON.stringify(message));
            getRealmSocketIds(realmId).forEach(function (socketId) {
                server.volatile(event, message, socketId);
            });
        }

        function broadcastMessage (realmId, event, message) {
            server.logger.debug("broadcastMessage  event: " + event + "  message: " + JSON.stringify(message));
            getRealmSocketIds(realmId).forEach(function (socketId) {
                server.send(socketId, event, message);
            });
        }

        /**
         * Send the message for subscriber(s)' consumption.
         * Large messages are sent as ordered chunks; the subscriber
         * reassembles them before dispatching.
         */

        function sendConsumeMessage (realmId, socketId, event, message, producer, delivery) {
            incMetric('tyo_mq_messages_delivered_total', {realm: realmId, event: String(event)});
            var eventStr = eventManager.toConsumeEvent(event);
            var outgoing = message;
            if (delivery && delivery.msgId) {
                outgoing = Object.assign({}, message, {
                    msgId: delivery.msgId,
                    msg_id: delivery.msgId,
                    delivery_attempt: delivery.attempt || 1
                });
            }

            var str = JSON.stringify(outgoing);
            var chunkSize = 256 * 1024; // 256 KB — keep frames well under maxHttpBufferSize

            if (str.length <= chunkSize) {
                sendMessage(socketId, eventStr, outgoing, producer);
                return;
            }

            var total = Math.ceil(str.length / chunkSize);
            var transferId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
            for (var i = 0; i < total; i++) {
                server.send(socketId, 'CONSUME_CHUNK', {
                    transferId: transferId,
                    event:      eventStr,
                    index:      i,
                    total:      total,
                    data:       str.slice(i * chunkSize, (i + 1) * chunkSize)
                });
            }
        }

        function getMessageTtl(message) {
            if (!message)
                return undefined;
            if (message.ttl !== undefined)
                return message.ttl;
            if (message.lifespan !== undefined && message.lifespan !== -1)
                return message.lifespan;
            return undefined;
        }

        function isGuaranteedMessage(message) {
            if (!message)
                return false;
            return !!(message.guaranteed
                || message.guaranteed_delivery
                || message.guaranteedDelivery
                || message.durable
                || message.delivery === 'guaranteed'
                || message.delivery_mode === 'guaranteed');
        }

        function enqueueDurableMessage(realmId, event, message, producer, subscription, options) {
            options = options || {};
            if (!subscription || (!subscription.durable && !options.guaranteed))
                return;

            var doEnqueue = function () {
                return server.store.enqueue(realmId, event, {
                    consumer_id: subscription.consumer_id || subscription.name,
                    payload: message,
                    producer: producer,
                    ttl: options.ttl
                }).then(function (msgId) {
                    incMetric('tyo_mq_messages_queued_total', {realm: realmId});
                    return msgId;
                }).catch(function (err) {
                    server.logger.error("Durable enqueue failed: " + err.message);
                });
            };

            // Queue-depth quota — enforced when the store can report its
            // depth (memory/sqlite; a store without countQueued, or one that
            // returns null for the realm-wide form (RedisStore), is uncapped).
            // Check + enqueue are serialized per realm so a burst cannot
            // race past the cap between the async count and the insert.
            var maxQueued = limiter.enabled() ? limiter.value(realmId, 'max_queued_per_realm') : Infinity;
            if (Number.isFinite(maxQueued) && server.store && typeof server.store.countQueued === 'function') {
                var chained = (enqueueCapChains[realmId] || Promise.resolve()).then(function () {
                    return server.store.countQueued(realmId).then(function (count) {
                        // A store may return null when it cannot compute a
                        // realm-wide count (RedisStore): skip the cap check,
                        // not the enqueue.
                        if (count === null || count === undefined)
                            return doEnqueue();
                        if (count >= maxQueued) {
                            incMetric('tyo_mq_rate_limited_total', {reason: 'max_queued_per_realm'});
                            server.logger.warn("Durable enqueue dropped: realm '" + realmId + "' is at its queue cap (" + maxQueued + ")");
                            return null;
                        }
                        return doEnqueue();
                    }).catch(function (err) {
                        server.logger.error("Queue cap check failed: " + err.message);
                        return doEnqueue();
                    });
                });
                enqueueCapChains[realmId] = chained.catch(function () {});
                return chained;
            }

            return doEnqueue();
        }

        function enqueueAndDeliverReliable(realmId, event, message, producer, subscription, consumerMeta, options) {
            // The frame's wake hint rides with the entry: a consumer that looks
            // ONLINE but never ACKs (Android's cached-app freezer keeps the TCP
            // socket up) is woken from the ack-timeout path below, not only
            // from the socket-null branch at produce time (held-reply report,
            // 2026-12-02 — browser replies only left when the app was opened).
            var wakePolicy = wakePolicyFor(realmId, options && options.wake);
            return enqueueDurableMessage(realmId, event, message, producer, subscription, options).then(function (msgId) {
                if (!msgId || !consumerMeta.socket)
                    return;
                deliverDurableEntry({
                    id: msgId,
                    realm: realmId,
                    event: event,
                    consumer: subscription.consumer_id || subscription.name,
                    message: message,
                    producer: producer,
                    wakeKind: wakePolicy.kind,
                    wakeAlert: wakePolicy.alert,
                    wakeAt: wakePolicy.at
                }, subscription, consumerMeta, 1);
            });
        }

        // Wake the consumer identity behind a durable subscription whose live
        // delivery is not being ACKed. Coalesced + gone-pruned inside fireWake;
        // honours a suppressed hint (wake:false); a no-op without push config or
        // a registered endpoint. Never awaited, never allowed to break delivery.
        function wakeUnresponsiveConsumer(entry, subscription, why) {
            try {
                var kind = entry.wakeKind !== undefined ? entry.wakeKind : wakePolicyFor(entry.realm).kind;
                if (kind === false) { recordWakeDecision(entry.realm, subscription.name, entry.producer, false, {skipped: 'suppressed'}); return; }
                var alert = entry.wakeAlert !== undefined ? entry.wakeAlert : wakePolicyFor(entry.realm).alert;
                Push.fireWake(pushConfig, pushRegistry, entry.realm, subscription.name,
                    { now: Date.now(), logger: server.logger, kind: kind, alert: alert, callAt: entry.wakeAt })
                    .then(function (res) { recordWakeDecision(entry.realm, subscription.name, entry.producer, kind, res); })
                    .catch(function () { /* wake must never break delivery */ });
                server.logger.log("durable delivery to '" + subscription.name + "' in realm '" + entry.realm + "' " + why + " — wake requested");
            } catch (e) { /* never break delivery */ }
        }
        function consumerHasPushEndpoint(realmId, name) {
            try { return !!(pushRegistry && typeof pushRegistry.count === 'function' && pushRegistry.count(realmId, name) > 0); }
            catch (e) { return false; }
        }

        function deadLetterMessage(realmId, msgId, reason) {
            incMetric('tyo_mq_messages_dlq_total', {realm: realmId});
            if (server.store && typeof server.store.deadLetter === 'function') {
                return server.store.deadLetter(msgId, reason).catch(function (err) {
                    server.logger.error("DLQ move failed: " + err.message);
                });
            }

            server.logger.warn("Storage backend has no deadLetter(msgId) method; acking failed message " + msgId);
            return server.store.ack(msgId).catch(function (err) {
                server.logger.error("Fallback DLQ ack failed: " + err.message);
            });
        }

        function scheduleAckTimeout(entry, subscription, consumerMeta, attempt, policy) {
            pendingAcks[entry.id] = {
                socket: consumerMeta.socket,
                consumer_id: subscription.consumer_id,
                attempt: attempt,
                entry: entry,
                subscription: subscription,
                timer: setTimeout(function () {
                    delete pendingAcks[entry.id];
                    incMetric('tyo_mq_ack_timeout_total', {realm: entry.realm});

                    // First miss: the "online" consumer may be a frozen phone. Wake
                    // it (coalesced) so it reconnects/re-SUBSCRIBEs and drains.
                    if (attempt === 1)
                        wakeUnresponsiveConsumer(entry, subscription, 'missed its first ack');

                    if (attempt >= policy.max_attempts) {
                        // A consumer with a push endpoint is a device that may simply
                        // be frozen: HOLD the entry in its durable queue (its own ttl
                        // bounds it) instead of dead-lettering, so the re-SUBSCRIBE
                        // after the wake replays it. Consumers without one keep the
                        // dead-letter contract.
                        if (consumerHasPushEndpoint(entry.realm, subscription.name)) {
                            incMetric('tyo_mq_ack_timeout_held_total', {realm: entry.realm});
                            server.logger.warn("durable entry " + entry.id + " for '" + subscription.name + "' held after " + attempt + " unacked attempt(s) — consumer has a push endpoint, will replay on re-SUBSCRIBE");
                            return;
                        }
                        deadLetterMessage(entry.realm, entry.id, 'ack timeout after ' + attempt + ' attempt(s)');
                        return;
                    }

                    setTimeout(function () {
                        if (!consumerMeta.socket)
                            return;
                        deliverDurableEntry(entry, subscription, consumerMeta, attempt + 1);
                    }, retryDelayMs(policy, attempt)).unref();
                }, subscription.ack_timeout_ms || 30 * 1000)
            };
            pendingAcks[entry.id].timer.unref();
        }

        function deliverDurableEntry(entry, subscription, consumerMeta, attempt) {
            if (!entry || !subscription || !consumerMeta || !consumerMeta.socket)
                return;

            if (pendingAcks[entry.id])
                clearTimeout(pendingAcks[entry.id].timer);

            var policy = normalizeRetryPolicy(subscription);
            sendConsumeMessage(entry.realm, consumerMeta.socket, entry.event, entry.message, entry.producer, {
                msgId: entry.id,
                attempt: attempt
            });
            scheduleAckTimeout(entry, subscription, consumerMeta, attempt, policy);
        }

        function replayDurableMessages(realmId, event, subscription, consumerMeta) {
            if (!subscription || !consumerMeta || !consumerMeta.socket)
                return;

            var consumerId = subscription.consumer_id || consumerMeta.id || consumerMeta.name;
            server.store.dequeue(realmId, event, consumerId).then(function (messages) {
                // Logged even when empty (1.12.10): "did the woken app come back for
                // its held frames, and were there any?" was unanswerable from the
                // journal in the 2026-12-07 held-reply repro.
                server.logger.log("durable replay: " + messages.length + " entr" + (messages.length === 1 ? "y" : "ies") + " → '" + (subscription.name || consumerId) + "' event='" + String(event).slice(0, 80) + "' in realm '" + realmId + "'" + (subscription.ack_required ? " (ack required)" : ""));
                messages.forEach(function (entry) {
                    if (!consumerMeta.socket)
                        return;

                    if (subscription.ack_required)
                        deliverDurableEntry(entry, subscription, consumerMeta, 1);
                    else {
                        // Backward compatibility: lower-version clients do
                        // not send ACK, so legacy durable replay keeps the
                        // Phase 2 immediate storage ack behavior.
                        sendConsumeMessage(realmId, consumerMeta.socket, entry.event, entry.message, entry.producer);
                        server.store.ack(entry.id).catch(function (err) {
                            server.logger.error("Durable ack failed: " + err.message);
                        });
                    }
                });
                // End-of-replay marker (1.12.14): tells a push-woken client
                // exactly how many held entries this subscribe replayed, so it
                // can wait for N handled entries instead of guessing a window.
                // Emitted AFTER the frames, on the same socket (ordered).
                if (consumerMeta.socket)
                    server.send(consumerMeta.socket, 'DURABLE_REPLAY', {event: String(event), count: messages.length});
            }).catch(function (err) {
                server.logger.error("Durable replay failed: " + err.message);
            });
        }

        function broadcastConsumeMessage (realmId, event, message, producer, options) {
            options = options || {};
            var eventStr = eventManager.toConsumeEvent(event);
            var msgObj = {event:event, message:message, from:producer};
            if (options.enc) msgObj.enc = options.enc;
            if (options.to) msgObj.to = options.to;
            if (options.contentType) msgObj.content_type = options.contentType;
            var eventAll = eventManager.toConsumeEventAll(producer);

            broadcastVolatileMessage(realmId, eventAll, msgObj);
            broadcastMessage(realmId, eventStr, msgObj);

            // Also emit the subscription-shaped consume events so library
            // subscribers (which listen on producer-prefixed names)
            // receive realm broadcasts.
            var consumeSpecific = eventManager.toConsumeEvent(eventManager.toConsumerEvent(event, producer));
            var consumeAnyProducer = eventManager.toConsumeEvent(eventManager.toConsumerEvent(event, Constants.ALL_PUBLISHERS));
            var consumeAllFromProducer = eventManager.toConsumeEvent(eventManager.toConsumerEventAll(producer));
            getRealmSocketIds(realmId).forEach(function (socketId) {
                server.send(socketId, consumeSpecific, msgObj);
                server.send(socketId, consumeAnyProducer, msgObj);
                server.send(socketId, consumeAllFromProducer, msgObj);
            });
        }

        /**
         * Broadcast to every member of a consumer group in the realm —
         * one copy per member (unlike normal group delivery, which load
         * balances to a single member).
         */

        function broadcastToGroup (realmId, event, message, producer, group, options) {
            options = options || {};
            var msgObj = {event: event, message: message, from: producer};
            if (options.enc) msgObj.enc = options.enc;
            if (options.to) msgObj.to = options.to;
            if (options.contentType) msgObj.content_type = options.contentType;
            var realm = getRealm(realmId);
            var delivered = {};

            for (var eventStr in realm.subscriptions) {
                var subscriptions = realm.subscriptions[eventStr];
                for (var consumer in subscriptions) {
                    var subscription = subscriptions[consumer];
                    if (subscription.group !== group || delivered[subscription.name])
                        continue;

                    var consumerMeta = getConsumerMetaInfo(realmId, subscription.name);
                    if (!consumerMeta.socket)
                        continue;

                    delivered[subscription.name] = true;
                    sendConsumeMessage(realmId, consumerMeta.socket, eventStr, msgObj, producer);
                }
            }
        }

        function deliverToSubscription (realmId, eventStr, msgObj, producer, subscription, consumerMeta, options) {
            if (consumerMeta.socket) {
                if (subscription.ack_required)
                    enqueueAndDeliverReliable(realmId, eventStr, msgObj, producer, subscription, consumerMeta, options);
                else
                    sendConsumeMessage(realmId, consumerMeta.socket, eventStr, msgObj, producer);
            }
            else {
                // Offline consumer: durably store-and-forward. enqueueDurableMessage
                // is a no-op (returns undefined) unless the subscription is durable
                // OR the message is guaranteed — a plain fire-and-forget to an
                // offline consumer is simply dropped and MUST NOT wake.
                var durableEnqueue = enqueueDurableMessage(realmId, eventStr, msgObj, producer, subscription, options);

                // Feature B: fire a best-effort, async, CONTENTLESS push wake for the
                // OFFLINE consumer — but ONLY once the message was actually durably
                // queued (a truthy msgId; a cap-drop / early-return yields none). This
                // mirrors the sealed-offline wake (see SEALED_DELIVER) on the plain
                // pub/sub path. Keyed by the consumer NAME (subscription.name): that
                // is the same identity string the client registers under both CONSUMER
                // (added to socket._tyoIdentities) and PUSH_REGISTER, so it matches the
                // push registry's (realm, identity) key. Coalesced + gone-pruned inside
                // Push.fireWake; a no-op unless push is configured AND the identity has
                // a registered endpoint. Never awaited and never allowed to block or
                // break the enqueue/ack/durable path.
                if (durableEnqueue && typeof durableEnqueue.then === 'function') {
                    // The producer's per-message hint (options.wake) decides the
                    // KIND of wake; the realm default covers hint-less messages.
                    var wakePolicy = wakePolicyFor(realmId, options && options.wake);
                    durableEnqueue.then(function (msgId) {
                        if (!msgId)
                            return;
                        try {
                            Push.fireWake(pushConfig, pushRegistry, realmId, subscription.name,
                                { now: Date.now(), logger: server.logger, kind: wakePolicy.kind, alert: wakePolicy.alert, callAt: wakePolicy.at })
                                .then(function (res) { recordWakeDecision(realmId, subscription.name, producer, wakePolicy.kind, res); })
                                .catch(function () { /* wake must never break delivery */ });
                        } catch (e) { /* wake must never break delivery */ }
                    }).catch(function () { /* wake must never break delivery */ });
                }
            }
        }

        function generateMessage (realmId, event, message, producer, options) {
            producer = producer || Constants.ANONYMOUS;
            options = options || {};

            var msgObj = {event:event, message:message, from:producer};
            // Preserve end-to-end encryption metadata + direct-addressing so the
            // consumer can open the payload (the broker never inspects it).
            if (options.enc) msgObj.enc = options.enc;
            if (options.to) msgObj.to = options.to;
            if (options.contentType) msgObj.content_type = options.contentType;

            let subscriptionEvent = eventManager.toConsumerEvent(event, producer);
            let subscriptionEventAll = eventManager.toConsumerEventAll(producer);
            let subscriptionEventAnyProducer = eventManager.toConsumerEvent(event, Constants.ALL_PUBLISHERS);

            var targetRealmIds = [realmId];
            if (realmId !== REALM_ALL && realms[REALM_ALL])
                targetRealmIds.push(REALM_ALL);

            // Direct routing (per realm): a `to` names the ONLY consumer this
            // message may reach. Group selection does not apply to a direct
            // message — the addressee is explicit.
            var directTo = (options.to && getRealmDirectRouting(realmId)) ? String(options.to) : null;

            // Subscriptions in a consumer group are collected first: each
            // message goes to exactly one member (round-robin).  Ungrouped
            // subscriptions are delivered immediately, exactly as before.
            var groupBuckets = {};

            var dispatch = function (targetRealmId, eventStr, subscription, consumerMeta) {
                if (directTo && subscription.name !== directTo)
                    return;
                if (subscription.group && !directTo) {
                    // Relayed messages never join group selection: the origin
                    // node already picked a member among its own.
                    if (options.relay)
                        return;
                    var bucketKey = targetRealmId + '\n' + subscription.group;
                    groupBuckets[bucketKey] = groupBuckets[bucketKey]
                        || {realmId: targetRealmId, group: subscription.group, members: []};
                    groupBuckets[bucketKey].members.push({
                        eventStr: eventStr,
                        subscription: subscription,
                        consumerMeta: consumerMeta
                    });
                    return;
                }
                // Relayed messages reach local live sockets only — durable
                // enqueueing happened once, on the origin node.
                if (options.relay && !consumerMeta.socket)
                    return;
                deliverToSubscription(targetRealmId, eventStr, msgObj, producer, subscription, consumerMeta, options);
            };

            targetRealmIds.forEach(function (targetRealmId) {
                [subscriptionEvent, subscriptionEventAll, subscriptionEventAnyProducer].forEach(function (eventStr) {

                    var subscriptions = getEventSubscriptions(targetRealmId, eventStr);
                    for (var consumer in subscriptions) {
                        var subscription = subscriptions[consumer];
                        var consumerMeta = getConsumerMetaInfo(targetRealmId, subscription.name);

                        var ar = Array.from(consumerMeta.subscribeTos);
                        for (var i = 0; i < ar.length; ++i) {
                            var name = ar[i];
                            if (name === Constants.ALL_PUBLISHERS || name === producer) {
                                dispatch(targetRealmId, eventStr, subscription, consumerMeta);
                                break;
                            }
                        }
                    }
                });

                // Topic-mode subscriptions (opt-in): match the produced
                // event against registered MQTT-style patterns.
                var topicPatterns = getRealm(targetRealmId).topicPatterns;
                if (!topicPatterns)
                    return;
                var topicLower = String(event).toLowerCase();
                Object.keys(topicPatterns).forEach(function (eventStr) {
                    if (eventStr === subscriptionEvent || eventStr === subscriptionEventAll || eventStr === subscriptionEventAnyProducer)
                        return; // exact patterns are already handled above
                    if (!topicMatches(topicPatterns[eventStr], topicLower))
                        return;

                    var subscriptions = getEventSubscriptions(targetRealmId, eventStr);
                    for (var consumer in subscriptions) {
                        var subscription = subscriptions[consumer];
                        var consumerMeta = getConsumerMetaInfo(targetRealmId, subscription.name);
                        dispatch(targetRealmId, eventStr, subscription, consumerMeta);
                    }
                });
            });

            Object.keys(groupBuckets).forEach(function (bucketKey) {
                var bucket = groupBuckets[bucketKey];
                var realm = getRealm(bucket.realmId);
                realm.groupCounters = realm.groupCounters || {};

                var online = bucket.members.filter(function (member) {
                    return member.consumerMeta.socket;
                });
                var candidates = online.length > 0 ? online : bucket.members;
                var counter = realm.groupCounters[bucket.group] = (realm.groupCounters[bucket.group] || 0) + 1;
                var target = candidates[(counter - 1) % candidates.length];
                deliverToSubscription(bucket.realmId, target.eventStr, msgObj, producer, target.subscription, target.consumerMeta, options);
            });
        }

        // ── cluster message relay ─────────────────────────────────────────
        // The origin node delivers locally with full semantics (live, durable
        // enqueue, groups). Peers deliver relayed messages to their local live
        // subscribers only: durable enqueueing happened once on the origin
        // node, and group selection is per-node (a group's members should
        // connect to the same node).

        function handleRelayedMessage (payload) {
            if (!payload || !payload.realm || payload.event === undefined)
                return;

            // SSE fan-out on the peer node (P4b-2): a message produced on another
            // node and cluster-relayed here must also reach THIS node's live SSE
            // sinks — otherwise SSE subscribers behind the LB silently miss any
            // message that happened to ingest on a different node. Mirrors the
            // routeProducedMessage hook (shared buildSseFrame). No-op when no local
            // sink matches / feature off; never touches the socket relay path.
            deliverToSseSinks(payload.realm, payload.event,
                buildSseFrame(payload.event, payload.message, payload.producer,
                    {enc: payload.enc, to: payload.to, contentType: payload.contentType}));

            if (payload.method === 'broadcast') {
                if (payload.broadcast === 'group' && payload.group)
                    broadcastToGroup(payload.realm, payload.event, payload.message, payload.producer, payload.group, {enc: payload.enc, to: payload.to});
                else
                    broadcastConsumeMessage(payload.realm, payload.event, payload.message, payload.producer, {enc: payload.enc, to: payload.to});
                return;
            }

            generateMessage(payload.realm, payload.event, payload.message, payload.producer, {
                ttl: payload.ttl,
                guaranteed: payload.guaranteed,
                enc: payload.enc,
                to: payload.to,
                wake: payload.wake,
                relay: true
            });
        }

        function relayProducedMessage (payload) {
            if (!clusterSync)
                return;
            clusterSync.publishMessage(payload).catch(function (err) {
                relayFailures++;
                server.logger.error("Cluster message relay failed: " + (err && (err.message || err.name || err.code) || String(err)));
                alerts.send('relay-failed', {
                    title: 'cluster relay FAILING',
                    message: 'Publishing to peer nodes failed: ' + (err && (err.message || err.name || err.code) || String(err))
                        + ' (' + relayFailures + ' failures since start; cluster ' + clusterStatus() + '). '
                        + 'Consumers on other nodes are missing this node\'s messages.',
                    priority: 5, tags: 'rotating_light'
                });
            });
        }

        // ── SSE subscribe (P4b-2) — live-only per-(realm,event) sinks ───────
        // A parallel registry of live SSE responses, delivered to from the SAME
        // produced-message fan-out (routeProducedMessage) as the socket path.
        // SSE sinks are live-only (no durable catch-up, no acks — that is P4b-3)
        // and never touch the socket delivery code path. Map keys are inherently
        // prototype-pollution-safe (no property assignment on a plain object).
        //
        //   sseSinks: Map<realm, Map<event, Set<sink>>>
        var sseSinks = new Map();
        var sseCountByRealm = new Map();   // realm -> concurrent sink count
        var sseCountByIp = new Map();      // ip    -> concurrent sink count
        var sseTickets = new Map();        // ticket -> {realm, expires}

        var SSE_MAX_PER_REALM = 50;
        var SSE_MAX_PER_IP = 10;
        var SSE_KEEPALIVE_MS = 25000;
        var SSE_TICKET_TTL_MS = 60000;
        // Backpressure bound: if a slow reader lets this many bytes queue in the
        // kernel/Node write buffer without draining, drop the sink rather than
        // grow broker memory unbounded.
        var SSE_MAX_PENDING_BYTES = 1024 * 1024; // 1 MiB

        // ── SSE durable catch-up (P4b-3: Last-Event-ID / ?since resume) ──────
        // Reserved consumer key under which the HTTP surface keeps a
        // non-destructive per-(realm,event) history of GUARANTEED messages, used
        // ONLY to replay the gap for a reconnecting SSE client. It is a SEPARATE
        // durable row from any real durable-consumer copy (which is keyed by the
        // consumer's own id and ack'd by that consumer), so SSE catch-up never
        // dequeues/acks/mutates the durable-consumer path. Prototype-safe (a
        // reserved literal, never a user-supplied key). Rows are never ack'd by a
        // consumer → they age out on TTL (default 24h), which bounds growth.
        var SSE_HISTORY_CONSUMER = '__http_sse__';
        // Bounded replay: cap the count and total bytes streamed on catch-up so a
        // far-behind client cannot trigger unbounded work; truncation is signalled
        // with a comment rather than silently dropping the newest.
        var SSE_REPLAY_MAX_MESSAGES = 1000;
        var SSE_REPLAY_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB

        var mapCountInc = function (map, key) {
            map.set(key, (map.get(key) || 0) + 1);
        };
        var mapCountDec = function (map, key) {
            var n = (map.get(key) || 0) - 1;
            if (n <= 0) map.delete(key);
            else map.set(key, n);
        };

        var issueSseTicket = function (realm) {
            var ticket = crypto.randomBytes(24).toString('hex');
            sseTickets.set(ticket, {realm: realm, expires: Date.now() + SSE_TICKET_TTL_MS});
            return ticket;
        };
        // One-time + expiring. Deleting on read makes a second use fail (single-use);
        // the expiry check makes a stale-but-unused ticket fail too. Never logged.
        // NOTE: the ticket is consumed (deleted) even when the attempt is then
        // rejected (wrong-realm / at-cap) — by design. A ticket is bound to its
        // holder's own realm, so the only thing a rejected-then-burned ticket can
        // harm is the holder's own next attempt (self-DoS), never another tenant.
        var consumeSseTicket = function (ticket) {
            if (typeof ticket !== 'string' || !ticket)
                return null;
            var entry = sseTickets.get(ticket);
            if (!entry)
                return null;
            sseTickets.delete(ticket);
            if (entry.expires < Date.now())
                return null;
            return entry;
        };
        var sweepSseTickets = function () {
            var now = Date.now();
            sseTickets.forEach(function (entry, ticket) {
                if (entry.expires < now)
                    sseTickets.delete(ticket);
            });
        };
        var sseTicketSweep = setInterval(sweepSseTickets, SSE_TICKET_TTL_MS);
        if (sseTicketSweep.unref) sseTicketSweep.unref();

        var registerSseSink = function (realm, event, sink) {
            var byEvent = sseSinks.get(realm);
            if (!byEvent) { byEvent = new Map(); sseSinks.set(realm, byEvent); }
            var set = byEvent.get(event);
            if (!set) { set = new Set(); byEvent.set(event, set); }
            set.add(sink);
            mapCountInc(sseCountByRealm, realm);
            mapCountInc(sseCountByIp, sink.ip);
        };

        // Idempotent: the cap counters are decremented ONLY when the sink was
        // actually in the registry (Set membership is the source of truth). This
        // makes ordering safe — cleanup wired before registerSseSink cannot
        // decrement a counter it never incremented, and a double call (close +
        // drop) cannot double-decrement.
        var removeSseSink = function (sink) {
            sink.removed = true;
            var wasRegistered = false;
            var byEvent = sseSinks.get(sink.realm);
            if (byEvent) {
                var set = byEvent.get(sink.event);
                if (set && set.has(sink)) {
                    wasRegistered = true;
                    set.delete(sink);
                    if (set.size === 0) byEvent.delete(sink.event);
                }
                if (byEvent.size === 0) sseSinks.delete(sink.realm);
            }
            if (wasRegistered) {
                mapCountDec(sseCountByRealm, sink.realm);
                mapCountDec(sseCountByIp, sink.ip);
            }
            if (sink.keepAlive) { clearInterval(sink.keepAlive); sink.keepAlive = null; }
        };

        // Test/introspection hook: current live SSE sink count (no token material).
        server._sseSinkCount = function () {
            var n = 0;
            sseSinks.forEach(function (byEvent) {
                byEvent.forEach(function (set) { n += set.size; });
            });
            return n;
        };

        // Test/introspection hook: drive the cluster relay-delivery path directly
        // (multi-node is hard to spin up in the fixture). Lets a unit test assert a
        // relayed message reaches a locally-registered SSE sink.
        server._deliverRelayedMessage = function (payload) { handleRelayedMessage(payload); };

        // Build the SSE data frame from a produced message. Shared by the
        // routeProducedMessage hook (ingest node) and handleRelayedMessage
        // (cluster peer) so the two sites cannot drift. The shape mirrors what a
        // socket subscriber receives (event, data, producer, content_type/enc/to
        // when present), with message→data and producer named explicitly.
        var buildSseFrame = function (event, message, producer, options) {
            options = options || {};
            var frame = {event: event, data: message, producer: producer};
            if (options.enc) frame.enc = options.enc;
            if (options.to) frame.to = options.to;
            if (options.contentType) frame.content_type = options.contentType;
            return frame;
        };

        // Deliver one produced message to every live SSE sink matching
        // (realm, event). A pure addition to the fan-out: a no-op when there are
        // no sinks for the key (feature off or nobody subscribed), so the socket
        // delivery path is byte-identical. Never throws into the caller.
        var deliverToSseSinks = function (realmId, event, frame, msgId) {
            var byEvent = sseSinks.get(realmId);
            if (!byEvent)
                return;
            var set = byEvent.get(String(event));
            if (!set || set.size === 0)
                return;
            var payload;
            try { payload = JSON.stringify(frame); }
            catch (e) { return; }
            var id = msgId || ('sse-' + crypto.randomBytes(8).toString('hex'));
            // Copy first: writeSseSink may remove a sink mid-iteration.
            Array.from(set).forEach(function (sink) {
                writeSseSink(sink, id, payload);
            });
        };

        var writeSseSink = function (sink, msgId, dataJson) {
            if (sink.removed || !sink.alive)
                return;
            // During catch-up replay (P4b-3) a live message is buffered rather
            // than written, so the replay→live boundary has no gap; the buffer is
            // flushed (deduped against the replayed ids) once replay finishes.
            if (sink.replaying) {
                sink.buffer.push({id: msgId, data: dataJson});
                sink.bufferBytes += Buffer.byteLength(dataJson);
                if (sink.buffer.length > SSE_REPLAY_MAX_MESSAGES
                        || sink.bufferBytes > SSE_MAX_PENDING_BYTES)
                    dropSseSink(sink);
                return;
            }
            writeSseChunk(sink, msgId, dataJson);
        };

        // Raw SSE frame write with the backpressure bound. Used for live delivery
        // (via writeSseSink) and directly for replayed catch-up frames, which must
        // bypass the buffering the live path applies during replay.
        var writeSseChunk = function (sink, msgId, dataJson) {
            if (sink.removed || !sink.alive)
                return;
            var chunk = 'id: ' + (msgId || '') + '\nevent: message\ndata: ' + dataJson + '\n\n';
            var bytes = Buffer.byteLength(chunk);
            sink.pending += bytes;
            // Slow reader: kernel/Node buffer has grown past the bound → drop it
            // rather than let broker memory grow unbounded.
            if (sink.pending > SSE_MAX_PENDING_BYTES) {
                dropSseSink(sink);
                return;
            }
            var flushed;
            try {
                flushed = sink.res.write(chunk, function () { sink.pending -= bytes; });
            }
            catch (e) {
                dropSseSink(sink);
                return;
            }
            if (flushed === false)
                sink.backpressured = true;
        };

        var dropSseSink = function (sink) {
            if (sink.removed)
                return;
            removeSseSink(sink);
            sink.alive = false;
            try { sink.res.end(); } catch (e) { /* already gone */ }
        };

        // Core produce routing, shared by the socket PRODUCE handler and the
        // HTTP publish endpoint (P4b-1). Delivers to live subscribers, durably
        // enqueues when guaranteed, and relays across the cluster — the SAME
        // path a socket PRODUCE takes (no duplicated routing). `registerProducer`
        // (optional) ties the producer name to a live socket for onConnect
        // notifications; only the socket path passes it — HTTP publishers have no
        // socket. Returns {ok:true} or {ok:false, code, message}.
        function routeProducedMessage (realmId, obj, registerProducer) {
            var producerName = obj.from;
            var event = obj.event;
            var message = obj.message;

            // E2EE.md: a 'required' realm refuses to accept a cleartext produce.
            // Metadata-only check — the broker never inspects the payload itself.
            if (getRealmE2eePolicy(realmId) === 'required' && !obj.enc) {
                server.logger.warn("PRODUCE rejected: realm '" + realmId + "' requires E2EE and no 'enc' envelope was present (producer='" + producerName + "', event='" + event + "')");
                return {ok: false, code: -6, message: "Realm '" + realmId + "' requires end-to-end encrypted messages"};
            }

            incMetric('tyo_mq_messages_produced_total', {realm: realmId, event: String(event)});
            var ttl = getMessageTtl(obj);
            var guaranteed = isGuaranteedMessage(obj);

            var producerMeta = getProducerMetaInfo(realmId, producerName);
            if (ttl === undefined && producerMeta.default_ttl !== undefined)
                ttl = producerMeta.default_ttl;

            if (!producerMeta.socket && typeof registerProducer === 'function')
                registerProducer(producerName, obj.id);

            if (obj.method && obj.method === 'broadcast') {
                if (obj.broadcast === 'group' && obj.group)
                    broadcastToGroup(realmId, event, message, producerName, obj.group, {enc: obj.enc, to: obj.to, contentType: obj.contentType});
                else
                    broadcastConsumeMessage(realmId, event, message, producerName, {enc: obj.enc, to: obj.to, contentType: obj.contentType});
            }
            else
                // `wake` rides as a top-level message field, like `guaranteed`:
                // the producer's per-message push-wake hint (see wakePolicyFor).
                generateMessage(realmId, event, message, producerName, {ttl: ttl, guaranteed: guaranteed, enc: obj.enc, to: obj.to, contentType: obj.contentType, wake: obj.wake});

            // ── SSE fan-out hook (P4b-2) ──────────────────────────────────
            // Pure addition after the socket/durable delivery above: mirror the
            // message to any live SSE sink on (realm, event). A no-op when there
            // are no sinks, so the socket path stays byte-identical. The frame
            // shape mirrors what a socket subscriber receives (event, data,
            // producer, content_type, enc/to when present).
            //
            // A single stable delivery id is used for BOTH the live SSE frame and
            // the durable catch-up row (P4b-3) so the replay→live boundary dedup
            // can recognise the same message. The socket path already carries its
            // own id (obj.id); HTTP publishes get one generated here.
            var deliveryId = obj.id || ('m-' + crypto.randomBytes(12).toString('hex'));
            var sseFrame = buildSseFrame(event, message, producerName, {enc: obj.enc, to: obj.to, contentType: obj.contentType});
            // A direct-routed message has one addressee, and it is a socket
            // consumer — HTTP-SSE readers are not it.
            var directRouted = !!(obj.to && getRealmDirectRouting(realmId));
            if (!directRouted)
                deliverToSseSinks(realmId, event, sseFrame, deliveryId);

            // ── SSE durable catch-up record (P4b-3) ───────────────────────
            // When the HTTP surface is on, persist a non-destructive history copy
            // of GUARANTEED messages under the reserved SSE consumer so a
            // reconnecting client can replay the gap. Isolated from the real
            // durable-consumer rows; a no-op when the feature is off.
            // Not for a direct-routed message: the history copy would hand the
            // addressee-only envelope to every SSE catch-up reader.
            if (guaranteed && !directRouted)
                recordSseHistory(realmId, event, sseFrame, deliveryId, ttl);

            relayProducedMessage({
                realm: realmId,
                event: event,
                message: message,
                producer: producerName,
                ttl: ttl,
                guaranteed: guaranteed,
                wake: obj.wake,
                enc: obj.enc || null,
                to: obj.to || null,
                // Relayed so cluster peers can build a full SSE frame (P4b-2);
                // the socket relay delivery ignores it, staying byte-identical.
                contentType: obj.contentType || null,
                method: obj.method === 'broadcast' ? 'broadcast' : null,
                broadcast: obj.broadcast || null,
                group: obj.group || null
            });
            return {ok: true, id: deliveryId};
        }

        // Persist a non-destructive SSE catch-up history row (P4b-3). Reuses the
        // produced message's delivery id as the durable id AND the SSE `id:` so a
        // reconnecting client's Last-Event-ID/`?since` matches. Stores the already
        // built SSE frame as the payload so replay is a straight re-emit. Enqueues
        // under the RESERVED SSE consumer key — a separate row from any real
        // durable-consumer copy, so it never touches the durable-consumer/ack path.
        // Off (no-op) unless the HTTP surface is enabled.
        function recordSseHistory (realmId, event, frame, deliveryId, ttl) {
            if (!getHttpPublishConfig())
                return;
            if (!server.store || typeof server.store.enqueue !== 'function')
                return;
            try {
                server.store.enqueue(realmId, event, {
                    id: deliveryId,
                    consumer_id: SSE_HISTORY_CONSUMER,
                    payload: frame,
                    producer: frame && frame.producer,
                    ttl: ttl
                }).catch(function (err) {
                    server.logger.warn('SSE history enqueue failed: ' + err.message);
                });
            }
            catch (e) {
                server.logger.warn('SSE history enqueue error: ' + e.message);
            }
        }

        // ── HTTP publish endpoint — POST /pub/:realm/:event (P4b-1) ─────────
        // Authenticated, realm-scoped, feature-flagged (OFF by default). Injects
        // into routeProducedMessage — the SAME path the socket PRODUCE handler
        // uses. Returns true when it has claimed/answered the request (any /pub
        // path), false to let the rest of the HTTP surface handle it.
        function handleHttpPublishRequest (req, res) {
            var url;
            try {
                url = new URL(req.url, 'http://localhost');
            }
            catch (e) {
                return false;
            }

            var pathname = url.pathname;
            if (pathname !== '/pub' && pathname.indexOf('/pub/') !== 0)
                return false; // not ours

            // Feature flag OFF by default → the endpoint does not exist.
            if (!getHttpPublishConfig()) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
                return true;
            }

            if (req.method !== 'POST') {
                res.writeHead(405, {'content-type': 'application/json; charset=utf-8', 'allow': 'POST'});
                res.end(JSON.stringify({ok: false, code: 405, message: 'method not allowed'}));
                return true;
            }

            // Parse /pub/:realm/:event  (or /pub/:realm with ?event=). Both
            // segments are URL-decoded by the WHATWG URL parser already.
            var segments = pathname.split('/').filter(Boolean); // ['pub', realm, event?]
            var realm, event;
            if (segments.length === 3) {
                realm = segments[1];
                event = segments[2];
            }
            else if (segments.length === 2) {
                realm = segments[1];
                event = url.searchParams.get('event');
            }
            else {
                sendJson(res, 400, {ok: false, code: 400, message: 'malformed publish path'});
                return true;
            }

            if (!realm || typeof realm !== 'string' || !event || typeof event !== 'string') {
                sendJson(res, 400, {ok: false, code: 400, message: 'realm and event are required'});
                return true;
            }
            if (isUnsafePubKey(realm) || isUnsafePubKey(event)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid realm or event'});
                return true;
            }

            // Auth: Bearer required (a missing/malformed header is 401).
            var header = req.headers['authorization'] || '';
            var authMatch = header.match(/^Bearer\s+(.+)$/i);
            if (!authMatch) {
                sendJson(res, 401, {ok: false, code: 401, message: 'Bearer token required'});
                return true;
            }
            var token = authMatch[1];

            // Rate limit — reuse the existing per-IP produce limiter, keyed on the
            // X-Forwarded-For-aware client IP (never on token material).
            var ip = requestIp(req);
            if (limiter.enabled()) {
                var verdict = limiter.produceAllowed('http:' + ip, realm, 0);
                if (!verdict.ok) {
                    incMetric('tyo_mq_rate_limited_total', {reason: verdict.reason});
                    sendJson(res, 429, {ok: false, code: 429, message: 'rate limit reached', retry_after: verdict.retry_after});
                    return true;
                }
            }

            readRawBody(req, HTTP_PUBLISH_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (tooLarge) {
                    sendJson(res, 413, {ok: false, code: 413, message: 'payload too large'});
                    return;
                }
                if (bodyErr) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'error reading request body'});
                    return;
                }

                // Realm-scoped auth via the SAME validator the socket AUTHENTICATION
                // uses (local tokens + external validators). null => invalid (401);
                // a valid token naming a different realm => not scoped (403).
                validateToken(token, realm).then(function (authResult) {
                    if (!authResult || !authResult.realm || !authResult.role) {
                        sendJson(res, 401, {ok: false, code: 401, message: 'invalid token'});
                        return;
                    }
                    if (String(authResult.realm) !== realm) {
                        sendJson(res, 403, {ok: false, code: 403, message: 'token is not scoped to this realm'});
                        return;
                    }
                    // Same produce authz as the socket PRODUCE handler
                    // (onAuthorized('PRODUCE', ['producer'])).
                    if (!roleAllows(authResult.role, ['producer'])) {
                        sendJson(res, 403, {ok: false, code: 403, message: 'token is not authorized to publish'});
                        return;
                    }

                    var contentType = req.headers['content-type'] || null;
                    var text = bodyBuf ? bodyBuf.toString('utf8') : '';
                    var payload = text;
                    if (contentType && /application\/json/i.test(contentType)) {
                        try { payload = JSON.parse(text); }
                        catch (e) { payload = text; } // malformed JSON → deliver raw
                    }

                    // Synthetic, non-reversible producer id (never the raw token).
                    var producerName = 'http:' + hashToken(token).slice(0, 8);
                    var guaranteedParam = url.searchParams.get('guaranteed');
                    var groupParam = url.searchParams.get('group');
                    var broadcastParam = url.searchParams.get('broadcast');

                    var obj = {
                        from: producerName,
                        event: event,
                        message: payload,
                        guaranteed: (guaranteedParam === '1' || guaranteedParam === 'true'),
                        contentType: contentType
                    };
                    if (broadcastParam) {
                        obj.method = 'broadcast';
                        obj.broadcast = broadcastParam === 'group' ? 'group' : broadcastParam;
                    }
                    if (groupParam)
                        obj.group = groupParam;

                    var result = routeProducedMessage(realm, obj);
                    if (result && result.ok === false) {
                        var status = result.code === -6 ? 403 : 400;
                        sendJson(res, status, {ok: false, code: result.code, message: result.message});
                        return;
                    }

                    // Return the same id the message carries on the SSE stream so a
                    // subscriber can resume from it (Last-Event-ID / ?since, P4b-3).
                    var msgId = (result && result.id) || ('http-' + crypto.randomBytes(12).toString('hex'));
                    sendJson(res, 202, {ok: true, msg_id: msgId});
                }).catch(function (e) {
                    server.logger.warn('HTTP publish: token validation error: ' + e.message);
                    sendJson(res, 401, {ok: false, code: 401, message: 'authentication failed'});
                });
            });

            return true;
        }

        // Expose the publish handler to the built-in HTTP server (app) callback.
        httpPublishHandler = handleHttpPublishRequest;

        // ── secure-chat anonymous tier — verify-ticket (store→broker callback) ──
        // POST /chat/attachments/verify-ticket  { ticket, op:"upload"|"download", ref? }
        // Gated by a DEDICATED CHAT_BROKER_SERVICE_TOKEN (x-service-token, constant-
        // time). Redeems a one-shot ticket the broker issued over the sealed socket.
        // Canonical contract (pinned with store-backend 2026-10-05):
        //   200 {valid:bool} — the ONLY ticket outcome. unknown / expired / consumed
        //     / op-mismatch / ref-mismatch are indistinguishable, so a prober learns
        //     nothing; valid:true consumes the one-shot, valid:false touches nothing.
        //   401 bad/absent service token   400 malformed (missing ticket|op, or a
        //     download verify with no ref)   503 ticket store fault   404 feature
        //     unprovisioned (no token)   405 non-POST. Non-200 is reserved for faults.
        function chatServiceTokenOk (req, expected) {
            if (!expected) return false;
            var got = req.headers['x-service-token'];
            if (typeof got !== 'string' || got.length !== expected.length) return false;
            try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected)); }
            catch (e) { return false; }
        }
        function handleHttpChatTicketRequest (req, res) {
            var url;
            try { url = new URL(req.url, 'http://localhost'); }
            catch (e) { return false; }
            if (url.pathname !== '/chat/attachments/verify-ticket')
                return false; // not ours

            var cfg = getChatConfig();
            // Fail-closed: without a provisioned service token there is nothing to
            // authenticate against, so the endpoint simply does not exist.
            if (!cfg || !cfg.serviceToken) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
                return true;
            }
            if (req.method !== 'POST') {
                res.writeHead(405, {'content-type': 'application/json; charset=utf-8', 'allow': 'POST'});
                res.end(JSON.stringify({ok: false, code: 405, message: 'method not allowed'}));
                return true;
            }
            if (!chatServiceTokenOk(req, cfg.serviceToken)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            // NB: readRawBody (not readJsonBody) — a nested notify-board
            // readJsonBody(req, cb) shadows the 3-arg one across create(); read raw
            // and parse here so a malformed / oversize body is a clean 400.
            readRawBody(req, CHAT_VERIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (bodyErr || tooLarge) { sendJson(res, 400, {ok: false, code: 400, message: 'malformed body'}); return; }
                var body;
                try { body = (bodyBuf && bodyBuf.length) ? JSON.parse(bodyBuf.toString('utf8')) : {}; }
                catch (e) { sendJson(res, 400, {ok: false, code: 400, message: 'malformed body'}); return; }
                if (!body || typeof body !== 'object') { sendJson(res, 400, {ok: false, code: 400, message: 'malformed body'}); return; }
                var ticket = body.ticket;
                var op = body.op;
                if (typeof ticket !== 'string' || !ticket || (op !== 'upload' && op !== 'download')) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'ticket and op are required'});
                    return;
                }
                if (op === 'download' && (typeof body.ref !== 'string' || !body.ref)) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'ref is required for a download verify'});
                    return;
                }
                var valid;
                try {
                    valid = chatTicketStore.verify(ticket, op, op === 'download' ? body.ref : undefined, Date.now());
                }
                catch (e) {
                    sendJson(res, 503, {ok: false, code: 503, message: 'ticket store unavailable'});
                    return;
                }
                sendJson(res, 200, {valid: !!valid});
            });
            return true;
        }
        httpChatTicketHandler = handleHttpChatTicketRequest;

        // ── TYO Notify — PUBLIC ntfy-style publish (N1) ─────────────────────
        // PUT|POST /notify/{topic}  (body = message; options via ntfy headers)
        // and POST /notify (JSON body carrying {topic,message,...}). NO auth —
        // confined to the reserved notify realm, rate-limited per IP. Routes
        // through the SAME routeProducedMessage core as /pub and the socket
        // PRODUCE path, so socket + SSE subscribers receive it identically.
        // Non-durable (memory ring only). GET/subscribe + phone push land in
        // later phases. Returns true when it has claimed the request.
        function handleNotifyRequest (req, res) {
            var url;
            try { url = new URL(req.url, 'http://localhost'); }
            catch (e) { return false; }

            var pathname = url.pathname;
            if (pathname !== '/notify' && pathname.indexOf('/notify/') !== 0)
                return false; // not ours

            var cfg = getNotifyConfig();
            if (!cfg) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
                return true;
            }

            // CORS: the surface is PUBLIC and token-less (no cookies/credentials),
            // so `*` is safe and lets browser EventSource/fetch reach it cross-site.
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Vary', 'Origin');
            if (req.method === 'OPTIONS') {
                res.writeHead(204, {
                    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Title, Priority, Tags, Click, Markdown, Icon, Cache, X-Tyo-Push, X-Title, X-Priority, X-Tags, X-Click, X-Markdown',
                    'Access-Control-Max-Age': '86400'
                });
                res.end();
                return true;
            }

            var segments = pathname.split('/').filter(Boolean); // ['notify', topic?, sub?, id?]
            var topicFromPath = segments.length >= 2 ? segments[1] : null;
            var subPath = segments.length >= 3 ? segments[2] : null;
            var ip = requestIp(req);

            // ── TYO Notify Status Boards — service-token managed surface ────────
            // `/notify/{topic}/board`   GET = read compacted state, POST = create.
            // `/notify/{topic}/tokens`  POST = mint, GET = list,
            // `/notify/{topic}/tokens/{id}` DELETE = revoke. Each handler enforces
            // the x-service-token; routed here (before the GET/method branches) so
            // DELETE — otherwise a 405 on this surface — reaches token revoke.
            if (subPath === 'board')
                return handleNotifyBoard(req, res, cfg, topicFromPath, ip);
            if (subPath === 'tokens')
                return handleNotifyTokens(req, res, cfg, topicFromPath, segments[3] || null, ip);
            // `/notify/{topic}/publishers` — OWNER-minted publish tokens for third-party
            // publishers (TYO ID 2FA codes, Reach), signed with the topic's claim key.
            if (subPath === 'publishers')
                return handleNotifyPublishers(req, res, cfg, topicFromPath, segments[3] || null, ip);
            // `/notify/{topic}/verify-token` POST → verify a publish token (no publish);
            // `/notify/{topic}/push` POST|DELETE → service-token board push (un)register;
            // `/notify/directory/activity` POST → per-topic last-published-at for the store.
            if (subPath === 'verify-token')
                return handleNotifyVerifyToken(req, res, cfg, topicFromPath, ip);
            if (subPath === 'push')
                return handleNotifyBoardPush(req, res, cfg, topicFromPath, ip);
            if (topicFromPath === 'directory' && subPath === 'activity')
                return handleDirectoryActivity(req, res, ip);

            // GET → subscribe (N2): /notify/{topic}/{json|sse|raw}. A browser that
            // navigates to the bare /notify/{topic} (no format suffix) would get a
            // hanging text/event-stream tab — so when the client is a browser
            // (Accept: text/html, not an EventSource) serve a small "subscribe in
            // the app" landing page instead. EventSource sends Accept:
            // text/event-stream and API/curl clients send */*, so both fall through
            // to the stream unchanged; an explicit /sse|/json|/raw suffix always wins.
            if (req.method === 'GET') {
                if (!subPath && notifyWantsHtmlLanding(req) &&
                    Notify.isValidTopic(topicFromPath) && !isUnsafePubKey(topicFromPath) &&
                    !url.searchParams.has('since') && !url.searchParams.has('poll'))
                    return handleNotifyLanding(req, res, topicFromPath);
                return handleNotifySubscribe(req, res, url, cfg, topicFromPath, subPath, ip);
            }

            if (req.method !== 'POST' && req.method !== 'PUT') {
                res.writeHead(405, {'content-type': 'application/json; charset=utf-8', 'allow': 'GET, POST, PUT'});
                res.end(JSON.stringify({ok: false, code: 405, message: 'method not allowed'}));
                return true;
            }

            // POST/PUT sub-paths: private-topic claim (N4), phone-push
            // registration (N3).
            if (subPath === 'claim')
                return handleNotifyClaim(req, res, cfg, topicFromPath, ip);
            if (subPath === 'sse-ticket')
                return handleNotifySseTicket(req, res, cfg, topicFromPath, ip);
            if (subPath === 'register' || subPath === 'unregister')
                return handleNotifyRegister(req, res, cfg, topicFromPath, subPath, ip);
            if (subPath) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
                return true;
            }

            // Always-on per-IP publish limit (fail-closed; independent of `limits`).
            if (!notifyRateOk('pub', ip)) {
                incMetric('tyo_mq_rate_limited_total', {reason: 'notify_publish'});
                sendJson(res, 429, {ok: false, code: 429, message: 'rate limit reached', retry_after: 1});
                return true;
            }

            // Returns true if `topic` is claimed AND the request lacks a valid
            // publish token (caller should reject); false if unclaimed (no
            // gate — unchanged behaviour) or the token matches. Shared between
            // the path form (checked below, before the body is even read — a
            // fast reject) and the JSON-body form (topic isn't known until
            // AFTER the body is parsed, so it's checked again once resolved,
            // inside the readRawBody callback — see topic resolution below).
            var publishAuthRejected = function (topic) {
                var store = getNotifyStore();
                var claim = store ? store.getClaim(topic) : null;
                if (!claim) return false;
                var authHeader = req.headers['authorization'] || '';
                var authMatch = authHeader.match(/^Bearer\s+(.+)$/i);
                if (!authMatch) return true;
                var tok = authMatch[1];
                // Legacy single publish token (personal topics) …
                if (NotifyAuth.publishTokenMatches(tok, claim.publish_token_hash)) return false;
                // … or ANY per-watcher token in a board's publish-token set (N-Boards).
                if (store.publishTokenMatchesAny && store.publishTokenMatchesAny(topic, tok)) return false;
                return true;
            };

            if (topicFromPath && publishAuthRejected(topicFromPath)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'publish token required for this topic'});
                return true;
            }

            readRawBody(req, NOTIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (tooLarge) { sendJson(res, 413, {ok: false, code: 413, message: 'payload too large'}); return; }
                if (bodyErr) { sendJson(res, 400, {ok: false, code: 400, message: 'error reading request body'}); return; }

                var text = bodyBuf ? bodyBuf.toString('utf8') : '';
                var topic = topicFromPath;
                var fields = {};

                if (!topic) {
                    // JSON publish form: POST /notify {topic, message, title, ...}.
                    var parsed = null;
                    try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = null; }
                    if (!parsed || typeof parsed !== 'object') {
                        sendJson(res, 400, {ok: false, code: 400, message: 'JSON body with a topic is required'});
                        return;
                    }
                    topic = parsed.topic;
                    fields = parsed;
                }
                else {
                    // Path form: the body IS the message; options come from headers.
                    fields = {
                        message: text,
                        title: req.headers['title'] || req.headers['x-title'] || req.headers['t'],
                        priority: req.headers['priority'] || req.headers['x-priority'] || req.headers['p'],
                        tags: req.headers['tags'] || req.headers['x-tags'] || req.headers['ta'],
                        click: req.headers['click'] || req.headers['x-click'],
                        markdown: /^(1|true|yes)$/i.test(String(req.headers['markdown'] || req.headers['x-markdown'] || '')),
                        expires: req.headers['x-tyo-expires'] || req.headers['expires'],
                        sender: req.headers['x-tyo-sender'] || req.headers['sender']
                    };
                }

                if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                    return;
                }

                // The path form was already checked above (before the body was
                // even read); the JSON-body form's topic is only known now.
                if (!topicFromPath && publishAuthRejected(topic)) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'publish token required for this topic'});
                    return;
                }

                // Actions (ntfy subset) — JSON form only (the path form's
                // `fields` is header-derived and never has .actions); fail-loud
                // per spec: 400 before anything is built, rung, or routed.
                var validatedActions;
                if (fields && fields.actions !== undefined) {
                    var av = Notify.validateActions(fields.actions);
                    if (av.error) {
                        sendJson(res, 400, {ok: false, code: 400, message: 'invalid actions: ' + av.error});
                        return;
                    }
                    validatedActions = av.actions;
                }

                var pushMode = Notify.parsePush(
                    req.headers['x-tyo-push'],
                    url.searchParams.get('push') || (fields && fields.push)
                );

                // Expiry (seconds from now, or absolute unix seconds): header or
                // query on the path form, `expires` field on the JSON form.
                var expiresParsed = Notify.parseExpires(
                    url.searchParams.get('expires') || (fields && fields.expires) || req.headers['x-tyo-expires']
                );
                if (expiresParsed.error) {
                    sendJson(res, 400, {ok: false, code: 400, message: expiresParsed.error});
                    return;
                }

                // Opt-in synchronous delivery result (X-Tyo-Delivery: wait or
                // ?delivery=wait): the response waits (bounded) for the push
                // fan-out and reports what the transports said. Off by default
                // so the ntfy-shaped fast path is unchanged.
                var deliveryWait = /^(wait|1|true|yes)$/i.test(String(url.searchParams.get('delivery') || req.headers['x-tyo-delivery'] || (fields && fields.delivery) || ''));

                var msg = Notify.buildMessage({
                    topic: topic,
                    message: fields.message,
                    title: fields.title,
                    priority: fields.priority,
                    tags: fields.tags,
                    click: fields.click,
                    markdown: fields.markdown,
                    actions: validatedActions,
                    // Producer-supplied generation time (unix seconds): header on
                    // the path form, `time` field on the JSON-body form. Validated
                    // in buildMessage; falls back to receipt time when absent/bad.
                    time: (req.headers['x-tyo-time'] !== undefined)
                        ? req.headers['x-tyo-time'] : (fields && fields.time),
                    contentType: req.headers['content-type'],
                    expires: expiresParsed.expires,
                    sender: fields && fields.sender
                });

                // ── TYO Notify Status Boards — compaction hook ──────────────
                // A board is a compacted topic: keep only the LATEST message per
                // `key`. A keyed heartbeat refreshes the row and its watchdog
                // window (expires_at = now + ttl*2); a board message with NO key
                // is rejected (a board must not become an append-only log). When
                // the key was previously DOWN, the arriving beat clears it and a
                // synthetic RECOVERED card is delivered.
                var boardStore = getNotifyStore();
                var boardCfg = boardStore && boardStore.getBoard(topic);
                if (boardCfg) {
                    var Boards = require('./notify-boards');
                    var bKey = Boards.extractField(msg.tags, boardCfg.compact_key || 'key');
                    if (!bKey) {
                        sendJson(res, 400, {ok: false, code: 400, message: 'board messages require a key tag'});
                        return;
                    }
                    var bTtl = parseInt(Boards.extractField(msg.tags, 'ttl') || '0', 10) || 0;
                    var bExpires = bTtl > 0 ? Date.now() + bTtl * 2000 : 0;
                    var bLabel = Boards.extractField(msg.tags, 'label');
                    var bPrev = boardStore.getBoardState(topic).find(function (r) { return r.key === bKey; }) || {};
                    var bWasDown = !!bPrev.down;
                    boardStore.upsertBoardState(topic, bKey, {
                        msg: JSON.stringify(msg),
                        state: Boards.extractField(msg.tags, 'state'),
                        expires_at: bExpires
                    });
                    boardStore.setBoardDown(topic, bKey, 0);
                    if (bWasDown) {
                        var recoveredCard = Boards.synthRecoveredMessage(topic, bKey, bLabel);
                        routeProducedMessage(cfg.realm, {
                            from: 'notify',
                            event: topic,
                            message: recoveredCard,
                            contentType: 'application/json'
                        });
                        // Also fan out to /notify SSE subscribers: routeProducedMessage
                        // only reaches the socket /sub surface, so without this a live
                        // board's SSE viewers never see RECOVERED (only a cold GET /board
                        // reflects it). Mirrors the heartbeat's own deliverToNotifySinks.
                        deliverToNotifySinks(topic, recoveredCard);
                        // Wake registered phones with the RECOVERED clear (N3),
                        // matching the DOWN fan-out so a closed app sees the alert
                        // resolve. Best-effort; must never break the publish.
                        if (pushMode !== 'off') {
                            Push.deliverNotifyPush(pushConfig, notifyRegistry, cfg.realm, topic, recoveredCard, 'content', {logger: server.logger})
                                .catch(function () {});
                        }
                    }
                }

                // `Cache: no` → deliver live but skip the ring (ntfy semantics).
                if (String(req.headers['cache'] || '').toLowerCase() !== 'no')
                    notifyRing.append(topic, msg);

                // Route through the shared core. The full ntfy message object is
                // the payload so subscribers get title/priority/tags. Non-durable
                // (guaranteed omitted → false); never touches account storage.
                var result = routeProducedMessage(cfg.realm, {
                    from: 'notify',
                    event: topic,
                    message: msg,
                    contentType: 'application/json'
                });
                if (result && result.ok === false) {
                    sendJson(res, 400, {ok: false, code: result.code, message: result.message});
                    return;
                }

                // Fan out to this topic's TYO Notify SSE/JSON subscribers (N2).
                var sseDelivered = deliverToNotifySinks(topic, msg) || 0;

                // Public-directory last-activity: record every real publish so
                // the directory/activity endpoint can report a topic's freshness
                // without exposing message content (LRU-bounded, opt-in read).
                recordDirectoryActivity(topic);

                // Phone push (content|wake|off) to this topic's registered devices
                // (N3). Best-effort — a push must never break the publish response.
                var pushPromise = (pushMode !== 'off')
                    ? Push.deliverNotifyPush(pushConfig, notifyRegistry, cfg.realm, topic, msg, pushMode, {logger: server.logger})
                    : Promise.resolve({ sent: 0, targeted: 0, accepted: 0, failed: [], skipped: 'off' });
                incMetric('tyo_mq_notify_published_total', {push: pushMode});

                if (!deliveryWait) {
                    pushPromise.catch(function () {});
                    // ntfy returns the published message (200), not 202.
                    res.writeHead(200, {'content-type': 'application/json; charset=utf-8'});
                    res.end(JSON.stringify(msg));
                    return;
                }
                // Bounded wait: a slow transport must not hang the publisher —
                // a publisher that asked is one that will fall back on timeout.
                var timedOut = false;
                var timer = new Promise(function (resolve) {
                    setTimeout(function () { timedOut = true; resolve(null); }, NOTIFY_DELIVERY_WAIT_MS);
                });
                Promise.race([pushPromise.catch(function () { return { sent: 0, targeted: 0, accepted: 0, failed: [{transport: 'all', reason: 'error'}] }; }), timer]).then(function (pr) {
                    var delivery = {
                        sse: sseDelivered,
                        push: pr ? {targeted: pr.targeted || 0, accepted: pr.accepted || 0, failed: pr.failed || []} : {targeted: 0, accepted: 0, failed: []}
                    };
                    if (pr && pr.skipped) delivery.push.skipped = pr.skipped;
                    if (timedOut) delivery.timed_out = true;
                    var out = Object.assign({}, msg, {delivery: delivery});
                    res.writeHead(200, {'content-type': 'application/json; charset=utf-8'});
                    res.end(JSON.stringify(out));
                });
            });

            return true;
        }

        // ── TYO Notify — subscribe streams (N2) ─────────────────────────────
        // Public GET /notify/{topic}/{json|sse|raw}. Its OWN sink registry and
        // writer (deliberately isolated from the /sub SSE stack) emitting the
        // ntfy wire format: /json = newline-delimited JSON, /sse = Server-Sent
        // Events, /raw = message-per-line. ?since=<id|dur|all> replays the memory
        // ring; ?poll=1 drains + closes; ?title/&priority/&tags/&message/&id filter.
        var notifySinks = new Map();        // topic -> Set<sink>
        var notifyCountByTopic = new Map(); // topic -> n
        var notifyCountByIp = new Map();    // ip -> n
        var NOTIFY_DELIVERY_WAIT_MS = 4000;
        var NOTIFY_SSE_MAX_PER_TOPIC = 200;
        var NOTIFY_SSE_MAX_PER_IP = 20;

        // ── TYO Notify — SSE ticket store (claimed topics only) ─────────────
        // Parallel to sseTickets/issueSseTicket/consumeSseTicket above, but
        // deliberately NOT shared with it — that store is realm-scoped for the
        // /sub/:realm/:event surface; this one is topic-scoped for /notify.
        // A live SSE connection can't carry a per-request header signature
        // (EventSource-style clients, and the connection can't be resigned per
        // event), so a claimed topic's SSE reader instead exchanges a
        // self-signed proof once for a single-use, 60s ticket.
        var notifySseTickets = new Map();          // ticket -> {topic, expires}
        var NOTIFY_SSE_TICKET_TTL_MS = 60000;

        function issueNotifySseTicket (topic) {
            var ticket = crypto.randomBytes(24).toString('hex');
            notifySseTickets.set(ticket, {topic: topic, expires: Date.now() + NOTIFY_SSE_TICKET_TTL_MS});
            return ticket;
        }

        function consumeNotifySseTicket (ticket) {
            if (typeof ticket !== 'string' || !ticket) return null;
            var entry = notifySseTickets.get(ticket);
            notifySseTickets.delete(ticket); // single-use, burned even if later rejected
            if (!entry || entry.expires < Date.now()) return null;
            return entry;
        }

        var notifySseTicketSweep = setInterval(function () {
            var now = Date.now();
            notifySseTickets.forEach(function (entry, ticket) {
                if (entry.expires < now) notifySseTickets.delete(ticket);
            });
        }, NOTIFY_SSE_TICKET_TTL_MS);
        if (notifySseTicketSweep.unref) notifySseTicketSweep.unref();

        function notifyCtl (topic, event) {
            return {
                id: 'n-' + crypto.randomBytes(6).toString('hex'),
                time: Math.floor(Date.now() / 1000),
                event: event,
                topic: topic
            };
        }

        function renderNotifyChunk (format, msg) {
            if (format === 'json')
                return JSON.stringify(msg) + '\n';
            if (format === 'raw')
                return (msg.event === 'message' ? String(msg.message == null ? '' : msg.message) : '') + '\n';
            // sse
            return 'id: ' + (msg.id || '') + '\nevent: ' + (msg.event || 'message') +
                '\ndata: ' + JSON.stringify(msg) + '\n\n';
        }

        function writeNotifySink (sink, msg) {
            if (sink.removed || !sink.alive)
                return;
            var chunk = renderNotifyChunk(sink.format, msg);
            var bytes = Buffer.byteLength(chunk);
            sink.pending += bytes;
            // Slow reader → drop rather than grow broker memory unbounded.
            if (sink.pending > SSE_MAX_PENDING_BYTES) { dropNotifySink(sink); return; }
            try { sink.res.write(chunk, function () { sink.pending -= bytes; }); }
            catch (e) { dropNotifySink(sink); }
        }

        function registerNotifySink (topic, sink) {
            var set = notifySinks.get(topic);
            if (!set) { set = new Set(); notifySinks.set(topic, set); }
            set.add(sink);
            notifyCountByTopic.set(topic, (notifyCountByTopic.get(topic) || 0) + 1);
            notifyCountByIp.set(sink.ip, (notifyCountByIp.get(sink.ip) || 0) + 1);
        }

        function removeNotifySink (sink) {
            if (sink.removed) return;
            sink.removed = true;
            sink.alive = false;
            if (sink.keepAlive) { clearInterval(sink.keepAlive); sink.keepAlive = null; }
            var set = notifySinks.get(sink.topic);
            if (set) { set.delete(sink); if (set.size === 0) notifySinks.delete(sink.topic); }
            var t = (notifyCountByTopic.get(sink.topic) || 1) - 1;
            if (t <= 0) notifyCountByTopic.delete(sink.topic); else notifyCountByTopic.set(sink.topic, t);
            var i = (notifyCountByIp.get(sink.ip) || 1) - 1;
            if (i <= 0) notifyCountByIp.delete(sink.ip); else notifyCountByIp.set(sink.ip, i);
        }

        function dropNotifySink (sink) {
            if (sink.removed) return;
            removeNotifySink(sink);
            try { sink.res.end(); } catch (e) { /* already gone */ }
        }

        function notifyMatchesFilters (f, msg) {
            if (!f) return true;
            if (f.id && msg.id !== f.id) return false;
            if (f.title && msg.title !== f.title) return false;
            if (f.message && msg.message !== f.message) return false;
            if (f.priority && f.priority.indexOf(msg.priority || 3) === -1) return false;
            if (f.tags && f.tags.length) {
                var have = msg.tags || [];
                for (var k = 0; k < f.tags.length; k++)
                    if (have.indexOf(f.tags[k]) === -1) return false;
            }
            return true;
        }

        function parseNotifyFilters (url) {
            var f = {};
            var title = url.searchParams.get('title'); if (title) f.title = title;
            var message = url.searchParams.get('message'); if (message) f.message = message;
            var id = url.searchParams.get('id'); if (id) f.id = id;
            var pr = url.searchParams.get('priority');
            if (pr) f.priority = pr.split(',').map(function (p) { return Notify.parsePriority(p.trim()); });
            var tags = url.searchParams.get('tags');
            if (tags) f.tags = Notify.parseTags(tags);
            return (f.title || f.message || f.id || f.priority || f.tags) ? f : null;
        }

        function deliverToNotifySinks (topic, msg) {
            var set = notifySinks.get(topic);
            if (!set || set.size === 0) return 0;
            var written = 0;
            Array.from(set).forEach(function (sink) {
                if (notifyMatchesFilters(sink.filters, msg)) {
                    writeNotifySink(sink, msg);
                    written++;
                }
            });
            return written;
        }
        // Is this GET a browser NAVIGATION (wants a page) rather than an
        // EventSource/API client (wants the stream)? Browsers send `Accept:
        // text/html,…`; EventSource sends `Accept: text/event-stream`; fetch/curl
        // send `*/*`. Only a request that explicitly accepts text/html AND does
        // not ask for the event-stream gets the landing page.
        function notifyWantsHtmlLanding (req) {
            var accept = String((req.headers && req.headers['accept']) || '').toLowerCase();
            return accept.indexOf('text/html') !== -1 && accept.indexOf('text/event-stream') === -1;
        }

        var notifyHtmlEscape = function (s) {
            return String(s).replace(/[&<>"']/g, function (c) {
                return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
            });
        };

        // The public origin this request came in on (for the deep link's server=).
        // Scheme detection here is deliberately hostname-driven, not proxy-header
        // driven: TLS is terminated upstream (Cloudflare → nginx → broker), and
        // our nginx sets `X-Forwarded-Proto $scheme` = the plain-http nginx→broker
        // hop, clobbering the real https — so the forwarded header lies. A public
        // broker is only ever reachable over https, so a real hostname always
        // yields https; only localhost / a bare IP (dev, direct) keeps the actual
        // socket/header scheme. Host is client-supplied, so it is only ever
        // emitted url-encoded or HTML-escaped — never trusted.
        var notifyRequestOrigin = function (req) {
            var h = (req && req.headers) || {};
            var host = h['host'] || 'localhost';
            var bareHost = String(host).split(':')[0];
            var isLocal = bareHost === 'localhost' || bareHost === '::1' ||
                /^\d{1,3}(\.\d{1,3}){3}$/.test(bareHost) || bareHost.indexOf('.') === -1;
            if (!isLocal)
                return 'https://' + host; // public host → always https
            var proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
            if (proto !== 'https' && proto !== 'http')
                proto = (req.socket && req.socket.encrypted) ? 'https' : 'http';
            return proto + '://' + host;
        };

        // GET /notify/{topic} from a browser → a tiny self-contained page that
        // opens the app (tyonotify:// deep link, per the deep-links grammar) for
        // existing users and offers the store for everyone else. The topic is
        // broker-validated ([-_A-Za-z0-9]{1,64}) before we get here; everything
        // interpolated is still escaped/encoded defensively. Returns true.
        function handleNotifyLanding (req, res, topic) {
            var origin = notifyRequestOrigin(req);
            var deepLink = 'tyonotify://subscribe?topic=' + encodeURIComponent(topic) +
                '&server=' + encodeURIComponent(origin);
            // The href attribute must entity-escape `&` (→ `&amp;`), which taps
            // fine but mis-parses if the RAW string is reused outside HTML entity
            // resolution (QR-from-source, copy-paste from view-source): `&amp;`
            // decodes to a param literally named `amp;server`, silently dropping
            // the broker — a real mis-subscribe for self-hosters (freemq hides it
            // because the dropped server equals the default). So also carry the
            // canonical URL with a LITERAL `&` in data-href (a non-ambiguous
            // ampersand survives both a raw-byte read and the DOM parse intact —
            // encodeURIComponent means it can't contain <>" to break the attr),
            // and a tiny script promotes it onto href so the live DOM is correct
            // too. The static escaped href remains the no-JS tap fallback.
            var dataHref = String(deepLink).replace(/[<>"]/g, function (c) {
                return {'<': '&lt;', '>': '&gt;', '"': '&quot;'}[c];
            });
            var t = notifyHtmlEscape(topic);
            var play = 'https://play.google.com/store/apps/details?id=au.com.tyo.notify';
            // iOS App Store listing (country-neutral — Apple routes to the
            // viewer's storefront). The tyonotify:// scheme already opens the app
            // on iOS for anyone who has it; this is the get-the-app fallback.
            var appStore = 'https://apps.apple.com/app/id6804510763';
            var storeLinks = '<a class="btn ghost" href="' + play + '">Get it on Google Play</a>';
            if (appStore)
                storeLinks += '<a class="btn ghost" href="' + appStore + '">Get it on the App Store</a>';
            var html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
                '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                '<meta name="robots" content="noindex">' +
                '<title>Subscribe to ' + t + ' — TYO Notify</title><style>' +
                ':root{color-scheme:light dark}' +
                'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
                'font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1020;color:#e8ecf5}' +
                '@media(prefers-color-scheme:light){body{background:#f4f6fb;color:#131722}}' +
                '.card{max-width:26rem;margin:1.5rem;padding:2rem;border-radius:16px;background:rgba(255,255,255,.06);' +
                'box-shadow:0 10px 40px rgba(0,0,0,.25);text-align:center}' +
                '@media(prefers-color-scheme:light){.card{background:#fff}}' +
                'h1{font-size:1.15rem;margin:.2rem 0 .1rem}.topic{font-weight:700;word-break:break-all}' +
                'p{opacity:.8;font-size:.95rem}a.btn{display:block;margin:.6rem 0;padding:.8rem 1rem;border-radius:10px;' +
                'text-decoration:none;font-weight:600}a.primary{background:#3b82f6;color:#fff}' +
                'a.ghost{border:1px solid rgba(140,150,180,.4);color:inherit}small{opacity:.6;display:block;margin-top:1rem}' +
                '</style></head><body><div class="card">' +
                '<h1>Subscribe to</h1><div class="topic">' + t + '</div>' +
                '<p>Open this topic in the TYO Notify app to get push alerts on your phone.</p>' +
                '<a class="btn primary" id="tyn-open" data-href="' + dataHref + '" href="' + notifyHtmlEscape(deepLink) + '">Open in TYO Notify</a>' +
                storeLinks +
                '<small>Already have the app? &ldquo;Open in TYO Notify&rdquo; pre-fills this topic — ' +
                'you still tap Add to subscribe. A browser can&rsquo;t display the live stream directly.</small>' +
                '</div>' +
                '<script>(function(){var a=document.getElementById("tyn-open");' +
                'if(a)a.setAttribute("href",a.getAttribute("data-href"));})();</script>' +
                '</body></html>';
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
                'referrer-policy': 'no-referrer',
                'x-content-type-options': 'nosniff'
            });
            res.end(html);
            return true;
        }

        // GET /notify/{topic}/{json|sse|raw}. Returns true (always claims the req).
        function handleNotifySubscribe (req, res, url, cfg, topic, format, ip) {
            format = format || 'sse';
            if (format !== 'json' && format !== 'sse' && format !== 'raw') {
                sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
                return true;
            }
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            // SSE can't carry a per-request header signature (EventSource-style
            // clients, and the connection can't be resigned per event), so it's
            // gated separately below via a single-use ticket instead.
            if (format !== 'sse' && notifyProofRejected(req, format, topic, {topic: topic})) {
                sendJson(res, 401, {ok: false, code: 401, message: 'invalid or missing signature for this topic'});
                return true;
            }
            if (format === 'sse' && notifySseTicketRejected(url, topic)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'valid ticket required for this topic'});
                return true;
            }

            var filters = parseNotifyFilters(url);
            var since = url.searchParams.get('since');
            var poll = /^(1|true|yes)$/i.test(String(url.searchParams.get('poll') || ''));

            // Cap concurrent LIVE streams (a poll holds nothing, so it is exempt).
            if (!poll &&
                ((notifyCountByTopic.get(topic) || 0) >= NOTIFY_SSE_MAX_PER_TOPIC ||
                 (notifyCountByIp.get(ip) || 0) >= NOTIFY_SSE_MAX_PER_IP)) {
                incMetric('tyo_mq_notify_sub_rejected_total', {reason: 'cap'});
                sendJson(res, 429, {ok: false, code: 429, message: 'too many subscriptions'});
                return true;
            }

            var ctype = format === 'json' ? 'application/x-ndjson'
                : format === 'raw' ? 'text/plain; charset=utf-8'
                : 'text/event-stream';
            res.writeHead(200, {
                'content-type': ctype,
                'cache-control': 'no-cache',
                'connection': 'keep-alive',
                'x-accel-buffering': 'no'
            });
            if (typeof res.flushHeaders === 'function') res.flushHeaders();

            var writeRaw = function (chunk) { try { res.write(chunk); } catch (e) { /* gone */ } };

            // Open control frame (ntfy emits one on connect).
            var openMsg = notifyCtl(topic, 'open');
            if (format === 'sse') writeRaw('id: ' + openMsg.id + '\nevent: open\ndata: ' + JSON.stringify(openMsg) + '\n\n');
            else if (format === 'json') writeRaw(JSON.stringify(openMsg) + '\n');
            else writeRaw(': ok\n\n');

            // ?since catch-up from the memory ring (filtered).
            if (since) {
                notifyRing.since(topic, since).forEach(function (m) {
                    if (notifyMatchesFilters(filters, m))
                        writeRaw(renderNotifyChunk(format, m));
                });
            }

            // ?poll → cached window delivered; close (no live stream).
            if (poll) { try { res.end(); } catch (e) { /* gone */ } return true; }

            var sink = {
                res: res, ip: ip, topic: topic, format: format, filters: filters,
                pending: 0, alive: true, removed: false, keepAlive: null
            };
            var cleanup = function () { removeNotifySink(sink); };
            req.on('close', cleanup); req.on('error', cleanup);
            res.on('close', cleanup); res.on('error', cleanup);

            // Keep-alive doubles as a liveness probe (a write error reaps the sink).
            sink.keepAlive = setInterval(function () {
                if (sink.removed) return;
                writeNotifySink(sink, notifyCtl(topic, 'keepalive'));
            }, SSE_KEEPALIVE_MS);
            if (sink.keepAlive.unref) sink.keepAlive.unref();

            registerNotifySink(topic, sink);
            incMetric('tyo_mq_notify_sub_connections_total', {});
            if (sink.removed) removeNotifySink(sink); // abort-during-setup reconcile
            return true;
        }

        // ── TYO Notify — private-topic claim ────────────────────────────────
        // POST /notify/{topic}/claim
        //   {pubkey, transport, token, app_id?, env?, timestamp, nonce, signature}
        // First-claim-wins: binds the topic to `pubkey` (proven by a self-signed
        // proof under that same key — see docs/specs/2026-08-26-tyo-notify-private-topics-design.md
        // §3), generates a publish token (returned once, stored hashed), and
        // performs the initial push registration under the SAME code path
        // handleNotifyRegister uses. Returns true always.
        function handleNotifyClaim (req, res, cfg, topic, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            if (NotifyAuth.isReservedTopic(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'topic name is reserved'});
                return true;
            }
            var store = getNotifyStore();
            if (!store) {
                sendJson(res, 503, {ok: false, code: 503, message: 'private topics are not available on this broker'});
                return true;
            }
            if (!notifyRateOk('reg', ip)) {
                incMetric('tyo_mq_rate_limited_total', {reason: 'notify_claim'});
                sendJson(res, 429, {ok: false, code: 429, message: 'rate limit reached', retry_after: 1});
                return true;
            }

            readRawBody(req, NOTIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (tooLarge) { sendJson(res, 413, {ok: false, code: 413, message: 'payload too large'}); return; }
                if (bodyErr) { sendJson(res, 400, {ok: false, code: 400, message: 'error reading request body'}); return; }

                var body = null;
                try { body = bodyBuf ? JSON.parse(bodyBuf.toString('utf8')) : null; } catch (e) { body = null; }
                if (!body || typeof body !== 'object') {
                    sendJson(res, 400, {ok: false, code: 400, message: 'JSON body required'});
                    return;
                }
                var pubkey = body.pubkey;
                var transport = body.transport;
                var token = body.token;
                if (typeof pubkey !== 'string' || !pubkey || typeof transport !== 'string' || !token) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'pubkey, transport and token are required'});
                    return;
                }
                if (cfg.allowedTransports.indexOf(transport) === -1) {
                    sendJson(res, 403, {ok: false, code: 403, message: 'transport not allowed on this surface'});
                    return;
                }

                var signedBody = {topic: topic, pubkey: pubkey, transport: transport, token: token, app_id: body.app_id, env: body.env};
                if (!NotifyAuth.verifyProof(pubkey, 'claim', signedBody, body)) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid or stale signature'});
                    return;
                }

                var publishToken = NotifyAuth.generatePublishToken();
                var claimed = store.claim(topic, {
                    pubkey: pubkey,
                    pubkey_fingerprint: NotifyAuth.pubkeyFingerprint(pubkey),
                    publish_token_hash: NotifyAuth.hashPublishToken(publishToken),
                    created_at: Date.now()
                });
                if (!claimed) {
                    sendJson(res, 409, {ok: false, code: 409, message: 'topic is already claimed'});
                    return;
                }

                // Initial push registration — same registry, same shape as
                // handleNotifyRegister's own `ep`. Topic ownership (the claim
                // itself) succeeds regardless of push availability; `push_registered`
                // tells the caller whether wake delivery was actually wired up,
                // rather than silently promising a registration that never fires.
                var ep = {transport: transport, token: token, app_id: body.app_id, env: body.env};
                var finishClaim = function (pushRegistered) {
                    incMetric('tyo_mq_notify_claimed_total', {});
                    sendJson(res, 200, {ok: true, topic: topic, publish_token: publishToken, push_registered: pushRegistered});
                };
                if (!Push.isConfigured(pushConfig) || !Push.transportFor(pushConfig, transport)) {
                    finishClaim(false);
                    return;
                }
                if (transport === 'unifiedpush') {
                    // Client-supplied URL → async SSRF guard, same as handleNotifyRegister
                    // (the transport re-applies it at send time too).
                    Promise.resolve(Push.isSafePushUrl(token)).then(function (verdict) {
                        if (!verdict || !verdict.ok) { finishClaim(false); return; }
                        notifyRegistry.register(cfg.realm, topic, ep);
                        finishClaim(true);
                    }).catch(function () { finishClaim(false); });
                    return;
                }
                notifyRegistry.register(cfg.realm, topic, ep);
                finishClaim(true);
            });
            return true;
        }

        // ── TYO Notify — SSE ticket exchange (private topics) ───────────────
        // POST /notify/{topic}/sse-ticket  {timestamp, nonce, signature}
        // Self-signed proof (action='sse-ticket', body={topic}) → single-use,
        // 60s ticket for the one case that can't resign per-request: a live
        // SSE stream. Only meaningful for a CLAIMED topic — unclaimed topics
        // need no ticket (unchanged behaviour).
        function handleNotifySseTicket (req, res, cfg, topic, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            var store = getNotifyStore();
            var claim = store ? store.getClaim(topic) : null;
            if (!claim) {
                sendJson(res, 404, {ok: false, code: 404, message: 'topic is not claimed'});
                return true;
            }
            // Board read-ticket: a board is service-managed (its owning key is a
            // broker-held board-key nobody can sign with), so the dashboard
            // backend mints a browser SSE ticket with the service token instead
            // of a self-signed device proof. Personal topics fall through to the
            // proof path below, unchanged.
            if (store && store.getBoard(topic) && serviceTokenOk(req)) {
                var boardTicket = issueNotifySseTicket(topic);
                sendJson(res, 200, {ok: true, ticket: boardTicket, expires_in: Math.floor(NOTIFY_SSE_TICKET_TTL_MS / 1000)});
                return true;
            }
            if (!notifyRateOk('reg', ip)) {
                incMetric('tyo_mq_rate_limited_total', {reason: 'notify_sse_ticket'});
                sendJson(res, 429, {ok: false, code: 429, message: 'rate limit reached', retry_after: 1});
                return true;
            }
            readRawBody(req, NOTIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (tooLarge) { sendJson(res, 413, {ok: false, code: 413, message: 'payload too large'}); return; }
                if (bodyErr) { sendJson(res, 400, {ok: false, code: 400, message: 'error reading request body'}); return; }
                var body = null;
                try { body = bodyBuf ? JSON.parse(bodyBuf.toString('utf8')) : null; } catch (e) { body = null; }
                var proof = body || {};
                if (!NotifyAuth.verifyProof(claim.pubkey, 'sse-ticket', {topic: topic}, proof) ||
                    !notifyNonceSeen.checkAndRecord(topic, proof.nonce)) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid or stale signature'});
                    return;
                }
                var ticket = issueNotifySseTicket(topic);
                sendJson(res, 200, {ok: true, ticket: ticket, expires_in: Math.floor(NOTIFY_SSE_TICKET_TTL_MS / 1000)});
            });
            return true;
        }

        // ── TYO Notify Status Boards — service-token helpers ────────────────
        // Boards are managed by a trusted backend (the notify-vault pattern),
        // not by device keys. Every board management/read path is gated by a
        // shared service token (constant-time compared) rather than a proof.
        function serviceTokenOk (req) {
            var expected = process.env.NOTIFY_SERVICE_TOKEN || process.env.REACH_SERVICE_TOKEN;
            if (!expected) return false;
            var got = req.headers['x-service-token'];
            if (typeof got !== 'string' || got.length !== expected.length) return false;
            try {
                return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
            } catch (e) { return false; }
        }

        // Read a small JSON body (→ {} on any error), for the board/token POSTs.
        function readJsonBody (req, cb) {
            readRawBody(req, NOTIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (bodyErr || tooLarge) { cb({}); return; }
                var body = null;
                try { body = bodyBuf ? JSON.parse(bodyBuf.toString('utf8')) : {}; } catch (e) { body = {}; }
                if (!body || typeof body !== 'object') body = {};
                cb(body);
            });
        }

        // ── TYO Notify Status Boards — GET read / POST create ───────────────
        // GET  /notify/{topic}/board  → the compacted latest-per-key state
        //                               (service token required).
        // POST /notify/{topic}/board  → create/configure the board (see below).
        function handleNotifyBoard (req, res, cfg, topic, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            if (req.method === 'POST')
                return handleNotifyBoardCreate(req, res, cfg, topic, ip);
            if (req.method !== 'GET') {
                sendJson(res, 405, {ok: false, code: 405, message: 'method not allowed'});
                return true;
            }
            var store = getNotifyStore();
            var board = store && store.getBoard(topic);
            if (!board) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not a board'});
                return true;
            }
            if (!serviceTokenOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            var rows = store.getBoardState(topic).map(function (r) {
                var parsed = null;
                try { parsed = JSON.parse(r.msg); } catch (e) { parsed = r.msg; }
                return {
                    key: r.key, state: r.state, down: !!r.down,
                    updated_at: r.updated_at, expires_at: r.expires_at, message: parsed
                };
            });
            sendJson(res, 200, {ok: true, topic: topic, name: board.name, board: rows});
            return true;
        }

        // POST /notify/{topic}/board {name, compact_key?, owner_uid?}
        // Generate a broker-held board keypair, CLAIM the topic with it (so the
        // topic is private and gated), and write the board config. Idempotent:
        // re-POSTing an existing board only updates its display name (the board
        // key + claim are preserved).
        function handleNotifyBoardCreate (req, res, cfg, topic, ip) {
            if (NotifyAuth.isReservedTopic(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'topic name is reserved'});
                return true;
            }
            if (!serviceTokenOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            var store = getNotifyStore();
            if (!store) {
                sendJson(res, 503, {ok: false, code: 503, message: 'private topics are not available on this broker'});
                return true;
            }
            readJsonBody(req, function (body) {
                var Boards = require('./notify-boards');
                var existing = store.getBoard(topic);
                if (!existing) {
                    var kp = Boards.boardKeypair();
                    // Claim the topic under the broker board-key so it is private
                    // and its publish gate is active (per-watcher tokens only).
                    var claimed = store.claim(topic, {
                        pubkey: kp.publicKeySpkiB64,
                        pubkey_fingerprint: NotifyAuth.pubkeyFingerprint(kp.publicKeySpkiB64),
                        publish_token_hash: NotifyAuth.hashPublishToken(crypto.randomBytes(16).toString('hex')),
                        created_at: Date.now()
                    });
                    if (!claimed) {
                        sendJson(res, 409, {ok: false, code: 409, message: 'topic is already claimed'});
                        return;
                    }
                    store.createBoard(topic, {
                        name: body.name, compact_key: body.compact_key || 'key',
                        board_privkey: kp.privateKeyPkcs8B64, board_pubkey: kp.publicKeySpkiB64,
                        owner_uid: body.owner_uid
                    });
                }
                else if (body.name) {
                    store.setBoardName(topic, body.name);
                }
                var board = store.getBoard(topic);
                incMetric('tyo_mq_notify_board_created_total', {});
                sendJson(res, 200, {ok: true, topic: topic, name: board.name, board_pubkey: board.board_pubkey});
            });
            return true;
        }

        // ── TYO Notify Status Boards — per-watcher publish tokens ───────────
        // POST   /notify/{topic}/tokens        → mint (returns the raw token once)
        // GET    /notify/{topic}/tokens        → list (metadata only)
        // DELETE /notify/{topic}/tokens/{id}   → revoke
        // POST   /notify/{topic}/publishers        {label, timestamp, nonce, signature} → mint (raw token once)
        // GET    /notify/{topic}/publishers        (proof in x-tyo-notify-* headers) → list (metadata only)
        // DELETE /notify/{topic}/publishers/{id}   (proof in headers) → revoke
        //
        // The topic OWNER — the device holding the claim key — authorises a
        // third party to publish to its topic by minting it a labelled token.
        // Consent is the mint; revocation is per token; nothing broker-held
        // spans topics. The token joins the topic's publish-token set, which
        // the publish gate already accepts (publishAuthRejected), so the
        // publisher needs nothing beyond `Authorization: Bearer <token>`. This
        // is the surface TYO ID uses to deliver 2FA codes (2026-11-15) and
        // generalises the Status-Boards per-watcher tokens, which stay
        // service-token + board-only on /tokens.
        function handleNotifyPublishers (req, res, cfg, topic, tokenId, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            var store = getNotifyStore();
            var claim = store ? store.getClaim(topic) : null;
            if (!claim) {
                sendJson(res, 404, {ok: false, code: 404, message: 'topic is not claimed'});
                return true;
            }
            var ownerProofOk = function (action, signedBody, proof) {
                return !!(proof && NotifyAuth.verifyProof(claim.pubkey, action, signedBody, proof)
                    && notifyNonceSeen.checkAndRecord(topic, proof.nonce));
            };
            var headerProof = function () {
                return {
                    timestamp: req.headers['x-tyo-notify-timestamp'],
                    nonce: req.headers['x-tyo-notify-nonce'],
                    signature: req.headers['x-tyo-notify-signature']
                };
            };
            if (req.method === 'POST') {
                readRawBody(req, NOTIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                    if (tooLarge) { sendJson(res, 413, {ok: false, code: 413, message: 'payload too large'}); return; }
                    if (bodyErr) { sendJson(res, 400, {ok: false, code: 400, message: 'error reading request body'}); return; }
                    var body;
                    try { body = JSON.parse(bodyBuf.toString('utf8') || '{}'); } catch (e) { body = null; }
                    if (!body || typeof body !== 'object') {
                        sendJson(res, 400, {ok: false, code: 400, message: 'JSON body required'});
                        return;
                    }
                    var label = body.label != null ? String(body.label).slice(0, 64) : null;
                    if (!ownerProofOk('publishers', {topic: topic, label: label}, body)) {
                        sendJson(res, 401, {ok: false, code: 401, message: 'invalid or stale signature'});
                        return;
                    }
                    var raw = NotifyAuth.generatePublishToken();
                    var id = store.addPublishToken(topic, {token_hash: NotifyAuth.hashPublishToken(raw), label: label});
                    incMetric('tyo_mq_notify_publisher_minted_total', {});
                    server.logger.info("Notify: publisher token minted for topic '" + topic + "' (label=" + (label || '-') + ", id=" + id + ")");
                    sendJson(res, 200, {ok: true, token_id: id, token: raw, label: label, created_at: Date.now()});
                });
                return true;
            }
            if (req.method === 'GET') {
                if (!ownerProofOk('publishers-list', {topic: topic}, headerProof())) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid or stale signature'});
                    return true;
                }
                sendJson(res, 200, {ok: true, publishers: store.listPublishTokens(topic)});
                return true;
            }
            if (req.method === 'DELETE') {
                if (!tokenId) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'token_id required'});
                    return true;
                }
                if (!ownerProofOk('publishers-revoke', {topic: topic, token_id: tokenId}, headerProof())) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid or stale signature'});
                    return true;
                }
                var revoked = store.revokePublishToken(topic, tokenId);
                sendJson(res, 200, {ok: true, revoked: revoked});
                return true;
            }
            sendJson(res, 405, {ok: false, code: 405, message: 'method not allowed'});
            return true;
        }

        function handleNotifyTokens (req, res, cfg, topic, tokenId, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            if (!serviceTokenOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            var store = getNotifyStore();
            if (!store || !store.getBoard(topic)) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not a board'});
                return true;
            }
            if (req.method === 'POST') {
                readJsonBody(req, function (body) {
                    var raw = NotifyAuth.generatePublishToken();
                    var id = store.addPublishToken(topic, {token_hash: NotifyAuth.hashPublishToken(raw), label: body.label});
                    incMetric('tyo_mq_notify_board_token_minted_total', {});
                    sendJson(res, 200, {ok: true, token_id: id, token: raw, label: body.label || null, created_at: Date.now()});
                });
                return true;
            }
            if (req.method === 'GET') {
                sendJson(res, 200, {ok: true, tokens: store.listPublishTokens(topic)});
                return true;
            }
            if (req.method === 'DELETE') {
                if (!tokenId) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'token_id required'});
                    return true;
                }
                var revoked = store.revokePublishToken(topic, tokenId);
                sendJson(res, 200, {ok: true, revoked: revoked}); // idempotent: revoked=false if the id was already gone
                return true;
            }
            sendJson(res, 405, {ok: false, code: 405, message: 'method not allowed'});
            return true;
        }

        // POST /notify/{topic}/verify-token {token} → {ok, valid}. Service-token gated.
        // Verifies a candidate publish token against the topic's CLAIM
        // publish_token_hash WITHOUT publishing — the ownership proof for the public
        // directory (only a CLAIMED topic has a token; only its holder can list it).
        // No side effects; constant-time compare via NotifyAuth.
        function handleNotifyVerifyToken (req, res, cfg, topic, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            if (!serviceTokenOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            if (req.method !== 'POST') {
                sendJson(res, 405, {ok: false, code: 405, message: 'method not allowed'});
                return true;
            }
            readJsonBody(req, function (body) {
                var token = body && body.token;
                if (typeof token !== 'string' || !token) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'token required'});
                    return;
                }
                var store = getNotifyStore();
                var claim = store ? store.getClaim(topic) : null;
                var valid = !!(claim && claim.publish_token_hash
                    && NotifyAuth.publishTokenMatches(token, claim.publish_token_hash));
                sendJson(res, 200, {ok: true, valid: valid});
            });
            return true;
        }

        // Board push registration via the SERVICE TOKEN (owner-checked upstream by
        // store-backend). A board is claimed with the broker-held board key, so the
        // phone can't self-register with a device proof like a personal topic — this
        // lets DOWN/RECOVERED reach a CLOSED app. Idempotent per (topic, transport,
        // token): register upserts → 200, DELETE → 200 whether or not a row existed.
        //   POST   /notify/{topic}/push {transport, token, app_id?, min_priority?}
        //   DELETE /notify/{topic}/push {transport, token}
        function handleNotifyBoardPush (req, res, cfg, topic, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            if (!serviceTokenOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            if (req.method !== 'POST' && req.method !== 'DELETE') {
                sendJson(res, 405, {ok: false, code: 405, message: 'method not allowed'});
                return true;
            }
            var store = getNotifyStore();
            if (!store || !store.getBoard(topic)) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not a board'});
                return true;
            }
            readJsonBody(req, function (body) {
                var transport = body && body.transport;
                var token = body && (body.token || body.endpoint);
                if (typeof transport !== 'string' || !transport || typeof token !== 'string' || !token) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'transport and token are required'});
                    return;
                }
                if (token.length > Push.PUSH_MAX_TOKEN_LENGTH) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'token too long'});
                    return;
                }
                if (cfg.allowedTransports.indexOf(transport) === -1) {
                    sendJson(res, 403, {ok: false, code: 403, message: 'transport not allowed on this surface'});
                    return;
                }
                if (!Push.isConfigured(pushConfig) || !Push.transportFor(pushConfig, transport)) {
                    sendJson(res, 503, {ok: false, code: 503, message: 'push transport not available'});
                    return;
                }
                var minPriority = parseInt(body.min_priority, 10);
                if (!(minPriority >= 1 && minPriority <= 5)) minPriority = undefined;
                var ep = {transport: transport, token: token, app_id: body.app_id, env: body.env, min_priority: minPriority};
                if (req.method === 'DELETE') {
                    var removed = notifyRegistry.unregister(cfg.realm, topic, ep);
                    sendJson(res, 200, {ok: true, removed: !!removed});
                    return;
                }
                notifyRegistry.register(cfg.realm, topic, ep);
                incMetric('tyo_mq_notify_registered_total', {transport: transport});
                sendJson(res, 200, {ok: true, topic: topic});
            });
            return true;
        }

        // Per-topic last-published-at (unix ms), bounded LRU. Fed on every notify
        // publish; polled by the public-directory store to advance last_activity_at
        // FORWARD-ONLY. Best-effort + restart-safe by construction: a broker restart
        // just resets the map (no update until the next publish), never regresses,
        // because the store only moves forward. Unseen/evicted topics are omitted.
        var directoryActivity = new Map();
        var DIRECTORY_ACTIVITY_MAX = 5000;      // topics tracked
        var DIRECTORY_ACTIVITY_QUERY_MAX = 500; // topics accepted per poll
        function recordDirectoryActivity (topic) {
            if (directoryActivity.has(topic)) directoryActivity.delete(topic); // LRU: move to newest
            directoryActivity.set(topic, Date.now());
            if (directoryActivity.size > DIRECTORY_ACTIVITY_MAX)
                directoryActivity.delete(directoryActivity.keys().next().value); // evict oldest
        }

        // POST /notify/directory/activity {topics:[id,...]} → {ok, activity:{id: ms}}.
        // Service-token gated. Unseen/evicted topics are OMITTED (not null/0).
        function handleDirectoryActivity (req, res, ip) {
            if (!serviceTokenOk(req)) {
                sendJson(res, 401, {ok: false, code: 401, message: 'service token required'});
                return true;
            }
            if (req.method !== 'POST') {
                sendJson(res, 405, {ok: false, code: 405, message: 'method not allowed'});
                return true;
            }
            readJsonBody(req, function (body) {
                var topics = body && Array.isArray(body.topics) ? body.topics : null;
                if (!topics) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'topics array required'});
                    return;
                }
                if (topics.length > DIRECTORY_ACTIVITY_QUERY_MAX) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'too many topics (max ' + DIRECTORY_ACTIVITY_QUERY_MAX + ')'});
                    return;
                }
                var activity = {};
                for (var i = 0; i < topics.length; i++) {
                    var t = topics[i];
                    if (typeof t === 'string' && directoryActivity.has(t)) activity[t] = directoryActivity.get(t);
                }
                sendJson(res, 200, {ok: true, activity: activity});
            });
            return true;
        }

        // ── TYO Notify — private-topic proof gate ───────────────────────────
        // Shared by handleNotifySubscribe (json/raw) and handleNotifyRegister
        // (register/unregister). Returns true if `topic` is claimed AND the
        // request's proof does not verify (caller should reject); false if the
        // topic is unclaimed (no gate — unchanged public behaviour) or the
        // proof verifies (caller should proceed). `body` must already include
        // {topic: topic, ...} per the plan's signing convention (prevents a
        // proof issued for one claimed topic being replayed against another
        // topic owned by the same key).
        function notifyProofRejected (req, action, topic, body) {
            var store = getNotifyStore();
            var claim = store ? store.getClaim(topic) : null;
            if (!claim) return false; // unclaimed — no gate, unchanged behaviour
            var proof = {
                timestamp: req.headers['x-tyo-notify-timestamp'],
                nonce: req.headers['x-tyo-notify-nonce'],
                signature: req.headers['x-tyo-notify-signature']
            };
            if (!NotifyAuth.verifyProof(claim.pubkey, action, body, proof))
                return true;
            if (!notifyNonceSeen.checkAndRecord(topic, proof.nonce))
                return true;
            return false;
        }

        // SSE's sibling of notifyProofRejected: a ticket instead of a header
        // signature (SSE can't carry a per-request header and can't be resigned
        // per event — see handleNotifySubscribe). Same true=reject/false=proceed
        // convention. Burns the ticket unconditionally (even a wrong-topic
        // ticket), matching the pre-existing /sub-ticket precedent.
        function notifySseTicketRejected (url, topic) {
            var store = getNotifyStore();
            var claim = store ? store.getClaim(topic) : null;
            if (!claim) return false; // unclaimed — no gate, unchanged behaviour
            var ticketEntry = consumeNotifySseTicket(url.searchParams.get('ticket'));
            return !ticketEntry || ticketEntry.topic !== topic;
        }

        // ── TYO Notify — phone-push registration (N3) ───────────────────────
        // POST /notify/{topic}/register  {transport, token|endpoint, app_id?, env?}
        // POST /notify/{topic}/unregister {transport, token|endpoint}
        // Public: a device / UnifiedPush distributor subscribes to a topic's
        // pushes. UnifiedPush endpoints (client URLs) are SSRF-checked here, the
        // same guard the transport re-applies at send time. Returns true always.
        function handleNotifyRegister (req, res, cfg, topic, action, ip) {
            if (!Notify.isValidTopic(topic) || isUnsafePubKey(topic)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid or missing topic'});
                return true;
            }
            if (!notifyRateOk('reg', ip)) {
                incMetric('tyo_mq_rate_limited_total', {reason: 'notify_register'});
                sendJson(res, 429, {ok: false, code: 429, message: 'rate limit reached', retry_after: 1});
                return true;
            }

            readRawBody(req, NOTIFY_MAX_BODY, function (bodyErr, bodyBuf, tooLarge) {
                if (tooLarge) { sendJson(res, 413, {ok: false, code: 413, message: 'payload too large'}); return; }
                if (bodyErr) { sendJson(res, 400, {ok: false, code: 400, message: 'error reading request body'}); return; }

                var body = null;
                try { body = bodyBuf ? JSON.parse(bodyBuf.toString('utf8')) : null; } catch (e) { body = null; }
                if (!body || typeof body !== 'object') {
                    sendJson(res, 400, {ok: false, code: 400, message: 'JSON body required'});
                    return;
                }
                var transport = body.transport;
                var token = body.token || body.endpoint;
                if (!transport || typeof transport !== 'string' || !token || typeof token !== 'string') {
                    sendJson(res, 400, {ok: false, code: 400, message: 'transport and token are required'});
                    return;
                }
                if (token.length > Push.PUSH_MAX_TOKEN_LENGTH) {
                    sendJson(res, 400, {ok: false, code: 400, message: 'token too long'});
                    return;
                }
                // Claimed topics require proof of possession of the owning key,
                // bound to the actual registration payload (not just the topic) —
                // otherwise a captured register-proof could be replayed to
                // register a DIFFERENT push token for the same topic.
                var signedBody = {topic: topic, transport: transport, token: token, app_id: body.app_id, env: body.env, min_priority: body.min_priority};
                if (notifyProofRejected(req, action, topic, signedBody)) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid or missing signature for this topic'});
                    return;
                }
                // Transport must be allowed on this PUBLIC surface (UnifiedPush is
                // off by default — see getNotifyConfig) AND configured on the broker.
                if (cfg.allowedTransports.indexOf(transport) === -1) {
                    sendJson(res, 403, {ok: false, code: 403, message: 'transport not allowed on this surface'});
                    return;
                }
                if (!Push.isConfigured(pushConfig) || !Push.transportFor(pushConfig, transport)) {
                    sendJson(res, 503, {ok: false, code: 503, message: 'push transport not available'});
                    return;
                }

                var minPriority = parseInt(body.min_priority, 10);
                if (!(minPriority >= 1 && minPriority <= 5)) minPriority = undefined;
                var ep = {transport: transport, token: token, app_id: body.app_id, env: body.env, min_priority: minPriority};
                var finish = function () {
                    if (action === 'unregister') {
                        var removed = notifyRegistry.unregister(cfg.realm, topic, ep);
                        sendJson(res, 200, {ok: true, removed: removed});
                    }
                    else {
                        notifyRegistry.register(cfg.realm, topic, ep);
                        incMetric('tyo_mq_notify_registered_total', {transport: transport});
                        sendJson(res, 200, {ok: true, topic: topic});
                    }
                };

                // UnifiedPush endpoint is a CLIENT-SUPPLIED URL → async SSRF guard
                // here (the transport re-applies it at connect/send time too).
                if (transport === 'unifiedpush') {
                    Promise.resolve(Push.isSafePushUrl(token)).then(function (verdict) {
                        if (!verdict || !verdict.ok) {
                            sendJson(res, 400, {ok: false, code: 400, message: 'unsafe endpoint url'});
                            return;
                        }
                        finish();
                    }).catch(function () {
                        sendJson(res, 400, {ok: false, code: 400, message: 'unsafe endpoint url'});
                    });
                    return;
                }
                finish();
            });
            return true;
        }

        httpNotifyHandler = handleNotifyRequest;

        // ── TYO Notify Status Boards — watchdog sweep ───────────────────────
        // A board key whose heartbeat has lapsed (expires_at in the past, not
        // already marked down) is flipped DOWN: a synthetic crit card is
        // compacted into the row (so GET /board reflects it) and delivered to
        // live subscribers. RECOVERED is emitted by the compaction hook when the
        // next heartbeat arrives. Guarded so it only runs when Notify is on and
        // the durable store is supported; unref()'d so it never holds the
        // process (or the test runner) alive.
        if (getNotifyConfig() && NotifyStore.isSupported()) {
            var NOTIFY_WATCHDOG_MS = parseInt(process.env.NOTIFY_WATCHDOG_MS || '20000', 10) || 20000;
            var notifyWatchdog = setInterval(function () {
                var wStore = getNotifyStore();
                if (!wStore) return;
                var wCfg = getNotifyConfig();
                if (!wCfg) return;
                var WBoards = require('./notify-boards');
                var due = wStore.dueBoardKeys(Date.now());
                due.forEach(function (d) {
                    var down = WBoards.synthDownMessage(d.topic, d.key, d.key);
                    wStore.upsertBoardState(d.topic, d.key, {msg: JSON.stringify(down), state: 'crit', expires_at: 0});
                    wStore.setBoardDown(d.topic, d.key, 1);
                    routeProducedMessage(wCfg.realm, {
                        from: 'notify', event: d.topic, message: down, contentType: 'application/json'
                    });
                    // Fan out to /notify SSE subscribers too: routeProducedMessage only
                    // reaches the socket /sub surface, so a live board's SSE viewers were
                    // never seeing the synthetic DOWN card (only a cold GET /board did).
                    deliverToNotifySinks(d.topic, down);
                    // Wake registered phones with the DOWN alert (N3). A synthetic
                    // card never passes through the /publish handler, so without
                    // this a closed app would miss the very alert boards exist for.
                    // Priority-5; board-push devices registered with min_priority
                    // still receive it (heartbeat noise is filtered by priority).
                    Push.deliverNotifyPush(pushConfig, notifyRegistry, wCfg.realm, d.topic, down, 'content', {logger: server.logger})
                        .catch(function () {});
                    recordDirectoryActivity(d.topic);
                    incMetric('tyo_mq_notify_board_down_total', {});
                });
            }, NOTIFY_WATCHDOG_MS);
            if (notifyWatchdog.unref) notifyWatchdog.unref();
        }

        // ── HTTP subscribe surface — GET /sub/:realm/:event (SSE) and
        // POST /sub-ticket/:realm (P4b-2) ──────────────────────────────────
        // Feature-flagged behind the SAME off-by-default flag as /pub
        // (getHttpPublishConfig). Returns true when it has claimed/answered the
        // request, false to let the rest of the HTTP surface handle it.
        function handleHttpSubscribeRequest (req, res) {
            var url;
            try {
                url = new URL(req.url, 'http://localhost');
            }
            catch (e) {
                return false;
            }

            var pathname = url.pathname;
            var isTicket = pathname === '/sub-ticket' || pathname.indexOf('/sub-ticket/') === 0;
            var isSub = pathname === '/sub' || pathname.indexOf('/sub/') === 0;
            if (!isTicket && !isSub)
                return false; // not ours

            // Feature flag OFF by default → these endpoints do not exist.
            if (!getHttpPublishConfig()) {
                sendJson(res, 404, {ok: false, code: 404, message: 'not found'});
                return true;
            }

            // X-Forwarded-For-aware rate-limit on connect attempts (never keyed
            // on token/ticket material).
            var ip = requestIp(req);
            if (limiter.enabled()) {
                // realm is segment 1 for both /sub/:realm/... and /sub-ticket/:realm.
                var verdict = limiter.produceAllowed('sse:' + ip, pathSegment(pathname, 1) || '', 0);
                if (!verdict.ok) {
                    incMetric('tyo_mq_rate_limited_total', {reason: verdict.reason});
                    sendJson(res, 429, {ok: false, code: 429, message: 'rate limit reached', retry_after: verdict.retry_after});
                    return true;
                }
            }

            if (isTicket)
                return handleSubTicketRequest(req, res, url, ip);
            return handleSseSubscribeRequest(req, res, url, ip);
        }

        function pathSegment (pathname, idx) {
            var seg = pathname.split('/').filter(Boolean)[idx];
            if (seg === undefined)
                return undefined;
            try { return decodeURIComponent(seg); }
            catch (e) { return seg; }
        }

        // POST /sub-ticket/:realm — Bearer-authed, realm-scoped; returns a
        // random, single-use, ~60s ticket a browser EventSource can pass in the
        // query string (it cannot set an Authorization header).
        function handleSubTicketRequest (req, res, url, ip) {
            if (req.method !== 'POST') {
                res.writeHead(405, {'content-type': 'application/json; charset=utf-8', 'allow': 'POST'});
                res.end(JSON.stringify({ok: false, code: 405, message: 'method not allowed'}));
                return true;
            }
            var realm = pathSegment(url.pathname, 1);
            if (!realm || typeof realm !== 'string') {
                sendJson(res, 400, {ok: false, code: 400, message: 'realm is required'});
                return true;
            }
            if (isUnsafePubKey(realm)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid realm'});
                return true;
            }
            var header = req.headers['authorization'] || '';
            var authMatch = header.match(/^Bearer\s+(.+)$/i);
            if (!authMatch) {
                sendJson(res, 401, {ok: false, code: 401, message: 'Bearer token required'});
                return true;
            }
            var token = authMatch[1];
            validateToken(token, realm).then(function (authResult) {
                if (!authResult || !authResult.realm || !authResult.role) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid token'});
                    return;
                }
                if (String(authResult.realm) !== realm) {
                    sendJson(res, 403, {ok: false, code: 403, message: 'token is not scoped to this realm'});
                    return;
                }
                if (!roleAllows(authResult.role, ['consumer'])) {
                    sendJson(res, 403, {ok: false, code: 403, message: 'token is not authorized to subscribe'});
                    return;
                }
                var ticket = issueSseTicket(realm);
                sendJson(res, 200, {ok: true, ticket: ticket, expires_in: Math.floor(SSE_TICKET_TTL_MS / 1000)});
            }).catch(function (e) {
                server.logger.warn('SSE ticket: token validation error: ' + e.message);
                sendJson(res, 401, {ok: false, code: 401, message: 'authentication failed'});
            });
            return true;
        }

        // GET /sub/:realm/:event (SSE). Auth: Authorization: Bearer <token> for
        // non-browser clients, OR ?ticket=<t> for browsers (a raw long-lived
        // token in the query string is rejected). Registers a live-only sink on
        // (realm, event) and streams every matching produced message until the
        // client disconnects.
        function handleSseSubscribeRequest (req, res, url, ip) {
            if (req.method !== 'GET') {
                res.writeHead(405, {'content-type': 'application/json; charset=utf-8', 'allow': 'GET'});
                res.end(JSON.stringify({ok: false, code: 405, message: 'method not allowed'}));
                return true;
            }
            var realm = pathSegment(url.pathname, 1);
            var event = pathSegment(url.pathname, 2);
            if (!realm || !event) {
                sendJson(res, 400, {ok: false, code: 400, message: 'realm and event are required'});
                return true;
            }
            if (isUnsafePubKey(realm) || isUnsafePubKey(event)) {
                sendJson(res, 400, {ok: false, code: 400, message: 'invalid realm or event'});
                return true;
            }

            var header = req.headers['authorization'] || '';
            var authMatch = header.match(/^Bearer\s+(.+)$/i);
            var ticketParam = url.searchParams.get('ticket');

            // Reject a raw long-lived token in the query string — tickets only.
            if (!authMatch && url.searchParams.get('token')) {
                sendJson(res, 401, {ok: false, code: 401, message: 'use a ticket, not a token, in the query string'});
                return true;
            }

            // Resume point (P4b-3): the EventSource Last-Event-ID header, or an
            // explicit ?since=<msg_id>. Present → replay the durable gap before
            // going live. Absent → live-only (unchanged P4b-2 behaviour).
            var resumeId = req.headers['last-event-id'] || url.searchParams.get('since') || null;
            if (Array.isArray(resumeId)) resumeId = resumeId[0];

            var proceed = function () {
                // Connection caps: per realm AND per IP. Reaped on disconnect.
                if ((sseCountByRealm.get(realm) || 0) >= SSE_MAX_PER_REALM) {
                    sendJson(res, 503, {ok: false, code: 503, message: 'realm SSE connection limit reached'});
                    return;
                }
                if ((sseCountByIp.get(ip) || 0) >= SSE_MAX_PER_IP) {
                    sendJson(res, 429, {ok: false, code: 429, message: 'per-IP SSE connection limit reached'});
                    return;
                }
                openSseStream(req, res, realm, event, ip, resumeId);
            };

            if (authMatch) {
                var token = authMatch[1];
                validateToken(token, realm).then(function (authResult) {
                    if (!authResult || !authResult.realm || !authResult.role) {
                        sendJson(res, 401, {ok: false, code: 401, message: 'invalid token'});
                        return;
                    }
                    if (String(authResult.realm) !== realm) {
                        sendJson(res, 403, {ok: false, code: 403, message: 'token is not scoped to this realm'});
                        return;
                    }
                    if (!roleAllows(authResult.role, ['consumer'])) {
                        sendJson(res, 403, {ok: false, code: 403, message: 'token is not authorized to subscribe'});
                        return;
                    }
                    proceed();
                }).catch(function (e) {
                    server.logger.warn('SSE subscribe: token validation error: ' + e.message);
                    sendJson(res, 401, {ok: false, code: 401, message: 'authentication failed'});
                });
                return true;
            }

            if (ticketParam) {
                var entry = consumeSseTicket(ticketParam);
                if (!entry) {
                    sendJson(res, 401, {ok: false, code: 401, message: 'invalid or expired ticket'});
                    return true;
                }
                // A ticket is bound to the realm it was issued for.
                if (entry.realm !== realm) {
                    sendJson(res, 403, {ok: false, code: 403, message: 'ticket is not scoped to this realm'});
                    return true;
                }
                proceed();
                return true;
            }

            sendJson(res, 401, {ok: false, code: 401, message: 'Bearer token or ticket required'});
            return true;
        }

        // Flush SSE headers, register the sink, and wire disconnect cleanup.
        // `resumeId` (P4b-3): when set, the sink starts in replay mode — live
        // frames buffer until the durable catch-up gap has been streamed.
        function openSseStream (req, res, realm, event, ip, resumeId) {
            res.writeHead(200, {
                'content-type': 'text/event-stream',
                'cache-control': 'no-cache',
                'connection': 'keep-alive',
                'x-accel-buffering': 'no' // ask nginx not to buffer the stream
            });
            if (typeof res.flushHeaders === 'function')
                res.flushHeaders();
            res.write(': ok\n\n'); // open the stream immediately

            var resuming = (typeof resumeId === 'string' && resumeId !== '');
            var sink = {
                res: res,
                ip: ip,
                realm: realm,
                event: event,
                pending: 0,
                alive: true,
                removed: false,
                backpressured: false,
                keepAlive: null,
                // Catch-up replay state (P4b-3). replaying=true buffers live
                // frames until the gap has been replayed; then the buffer is
                // flushed (deduped against replayedIds) and the sink goes live.
                replaying: resuming,
                buffer: [],
                bufferBytes: 0,
                replayedIds: null
            };

            // Arm disconnect cleanup BEFORE the cap counters go up, so a client
            // that aborts in the writeHead→register window can't leak a counter
            // that never re-fires (removeSseSink is idempotent + membership-based).
            var cleanup = function () { removeSseSink(sink); };
            req.on('close', cleanup);
            req.on('error', cleanup);
            res.on('close', cleanup);
            res.on('error', cleanup);

            // Keep-alive comment doubles as a liveness probe: a write error drops
            // the sink (dead connection reaping).
            sink.keepAlive = setInterval(function () {
                if (sink.removed) return;
                try { sink.res.write(': keep-alive\n\n'); }
                catch (e) { dropSseSink(sink); }
            }, SSE_KEEPALIVE_MS);
            if (sink.keepAlive.unref) sink.keepAlive.unref();

            registerSseSink(realm, event, sink);
            incMetric('tyo_mq_sse_connections_total', {realm: realm});

            // Reconcile the abort-during-setup race: if cleanup already fired
            // while the sink was not yet registered (a no-op decrement), undo the
            // registration now that it is in the registry.
            if (sink.removed) {
                removeSseSink(sink);
                return;
            }

            // Catch-up replay (P4b-3). The sink is ALREADY registered in
            // replay mode, so any message published from now on is buffered (no
            // gap); replaySseHistory streams the durable gap, then flushes the
            // buffer deduped against what it replayed (no dupe), then goes live.
            if (resuming)
                replaySseHistory(sink, realm, event, resumeId);
        }

        // Stream the durable catch-up gap for a resuming SSE sink, then transition
        // to live. Non-destructive: reads the reserved SSE-history consumer with
        // dequeue() (a read on every backend — memory/sqlite/redis — that never
        // acks/mutates), so the durable-consumer path is untouched. Bounded by
        // SSE_REPLAY_MAX_MESSAGES / SSE_REPLAY_MAX_BYTES; truncation (a far-behind
        // client) keeps the NEWEST within the cap and signals with a comment.
        function replaySseHistory (sink, realm, event, resumeId) {
            var goLive = function () {
                if (sink.removed || !sink.alive) {
                    sink.replaying = false;
                    sink.buffer = [];
                    sink.replayedIds = null;
                    return;
                }
                var buffered = sink.buffer;
                var replayed = sink.replayedIds;
                sink.buffer = [];
                sink.bufferBytes = 0;
                sink.replaying = false; // subsequent writes stream directly
                buffered.forEach(function (item) {
                    // Drop a live frame already covered by the replay (dedup) so a
                    // message both replayed and delivered live appears exactly once.
                    if (replayed && replayed.has(item.id))
                        return;
                    writeSseChunk(sink, item.id, item.data);
                });
                sink.replayedIds = null;
            };

            if (!server.store || typeof server.store.dequeue !== 'function') {
                goLive();
                return;
            }

            Promise.resolve().then(function () {
                return server.store.dequeue(realm, event, SSE_HISTORY_CONSUMER);
            }).then(function (entries) {
                entries = entries || [];
                // Ordered oldest→newest (insertion/score order on every backend).
                // Replay everything AFTER the resume id. Unknown id (expired/never
                // seen) → replay the whole available window (at-least-once), capped.
                var startIdx = 0;
                for (var i = 0; i < entries.length; i++) {
                    if (entries[i].id === resumeId) { startIdx = i + 1; break; }
                }
                var slice = entries.slice(startIdx);

                var truncated = false;
                if (slice.length > SSE_REPLAY_MAX_MESSAGES) {
                    slice = slice.slice(slice.length - SSE_REPLAY_MAX_MESSAGES);
                    truncated = true;
                }

                // Serialise + enforce the byte cap from the tail so a far-behind
                // client still lands on the newest messages within the bound.
                var out = [];
                var bytes = 0;
                for (var j = slice.length - 1; j >= 0; j--) {
                    var data;
                    try { data = JSON.stringify(slice[j].message); }
                    catch (e) { continue; }
                    var b = Buffer.byteLength(data);
                    if (out.length > 0 && bytes + b > SSE_REPLAY_MAX_BYTES) { truncated = true; break; }
                    bytes += b;
                    out.unshift({id: slice[j].id, data: data});
                }

                sink.replayedIds = new Set();
                if (truncated && !sink.removed && sink.alive) {
                    try { sink.res.write(': catch-up truncated (replay capped)\n\n'); }
                    catch (e) { /* dropped below if dead */ }
                }
                out.forEach(function (item) {
                    sink.replayedIds.add(item.id);
                    writeSseChunk(sink, item.id, item.data);
                });
                goLive();
            }).catch(function (err) {
                server.logger.warn('SSE catch-up replay failed: ' + err.message);
                goLive();
            });
        }

        // Expose the subscribe handler to the built-in HTTP server (app) callback.
        httpSubscribeHandler = handleHttpSubscribeRequest;

        // A peer decided an authorization request whose requester socket
        // lives on this node: deliver the notification locally.
        function handlePeerAuthDecision (request) {
            if (!request || !clusterSync || request.node_id !== clusterSync.nodeId || !request.socket_id)
                return;

            if (request.status === 'approved')
                server.send(request.socket_id, 'AUTHORIZATION_APPROVED', {
                    request_id: request.request_id,
                    realm: request.realm,
                    role: request.role
                });
            else if (request.status === 'rejected')
                server.send(request.socket_id, 'AUTHORIZATION_REJECTED', {
                    request_id: request.request_id,
                    reason: request.decision_reason || null
                });

            syncLocalAuthRequest(request);
        }

        // Relay wiring. Runs now if the cluster is already up, and again from
        // initCluster() when the cluster starts later (settings file landing
        // after start()); idempotent per clusterSync instance.
        clusterRelayWirer = function () {
            if (!clusterSync || clusterSync._relayWired) return;
            var sync = clusterSync;
            sync._relayWired = true;
            var subscribeRelay = function () {
                // A sync whose startup failed was torn down and is being
                // retried as a fresh instance, which wires itself.
                if (sync.failed || clusterSync !== sync) return null;
                return sync.onMessage(handleRelayedMessage).then(function () {
                    return sync.onAuthDecision(handlePeerAuthDecision);
                });
            };
            sync.ready = sync.ready
                ? sync.ready.then(subscribeRelay).catch(function (err) {
                    server.logger.error("Cluster relay subscribe failed: " + err.message);
                })
                : subscribeRelay();
        };
        clusterRelayWirer();

        // ── async management commands (stats + DLQ) ───────────────────────
        // Handled outside applyAuthManagementCommand because they read the
        // store (promises) and never touch the settings document.
        // Returns null when the command is not one of ours.

        function attemptDlqLiveReplay (entry) {
            var realm = getRealm(entry.realm);
            var subscriptions = realm.subscriptions[entry.event];
            if (!subscriptions)
                return;
            for (var consumer in subscriptions) {
                var subscription = subscriptions[consumer];
                if ((subscription.consumer_id || subscription.name) !== entry.consumer)
                    continue;
                var consumerMeta = getConsumerMetaInfo(entry.realm, subscription.name);
                if (consumerMeta.socket)
                    replayDurableMessages(entry.realm, entry.event, subscription, consumerMeta);
                return;
            }
        }

        function handleAsyncManagementCommand (body) {
            var command = body.command;

            if (command === 'stats')
                return Promise.resolve({ok: true, stats: buildStats()});

            if (command !== 'dlq_list' && command !== 'dlq_replay' && command !== 'dlq_discard')
                return null;

            if (!server.store || typeof server.store.listDlq !== 'function')
                return Promise.resolve({ok: false, code: 501, message: 'Storage backend has no DLQ support'});

            if (command === 'dlq_list') {
                return server.store.listDlq(body.realm || null).then(function (entries) {
                    return {ok: true, realm: body.realm || null, entries: entries || []};
                });
            }

            var msgId = body.msg_id || body.msgId || body.id;
            if (!msgId)
                return Promise.resolve({ok: false, code: 400, message: 'msg_id is required'});

            if (command === 'dlq_discard') {
                return server.store.discardDlq(msgId, body.realm || null).then(function () {
                    return {ok: true, msg_id: msgId};
                });
            }

            // dlq_replay: re-enqueue the message for its consumer, remove it
            // from the DLQ, and nudge an online consumer immediately.
            return server.store.listDlq(body.realm || null).then(function (entries) {
                var entry = (entries || []).filter(function (candidate) {
                    return candidate.id === msgId;
                })[0];
                if (!entry)
                    return {ok: false, code: 404, message: 'DLQ message not found'};

                return server.store.enqueue(entry.realm, entry.event, {
                    consumer_id: entry.consumer,
                    payload: entry.message,
                    producer: entry.producer
                }).then(function (newMsgId) {
                    return server.store.discardDlq(entry.id, entry.realm).then(function () {
                        incMetric('tyo_mq_messages_queued_total', {realm: entry.realm});
                        attemptDlqLiveReplay(entry);
                        return {ok: true, msg_id: entry.id, new_msg_id: newMsgId};
                    });
                });
            });
        }

        // creating a new websocket then wait for connection
        io.sockets.on('connection', function(socket) {
            incMetric('tyo_mq_connections_total');
            server.logger.debug("Socket connected: " + socket.id + " ip=" + handshakeIp(socket.handshake));

            // Admission control: per-IP concurrent + connection-rate limits.
            // Rejected sockets are told why, then dropped — no handlers are
            // installed, and connectionAllowed registers nothing on reject.
            if (limiter.enabled()) {
                var clientIp = handshakeIp(socket.handshake);
                var admission = limiter.connectionAllowed(clientIp);
                if (!admission.ok) {
                    notifyRateLimited(socket, admission);
                    // Give the notice a moment to flush; no handlers are
                    // installed, so the socket is inert until it drops.
                    setTimeout(function () { socket.disconnect(true); }, 100);
                    return;
                }
                socket._tyoLimitIp = clientIp;
            }

            if (!isAuthEnabled()) {
                // Auth globally off — grant default realm immediately.
                socket.tyoAuth = {authenticated: true, realm: DEFAULT_REALM, role: 'both'};
            }
            // Auth is on but the client may connect to an open realm without a
            // token.  We assign the realm when AUTHENTICATION arrives (or when
            // they first register as PRODUCER/CONSUMER with realm in the payload).

            // Unauthenticated-socket GRACE. A socket that has not authenticated
            // into a realm that requires it within the grace window gets a final
            // AUTH_FAIL and a server-side disconnect ("io server disconnect",
            // which also stops that client's auto-reconnect). Without it, a
            // client whose token has expired reconnects on every broker restart,
            // fails AUTHENTICATION, and then sits connected-and-unauthenticated
            // for good — hilia-web accumulated 2 → 15 → 20 such zombies across
            // three restarts on 2026-11-16 because its wrapper's disconnect()
            // never reached socket.io. Honest clients authenticate in well under
            // a second; the AUTH_FAIL → rebuild path still fires first. Knob:
            // auth.unauthenticated_grace_ms (default 120 s; 0 disables).
            if (isAuthEnabled()) {
                var graceMs = unauthenticatedGraceMs();
                if (graceMs > 0) {
                    socket._tyoAuthGrace = setTimeout(function () {
                        socket._tyoAuthGrace = null;
                        if (socket.tyoAuth && socket.tyoAuth.authenticated) return;
                        // Cut off a socket that (a) tried a realm that needs a token
                        // (AUTHENTICATION with a bad token records _pendingRealm), or
                        // (b) was refused a guarded event. An idle socket in an open
                        // realm has done nothing wrong and is left alone.
                        var realmWanted = socket._pendingRealm || DEFAULT_REALM;
                        if (!socket._tyoRefusal && !isAuthRequiredForRealm(realmWanted)) return;
                        incMetric('tyo_mq_auth_grace_disconnect_total');
                        logAuthGraceDisconnect(socket, realmWanted, graceMs);
                        try { sendAuthFail(socket, 401, 'authentication grace expired (' + Math.round(graceMs / 1000) + ' s without a valid token)'); } catch (e) {}
                        try { socket.disconnect(true); } catch (e) {}
                    }, graceMs);
                    if (socket._tyoAuthGrace.unref) socket._tyoAuthGrace.unref();
                }
            }

            function currentRealmId () {
                return getSocketRealmId(socket);
            }

            function currentRealm () {
                return getSocketRealm(socket);
            }

            function authorize (eventName, roles) {
                if (!isAuthEnabled())
                    return true;

                if (!socket.tyoAuth || !socket.tyoAuth.authenticated) {
                    // If the socket is trying to reach a realm that has auth
                    // disabled, grant access to that realm without a token.
                    var desiredRealm = (socket._pendingRealm) || DEFAULT_REALM;
                    if (!isAuthRequiredForRealm(desiredRealm)) {
                        socket.tyoAuth = {authenticated: true, realm: desiredRealm, role: 'both'};
                        return true;
                    }
                    // Connection-authorization defaults: consumers are allowed
                    // in automatically when the realm requires no pre-shared
                    // key; producers when the realm waives acceptance.
                    if (roles && roles.length === 1) {
                        if (roles[0] === 'consumer' && !isKeyRequiredForRealm(desiredRealm)) {
                            socket.tyoAuth = {authenticated: true, realm: desiredRealm, role: 'consumer'};
                            return true;
                        }
                        if (roles[0] === 'producer' && !isAcceptanceRequiredForRealm(desiredRealm)) {
                            socket.tyoAuth = {authenticated: true, realm: desiredRealm, role: 'producer'};
                            return true;
                        }
                    }
                    socket._tyoRefusal = {code: 401, reason: 'authentication required'};
                    sendAuthFail(socket, 401, "Authentication required before " + eventName);
                    return false;
                }

                // Re-check: if realm auth requirement changed since login, honour the
                // new setting for the next event (existing session keeps its role).
                if (!isAuthRequiredForRealm(socket.tyoAuth.realm)) {
                    // Realm became open — keep auth status but don't block.
                    return true;
                }

                if (roles && roles.length > 0 && !roleAllows(socket.tyoAuth.role, roles)) {
                    socket._tyoRefusal = {code: 403, reason: "role '" + socket.tyoAuth.role + "' not allowed"};
                    sendAuthFail(socket, 403, "Role '" + socket.tyoAuth.role + "' is not allowed to send " + eventName);
                    return false;
                }

                return true;
            }

            // A refused guarded event is LOGGED (rate-limited per socket + reason,
            // never the payload or a token) and the ack says WHY. Both were
            // silent before: an iPhone whose reconnected socket never
            // re-authenticated had every SEALED_DELIVER refused with a bare
            // 401 for two minutes (2026-10-27) and the broker journal showed
            // nothing — a skipped action must always say why.
            var AUTH_REFUSAL_LOG_WINDOW_MS = 60 * 1000;
            function logAuthRefusal (eventName, refusal) {
                var key = eventName + '|' + refusal.code;
                socket._tyoRefusalLogAt = socket._tyoRefusalLogAt || {};
                var now = Date.now();
                if (socket._tyoRefusalLogAt[key] && now - socket._tyoRefusalLogAt[key] < AUTH_REFUSAL_LOG_WINDOW_MS)
                    return;
                socket._tyoRefusalLogAt[key] = now;
                server.logger.warn("Refused " + eventName + " from socket " + socket.id + ": " + refusal.reason
                    + " (code " + refusal.code + ")"
                    + (socket.tyoAuth && socket.tyoAuth.realm ? " realm='" + socket.tyoAuth.realm + "'" : " (unauthenticated socket)")
                    + " ip=" + handshakeIp(socket.handshake));
            }
            function onAuthorized (eventName, roles, handler) {
                socket.on(eventName, function () {
                    if (!authorize(eventName, roles)) {
                        var refusal = socket._tyoRefusal || {code: 401, reason: 'not authorized'};
                        logAuthRefusal(eventName, refusal);
                        // Fail FAST for request-response events: if the client emitted
                        // with an ack callback (last arg is a function), reply with a 401
                        // instead of silently dropping — otherwise the caller hangs until
                        // its own timeout (e.g. PREKEY_TAKE's 10s) with no signal at all.
                        // Fire-and-forget events (no callback) are still silently dropped.
                        var ack = arguments.length && typeof arguments[arguments.length - 1] === 'function'
                            ? arguments[arguments.length - 1] : null;
                        // The message keeps its historical prefix so clients matching on
                        // it still do; the suffix names the cause, and the code is 401
                        // (authenticate first) or 403 (wrong role).
                        if (ack) ack({ ok: false, code: refusal.code, message: 'not authorized for ' + eventName + ': ' + refusal.reason });
                        return;
                    }
                    handler.apply(this, arguments);
                });
            }

            // Registration quota (producers + consumers) per socket and per
            // realm. Counts on the admitting side are approximate per-socket
            // (re-registrations on the same connection count too) — the
            // realm-side count is exact.
            function registrationAdmitted () {
                var realmId = currentRealmId();
                if ((socket._tyoRegCount || 0) >= limiter.value(realmId, 'max_registrations_per_socket')) {
                    notifyRateLimited(socket, {reason: 'max_registrations_per_socket', retry_after: 60});
                    return false;
                }
                if (realmRegistrationCount(currentRealm()) >= limiter.value(realmId, 'max_registrations_per_realm')) {
                    notifyRateLimited(socket, {reason: 'max_registrations_per_realm', retry_after: 60});
                    return false;
                }
                socket._tyoRegCount = (socket._tyoRegCount || 0) + 1;
                return true;
            }

            var setupConsumer = function (consumer, consumerId) {
                // unlike producer, consumer doesn't need to know the status of the producer
                var consumerMeta = getConsumerMetaInfo(currentRealmId(), consumer);
                consumerMeta.id = consumerId || consumerMeta.id;
                consumerMeta.socket = socket.id;
                consumerMeta.online = true;
                return consumerMeta;
            };

            var setupProducer = function (producer, producerId) {
                // unlike producer, producer doesn't need to know the status of the producer
                var producerMeta = getProducerMetaInfo(currentRealmId(), producer);
                producerMeta.id = producerId || producerMeta.id;
                producerMeta.socket = socket.id;
                producerMeta.online = true;
                return producerMeta;
            };

            // Names this socket has registered as (via CONSUMER/PRODUCER). Used to
            // scope KEY_PUBLISH: a client may only publish a key under an identity
            // it actually owns on this connection.
            function registerIdentity (name) {
                socket._tyoIdentities = socket._tyoIdentities || new Set();
                socket._tyoIdentities.add(name);
                // The device is evidently back: the last push wake did its job, so
                // the NEXT offline message must get a fresh one. Without this a
                // device killed again inside the coalesce window got no wake at all.
                try { pushRegistry.resetCoalesce(currentRealmId(), name); } catch (e) { /* never block registration */ }
            }

            // Token-bound identity enforcement: when the connection
            // authenticated with a token carrying an `identity` claim
            // (socket.tyoAuth.identity, set by AUTHENTICATION for
            // identity-bearing validators such as jwks user tokens), the ONLY
            // name it may register is that identity. The gate lives at the two
            // registration call sites (CONSUMER / PRODUCER handlers) rather
            // than inside registerIdentity because by the time registerIdentity
            // runs, setupConsumer/setupProducer have already created realm-side
            // state and notified peers — the refusal must precede those side
            // effects. Connections whose auth carried no identity claim take
            // the `!bound` early return and are byte-for-byte unchanged.
            // Verify device_proof against the socket's outstanding challenge and the
            // account's device-1 bundle. Returns null when accepted, else {code, message}.
            function deviceProofRefusal (parts, proof) {
                var ch = socket._tyoDeviceChallenge;
                socket._tyoDeviceChallenge = null;                       // single use, pass or fail
                if (!proof || typeof proof !== 'object' || typeof proof.nonce !== 'string' || typeof proof.sig !== 'string' || proof.nonce.length > 128 || proof.sig.length > 128)
                    return {code: 403, message: 'device proof required (DEVICE_CHALLENGE, then device_proof {nonce, sig})'};
                if (!ch || ch.nonce !== proof.nonce || ch.account !== parts.account || ch.device !== parts.device || Date.now() > ch.expires)
                    return {code: 409, message: 'device challenge expired or unknown'};
                var realm = currentRealm();
                var bundle = realm.prekeys && Object.prototype.hasOwnProperty.call(realm.prekeys, parts.account) ? realm.prekeys[parts.account] : null;
                if (!bundle || !bundle.identity_key)
                    return {code: 409, message: 'publish the device-1 prekey bundle first'};
                return MultiDevice.verifyDevreg(bundle.identity_key, parts.account, parts.device, proof.nonce, proof.sig) ? null : {code: 403, message: 'device proof invalid'};
            }

            function identityBindingAllows (name, proof) {
                var bound = socket.tyoAuth && socket.tyoAuth.identity;
                // Multi-device: a linked device registers as `<account>.<N>` with
                // the ACCOUNT's token (N in 2..5). Device 1 is the bare name. A
                // device the phone has removed from the signed list is refused
                // regardless of the token (the token is per ACCOUNT, not per device).
                var parts = deviceNameParts(name);
                var listRefusal = deviceListRefusal(currentRealm(), parts.account, parts.device);
                if (listRefusal) {
                    server.logger.warn("Registration rejected: '" + name + "' — " + listRefusal + " (socket=" + socket.id + ")");
                    sendErrorMessage({message: listRefusal, code: 403});
                    return false;
                }
                // Proof of possession: REQUIRED for every linked device (any token
                // type), verified-when-present for device 1 (today's phones unchanged).
                if (parts.device !== 1 || (proof !== undefined && proof !== null)) {
                    var proofRefusal = deviceProofRefusal(parts, proof);
                    if (proofRefusal) {
                        server.logger.warn("Registration rejected: '" + name + "' — " + proofRefusal.message + " (socket=" + socket.id + ")");
                        sendErrorMessage({message: proofRefusal.message, code: proofRefusal.code});
                        return false;
                    }
                }
                if (!bound || name === bound)
                    return true;
                if (parts.device !== 1 && parts.account === bound)
                    return true;
                server.logger.warn("Registration rejected: '" + name + "' is not this connection's token identity (socket=" + socket.id + ")");
                sendErrorMessage({message: "identity not authorized by this connection's token", code: 403});
                return false;
            }

            function sendErrorMessage (msg) {
                sendErrorMessageById(socket.id, msg);
            }

            function sendErrorMessageById (id, msg) {
                server.send(id, 'ERROR', msg);
            }
            
            /**
             *  system message all CAPS
             * 
             * @param {*} event 
             * @param {*} producer 
             * @param {*} consumer 
             * @param {*} consumerId 
             */
            function subscribeMessage (event, producer, consumer, consumerId, scope, options) {
                var eventStr;
                options = options || {};

                server.logger.info("Consumer (name: " + consumer + ", id: " + socket.id + ") subscribing to event '" + event + "' from producer '" + producer + "'");

                eventStr = eventManager.toConsumerEvent(event, producer, scope != Constants.SCOPE_ALL);

                // id is the message subscriber's id
                // id = socket.id;

                // register consumer if it hasn't done so
                // NOTE: this PLAINTEXT pub/sub routing path is intentionally
                // OUTSIDE the token identity binding (identityBindingAllows):
                // it never adds to socket._tyoIdentities, so the E2EE surface
                // (KEY_PUBLISH / prekeys / sealed / push, all gated on
                // _tyoIdentities) is unaffected by a subscription under an
                // arbitrary consumer name. Binding plaintext subscriptions to
                // the token identity would be a separate, breaking policy.
                var consumerMeta = getConsumerMetaInfo(currentRealmId(), consumer);
                if (!consumerMeta.socket)
                    setupConsumer(consumer, consumerId);

                var subscription = getEventSubscriber(currentRealmId(), eventStr, consumer);
                // the subscription is neither confirmed or authorized
                subscription.id = consumerMeta.id;
                subscription.acked = false;
                subscription.name = consumer;
                subscription.durable = !!options.durable;
                // The durable-queue key. For a NAMED consumer it must be stable
                // across reconnects, so default to the name — not consumerMeta.id,
                // which is the socket id when the client sent no instance id: a
                // queue filled while the consumer was offline would then sit
                // under its OLD socket id and the re-SUBSCRIBE on the new socket
                // would dequeue under the new one, orphaning every held message
                // (found by the direct-routing offline test, 2026-11-15). Clients
                // that send consumer_id (the JS and Java clients send the name)
                // are unaffected.
                subscription.consumer_id = options.consumer_id
                    || (!isAnonymousName(consumer) ? consumer : (consumerMeta.id || consumer));
                subscription.ack_required = !!(options.ack || options.require_ack || options.requireAck || options.manual_ack || options.manualAck);
                subscription.ack_timeout_ms = parseDurationMs(
                    options.ack_timeout || options.ackTimeout || server.options.ack_timeout || server.options.ackTimeout,
                    30 * 1000
                );
                subscription.retry = options.retry || null;
                subscription.group = options.group || null;
                subscription.mode = options.mode === 'topic' ? 'topic' : null;

                if (subscription.mode === 'topic') {
                    // Index the pattern so produced events can be matched
                    // against it without scanning every subscription.
                    var topicRealm = currentRealm();
                    topicRealm.topicPatterns = topicRealm.topicPatterns || {};
                    topicRealm.topicPatterns[eventStr] = String(event).toLowerCase();
                }

                // Write-through to the durable routing table (named consumers
                // only — anonymous/socket-id consumers are transient).
                if (subscriptionStore && !isAnonymousName(consumer)) {
                    try {
                        subscriptionStore.put(currentRealmId(), eventStr, consumer, {
                            producer: producer, event: event, scope_all: scope == Constants.SCOPE_ALL,
                            durable: subscription.durable, ack_required: subscription.ack_required,
                            ack_timeout_ms: subscription.ack_timeout_ms, group: subscription.group,
                            mode: subscription.mode, consumer_id: subscription.consumer_id, retry: subscription.retry
                        });
                    } catch (e) { server.logger.warn('Subscription store write failed (in-memory only for this entry): ' + e.message); }
                }

                var subscribeTos;
                
                subscribeTos = consumerMeta.subscribeTos || new Set();

                // Both sets are idempotent, so record the link on EVERY
                // subscription, not only the first one to name this producer:
                // unsubscribeMessage decides whether the consumer→producer link
                // may be dropped by scanning the surviving subscriptions' sets,
                // and a second event from the same producer used to leave its
                // set empty (the guard below was `if (!subscribeTos.has(producer))`).
                subscribeTos.add(producer);
                subscription.subscribeTos.add(producer);
                
                var producerMeta;
                var status = true;
                if (producer !== Constants.ALL_PUBLISHERS) {
                    producerMeta = getProducerMetaInfo(currentRealmId(), producer);
                    sendSubscriptionMessageToProducer(eventStr, producerMeta, consumerMeta, status);
                }
                else {
                    for (var name in currentRealm().producers) {
                        if (name === consumer)
                            continue;

                        producerMeta = getProducerMetaInfo(currentRealmId(), name);
                        sendSubscriptionMessageToProducer(eventStr, producerMeta, consumerMeta, status);
                    }
                }

                if (subscription.durable)
                    server.logger.log("durable subscribe: '" + subscription.name + "' event='" + String(eventStr).slice(0, 80) + "' ack=" + (subscription.ack_required ? 'manual' : 'auto') + " in realm '" + currentRealmId() + "' (socket=" + socket.id + ")");
                replayDurableMessages(currentRealmId(), eventStr, subscription, consumerMeta);
            }

            /**
             * 
             * @param {*} eventStr 
             * @param {*} producerMeta 
             * @param {*} consumerMeta 
             * @param {*} status 
             */
            function sendSubscriptionMessageToProducer(eventStr, producerMeta, consumerMeta, status) {
                var consumer = consumerMeta.name;

                if (producerMeta.online) {
                    if (!producerMeta.subscribers.has(consumer))
                        producerMeta.subscribers.add(consumer);

                    sendSubscriptionMessageWithConsumerInfo(producerMeta, [eventStr], consumerMeta, status);

                    var subscription = getEventSubscriber(currentRealmId(), eventStr, consumer);

                    subscription.acked = true;
                    subscription.subscribeToId = producerMeta.id;

                    // @todo
                    // send subscription confirmation / rejection here
                    
                }
            }
            
            // send subscription message
            function sendSubscriptionMessage(events, producerMeta, consumerMeta, status) {
                if (producerMeta && producerMeta.id)
                    sendSubscriptionMessageWithConsumerInfo(producerMeta, events,consumerMeta, status);
            }

            // it seems the new updates weren't pushed to the remote repo
            function sendSubscriptionMessageWithConsumerInfo(producerMeta, events, consumerMeta, status) {
                if (status === null)
                    status = true;

                var onSubscribeEvent = eventManager.toOnSubscribeEvent(producerMeta.id);

                sendMessage(producerMeta.socket, 
                    onSubscribeEvent, 
                    {
                        name:consumerMeta.name, 
                        id:consumerMeta.id, 
                        socket:consumerMeta.socket, 
                        events:events, online:status
                    },
                    consumerMeta.name
                    );
            }

            /**
             * UNSUBSCRIBE (object form) — the inverse of subscribeMessage.
             *
             * Until 1.5.0 the handler keyed its delete by socket.id while
             * subscribeMessage stores by consumer NAME, so for every named
             * consumer it was a silent no-op: nothing removed, no ack, no log,
             * and every ended subscription leaked toward the realm cap. Found
             * by the Hilia lane (2026-11-10) building per-link topics that
             * must be released when a link ends. The object form takes exactly
             * what SUBSCRIBE takes and derives eventStr the same way, so
             * clients never compute broker-internal names.
             *
             * Removes the (eventStr, consumer) entry; drops the consumer→producer
             * link ONLY when no surviving subscription of that consumer still
             * references the producer (generateMessage routes on that link, and
             * one consumer may hold several events from one producer); clears
             * the producer's `subscribers` entry and the topic pattern when no
             * longer referenced; frees the limiter slot.
             */
            function unsubscribeMessage (event, producer, consumer, scope) {
                var realm = currentRealm();
                var eventStr = eventManager.toConsumerEvent(event, producer, scope != Constants.SCOPE_ALL);
                var subs = realm.subscriptions && realm.subscriptions[eventStr];
                if (!subs || !subs[consumer])
                    return {ok: false, reason: 'not_subscribed', event: eventStr};

                delete subs[consumer];
                if (subscriptionStore && !isAnonymousName(consumer)) {
                    try { subscriptionStore.del(currentRealmId(), eventStr, consumer); }
                    catch (e) { server.logger.warn('Subscription store delete failed: ' + e.message); }
                }
                if (Object.keys(subs).length === 0) {
                    delete realm.subscriptions[eventStr];
                    if (realm.topicPatterns)
                        delete realm.topicPatterns[eventStr];
                }

                var consumerMeta = realm.consumers && realm.consumers[consumer];
                var stillLinked = false;
                for (var es in realm.subscriptions) {
                    var other = realm.subscriptions[es][consumer];
                    if (other && other.subscribeTos && other.subscribeTos.has(producer)) {
                        stillLinked = true;
                        break;
                    }
                }
                if (!stillLinked) {
                    if (consumerMeta && consumerMeta.subscribeTos)
                        consumerMeta.subscribeTos.delete(producer);
                    var dropSubscriber = function (name) {
                        var pm = realm.producers && realm.producers[name];
                        if (!pm || !pm.subscribers)
                            return;
                        // A surviving wildcard (or direct) link keeps the entry.
                        if (consumerMeta && consumerMeta.subscribeTos
                            && (consumerMeta.subscribeTos.has(Constants.ALL_PUBLISHERS) || consumerMeta.subscribeTos.has(name)))
                            return;
                        pm.subscribers.delete(consumer);
                    };
                    if (producer === Constants.ALL_PUBLISHERS)
                        Object.keys(realm.producers || {}).forEach(dropSubscriber);
                    else
                        dropSubscriber(producer);
                }

                if (socket._tyoSubCount > 0)
                    socket._tyoSubCount -= 1;

                server.logger.info("Consumer '" + consumer + "' unsubscribed from event '" + event + "' of producer '" + producer + "' (socket " + socket.id + ")");
                return {ok: true, removed: 1, event: eventStr};
            }

            // subscribe message
            onAuthorized('SUBSCRIBE', ['consumer'], function (event) {
                if (limiter.enabled()) {
                    var realmId = currentRealmId();
                    if ((socket._tyoSubCount || 0) >= limiter.value(realmId, 'max_subscriptions_per_socket')) {
                        notifyRateLimited(socket, {reason: 'max_subscriptions_per_socket', retry_after: 60});
                        return;
                    }
                    if (realmSubscriptionCount(currentRealm()) >= limiter.value(realmId, 'max_subscriptions_per_realm')) {
                        notifyRateLimited(socket, {reason: 'max_subscriptions_per_realm', retry_after: 60});
                        return;
                    }
                    socket._tyoSubCount = (socket._tyoSubCount || 0) + 1;
                }

                if (typeof event === "string")
                    try {
                        event = JSON.parse(event);
                    }
                    catch (e) {
                        server.logger.warn("SUBSCRIBE: failed to parse event JSON: " + e);
                        return;
                    }
                if ((typeof event === 'object' && event.event)) {
                    var targetEvent;
                    var producer;
                    var consumer;
                    var id;
                    var scope;

                    producer = event.producer;
                    consumer = event.consumer;
                    id = event.id || socket.id;
                    targetEvent = event.event; 
                    producer = producer || Constants.ANONYMOUS;
                    consumer = consumer || Constants.ANONYMOUS;
                    scope = event.scope || Constants.SCOPE_DEFAULT;

                    subscribeMessage(targetEvent, producer, consumer, id, scope, {
                        durable: !!(event.durable || (event.options && event.options.durable)),
                        consumer_id: event.consumer_id || event.consumerId || undefined,
                        ack: !!(event.ack || event.require_ack || event.requireAck || (event.options && (event.options.ack || event.options.require_ack || event.options.requireAck))),
                        manual_ack: !!(event.manual_ack || event.manualAck || (event.options && (event.options.manual_ack || event.options.manualAck))),
                        ack_timeout: event.ack_timeout || event.ackTimeout || (event.options && (event.options.ack_timeout || event.options.ackTimeout)),
                        retry: event.retry || (event.options && event.options.retry) || null,
                        mode: event.mode || (event.options && event.options.mode) || null,
                        group: event.group || (event.options && event.options.group) || null
                    });

                    // can't do it in this scope, hasn't figured out why
                    // socket.on(event, function (data) {
                    //     self.logger.log('Received subscribed message: ' + event + ', data: ' + data);

                    //     for (var key in subscriptions[event]) {
                    //         if (subscriptions[event][key])
                    //             self.send(key, event, data);
                    //     }
                    // });
                }
                else {
                    var msg = "Message name should be a object";
                    if (server.logger) {
                        server.logger.warn("SUBSCRIBE: incorrect message format (event must be an object with .event): " + JSON.stringify(event));
                    }
                    sendErrorMessage(msg);
                }
            });

            /**
             * 
             */
            onAuthorized('UNSUBSCRIBE', ['consumer'], function (data, callback) {
                var ack = typeof callback === 'function' ? callback : function () {};
                if (typeof data === 'string') {
                    var parsed = null;
                    try { parsed = JSON.parse(data); } catch (e) { /* a raw eventStr, not JSON */ }
                    if (parsed && typeof parsed === 'object')
                        data = parsed;
                }
                if (typeof data === 'string') {
                    // Legacy form: the raw broker eventStr, keyed by socket id.
                    // Kept as it was so nothing that relied on it changes; it only
                    // ever matched unnamed (socket-id) consumers.
                    var subscriptions = currentRealm().subscriptions;
                    if (subscriptions[data] && subscriptions[data][socket.id]) {
                        delete subscriptions[data][socket.id];
                        ack({ok: true, removed: 1, event: data});
                        return;
                    }
                    ack({ok: false, reason: 'not_subscribed', event: data});
                    return;
                }
                if (!data || typeof data !== 'object' || !data.event) {
                    server.logger.warn("UNSUBSCRIBE: incorrect message format (event must be an object with .event)");
                    ack({ok: false, reason: 'bad_request'});
                    return;
                }
                var result = unsubscribeMessage(
                    data.event,
                    data.producer || Constants.ANONYMOUS,
                    data.consumer || Constants.ANONYMOUS,
                    data.scope || Constants.SCOPE_DEFAULT
                );
                if (!result.ok)
                    server.logger.info("UNSUBSCRIBE: " + result.reason + " — event '" + data.event + "' producer '" + (data.producer || Constants.ANONYMOUS) + "' consumer '" + (data.consumer || Constants.ANONYMOUS) + "' (socket " + socket.id + ")");
                ack(result);
            });

            /**ƒ
             * 
             */

            onAuthorized('DEBUG', [], function (data) {
                if (server.logger)
                    server.logger.log('Received DEBUG message: ' + data);
            });

            onAuthorized('ACK', ['consumer'], function (message, callback) {
                if (typeof message === 'string')
                    try {
                        message = JSON.parse(message);
                    }
                    catch (e) {
                        var parseFail = {ok: false, code: 400, message: 'Invalid ACK JSON'};
                        socket.emit('ACK_FAIL', parseFail);
                        if (callback) callback(parseFail);
                        return;
                    }

                var msgId = message && (message.msgId || message.msg_id || message.id);
                if (!msgId) {
                    var missing = {ok: false, code: 400, message: 'ACK requires msgId'};
                    socket.emit('ACK_FAIL', missing);
                    if (callback) callback(missing);
                    return;
                }

                var pending = pendingAcks[msgId];
                if (!pending) {
                    var unknown = {ok: false, code: 404, message: 'Pending ACK not found'};
                    socket.emit('ACK_FAIL', unknown);
                    if (callback) callback(unknown);
                    return;
                }

                if (pending.socket !== socket.id) {
                    var forbidden = {ok: false, code: 403, message: 'ACK does not belong to this socket'};
                    socket.emit('ACK_FAIL', forbidden);
                    if (callback) callback(forbidden);
                    return;
                }

                clearTimeout(pending.timer);
                delete pendingAcks[msgId];
                server.store.ack(msgId).then(function () {
                    var ok = {ok: true, msgId: msgId};
                    socket.emit('ACK_OK', ok);
                    if (callback) callback(ok);
                }).catch(function (err) {
                    var fail = {ok: false, code: 500, message: err.message};
                    socket.emit('ACK_FAIL', fail);
                    if (callback) callback(fail);
                });
            });

            /**
             * DISCONNECT from server
             */

             onAuthorized('QUIT', [], function (id) {
                if (id === socket.id)
                    socket.disconnect();
             });

            /**
             * Relay message from producer to consumer
             * the message has to an object containing event, message and producer name
             */

            function handleProduce(obj) {
                // A produced message must name its event (a string, or {event}).
                // Routing used to throw on anything else (tyo-mq-protocol
                // toEventString) — and a reassembled PRODUCE_CHUNK message that
                // parsed as JSON but had no event took the whole broker process
                // down with it (found 2026-11-24). Validate, and never let a
                // routing exception escape a client's frame.
                var ev = obj && typeof obj === 'object' ? obj.event : undefined;
                var evOk = typeof ev === 'string' ? ev.length > 0 : !!(ev && typeof ev === 'object' && typeof ev.event === 'string' && ev.event);
                if (!evOk) {
                    server.logger.warn("PRODUCE refused: message has no event name (socket=" + socket.id + ")");
                    sendErrorMessage({message: 'PRODUCE: event (string or {event}) is required', code: 400});
                    return;
                }
                // Route via the shared core (also used by POST /pub). The socket
                // path passes setupProducer so the producer name is bound to this
                // live socket for onConnect notifications.
                var result;
                try {
                    result = routeProducedMessage(currentRealmId(), obj, setupProducer);
                } catch (e) {
                    server.logger.error("PRODUCE: routing threw for event '" + (typeof ev === 'string' ? ev : ev.event).slice(0, 80) + "' (socket=" + socket.id + "): " + (e && e.stack || e));
                    sendErrorMessage({message: 'PRODUCE: internal error routing the message', code: 500});
                    return;
                }
                if (result && result.ok === false)
                    sendErrorMessage({message: result.message, code: result.code});
            }

            onAuthorized('PRODUCE', ['producer'], function (msg) {
                if (limiter.enabled()) {
                    var verdict = limiter.produceAllowed(socket.id, currentRealmId(), approxPayloadBytes(msg));
                    if (!verdict.ok) {
                        notifyRateLimited(socket, verdict);
                        return;
                    }
                }

                let obj;
                if (typeof msg === "string")
                    try {
                        obj = JSON.parse(msg);
                    }
                    catch (e) {
                        server.logger.warn("PRODUCE: failed to parse message JSON: " + msg);
                        return;
                    }
                else
                    obj = msg;

                handleProduce(obj);
            });

            /**
             * Handle one chunk of a large message.
             * When all chunks arrive the reassembled message is processed via handleProduce.
             */
            onAuthorized('PRODUCE_CHUNK', ['producer'], function (chunk) {
                if (typeof chunk === 'string')
                    try { chunk = JSON.parse(chunk); }
                    catch (e) { server.logger.warn("PRODUCE_CHUNK: failed to parse JSON: " + e); return; }

                // Chunks count against the byte budget as they arrive, so a
                // large transfer cannot dodge the limiter until reassembly.
                if (limiter.enabled()) {
                    var chunkVerdict = limiter.produceAllowed(socket.id, currentRealmId(),
                        approxPayloadBytes(chunk && chunk.data));
                    if (!chunkVerdict.ok) {
                        notifyRateLimited(socket, chunkVerdict);
                        return;
                    }
                }

                // Field validation (see the guards above).
                if (!chunk || typeof chunk.transferId !== 'string' || !chunk.transferId || chunk.transferId.length > 64 ||
                    !Number.isInteger(chunk.total) || chunk.total < 1 || chunk.total > CHUNK_MAX_TOTAL ||
                    !Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.total ||
                    typeof chunk.data !== 'string' || chunk.data.length > CHUNK_MAX_PART_LEN) {
                    server.logger.warn("PRODUCE_CHUNK refused: malformed chunk (transferId/total≤" + CHUNK_MAX_TOTAL + "/index/data≤" + CHUNK_MAX_PART_LEN + ") from socket=" + socket.id);
                    sendErrorMessage({message: 'PRODUCE_CHUNK: malformed chunk (total must be 1..' + CHUNK_MAX_TOTAL + ', index in range, data a string ≤ ' + CHUNK_MAX_PART_LEN + ' chars)', code: 400});
                    return;
                }
                var nowMs = Date.now();
                sweepStaleTransfers(socket.id, nowMs);
                var key = socket.id + ':' + chunk.transferId;
                var stats = chunkStats(socket.id);

                if (!pendingChunks[key]) {
                    if (stats.count >= CHUNK_MAX_TRANSFERS) {
                        server.logger.warn("PRODUCE_CHUNK refused: " + stats.count + " transfers already in flight on socket=" + socket.id);
                        sendErrorMessage({message: 'PRODUCE_CHUNK: too many concurrent transfers (max ' + CHUNK_MAX_TRANSFERS + ')', code: 429});
                        return;
                    }
                    pendingChunks[key] = { parts: new Array(chunk.total), received: 0, total: chunk.total, bytes: 0, updatedAt: nowMs };
                    stats.count++;
                }

                var transfer = pendingChunks[key];
                if (transfer.total !== chunk.total) {
                    server.logger.warn("PRODUCE_CHUNK refused: total changed mid-transfer on socket=" + socket.id);
                    dropTransfer(key, socket.id);
                    sendErrorMessage({message: 'PRODUCE_CHUNK: total changed mid-transfer; transfer dropped', code: 400});
                    return;
                }
                if (transfer.parts[chunk.index] !== undefined) {   // duplicate part: ignore, never double-count
                    transfer.updatedAt = nowMs;
                    return;
                }
                if (stats.bytes + chunk.data.length > CHUNK_MAX_PENDING_BYTES) {
                    server.logger.warn("PRODUCE_CHUNK refused: pending bytes would exceed " + CHUNK_MAX_PENDING_BYTES + " on socket=" + socket.id + "; transfer dropped");
                    dropTransfer(key, socket.id);
                    sendErrorMessage({message: 'PRODUCE_CHUNK: too much data buffered for this connection; transfer dropped', code: 413});
                    return;
                }
                transfer.parts[chunk.index] = chunk.data;
                transfer.received++;
                transfer.bytes += chunk.data.length;
                transfer.updatedAt = nowMs;
                stats.bytes += chunk.data.length;

                if (transfer.received === chunk.total) {
                    dropTransfer(key, socket.id);
                    var fullStr = transfer.parts.join('');
                    var assembled;
                    try {
                        assembled = JSON.parse(fullStr);
                    } catch (e) {
                        server.logger.warn("PRODUCE_CHUNK: failed to parse reassembled message: " + e);
                        return;
                    }
                    handleProduce(assembled);
                }
            });

            /**
             * On a consumer is ready
             */

            onAuthorized('CONSUMER', ['consumer'], function (consumer) {
                if (limiter.enabled() && !registrationAdmitted())
                    return;

                if (typeof consumer === "string")
                    try {
                        consumer = JSON.parse(consumer);
                    }
                    catch (e) {
                        server.logger.warn("CONSUMER: failed to parse JSON: " + consumer);
                        return;
                    }

                if (typeof consumer.name !== "string") {
                    server.logger.warn("CONSUMER: missing or non-string name field: " + JSON.stringify(consumer));
                    sendErrorMessage({message: "Incorrect consumer's name", code: -1});
                    return;
                }

                if (!identityBindingAllows(consumer.name, consumer.device_proof))
                    return;

                // Enforce the realm's anonymous policy: unnamed (ANONYMOUS / no
                // app_id) consumers are only accepted where the realm allows them
                // (the open 'default' realm by default; named realms must opt in via
                // allow_anonymous).
                if (isAnonymousName(consumer.name) && !isAnonymousAllowed(currentRealmId())) {
                    server.logger.warn("ANONYMOUS consumer rejected in realm '" + currentRealmId() + "' — anonymous consumers are not allowed here.");
                    sendErrorMessage({message: "Anonymous consumers are not allowed in realm '" + currentRealmId() + "'. Set a unique app_id per broker/instance.", code: -4});
                    socket.disconnect();
                    return;
                }

                // Same-name re-registration: an existing socket is already registered
                // under this name. DISPLACE it by default (the same identity reclaiming
                // its slot) and reject ONLY on positive evidence of two genuinely distinct
                // instances sharing a name.
                //
                // Why displace-by-default: the existing socket may look connected yet be
                // HALF-OPEN. A client whose event loop stalled (missed heartbeats — e.g. a
                // Node process doing heavy work) is dropped by the broker only after
                // pingTimeout, but its socket.io layer often RECONNECTS first — so the
                // reconnect arrives while the dead socket still reads `.connected === true`
                // here. Rejecting it is fatal: the broker's socket.disconnect() below is a
                // SERVER-initiated close, which socket.io-client surfaces as
                // "io server disconnect" and then does NOT auto-reconnect — the client is
                // wedged until its process (or the broker) is restarted. It also leaves the
                // identity → socket mapping pinned to the dead socket, so the next
                // SEALED_DELIVER emits to it, is reported 'online', and is silently lost.
                //
                // A genuine duplicate is two DISTINCT instances: both present a real,
                // instance-unique id (NOT the name echoed back as consumer_id) and those
                // ids differ. A reconnect resends the SAME id (e.g. the Java client's
                // per-instance UUID); a default client sends id === name. Both are the same
                // identity and must displace, not be rejected. (Unnamed clients mint unique
                // ANONYMOUS-<uuid> names and never reach here; the producer path at
                // setupProducer already does last-writer-wins for the same reason.)
                var existingMeta = currentRealm().consumers[consumer.name];
                if (existingMeta && existingMeta.socket && existingMeta.socket !== socket.id) {
                    var existingSocket = io.sockets.sockets.get(existingMeta.socket);
                    if (existingSocket && existingSocket.connected) {
                        var incomingId = consumer.id;
                        var incomingIsInstanceId = incomingId && incomingId !== consumer.name;
                        var existingIsInstanceId = existingMeta.id && existingMeta.id !== consumer.name;
                        var isDistinctInstance = incomingIsInstanceId && existingIsInstanceId
                            && incomingId !== existingMeta.id;
                        if (isDistinctInstance) {
                            server.logger.critical("DUPLICATE CONSUMER: '" + consumer.name + "' already registered (id=" + existingMeta.id + ", socket " + existingMeta.socket + ") by a distinct instance (id=" + incomingId + "). Rejecting new socket " + socket.id + " — check app_id configuration.");
                            // Tell the HOLDER too. Until now only the rejected newcomer
                            // learned anything (ERROR -3); the live holder had no signal
                            // that a distinct instance just tried to take its identity.
                            // That signal is what a client needs to warn "this account is
                            // active on another device" honestly — and it is the only
                            // broker-visible trace of an identity backup restored onto a
                            // second phone, which otherwise fails silently (same identity
                            // key, so no key-change alert ever fires). Opaque ids only:
                            // no address, no token material.
                            try {
                                existingSocket.emit('DUPLICATE_REGISTRATION', {
                                    name: consumer.name,
                                    realm: currentRealmId(),
                                    rejected_id: incomingId,
                                    rejected_socket: socket.id,
                                    at: new Date().toISOString()
                                });
                            } catch (e) { /* holder gone mid-flight; nothing to tell */ }
                            sendErrorMessage({message: "Duplicate consumer name: '" + consumer.name + "' is already registered by another instance. Use a unique app_id per broker/instance.", code: -3});
                            socket.disconnect();
                            return;
                        }
                        server.logger.warn("Consumer '" + consumer.name + "' re-registered (id=" + incomingId + "): displacing stale socket " + existingMeta.socket + " with " + socket.id + ".");
                        // The displaced socket's disconnect handler nulls meta.socket only
                        // when it still equals the displaced socket's id — setupConsumer
                        // below then sets meta.socket to this socket, so the fresh mapping
                        // survives regardless of disconnect-handler ordering.
                        try { existingSocket.disconnect(true); } catch (e) {}
                    }
                }

                server.logger.log("Consumer joined: name='" + consumer.name + "'  socket=" + socket.id);

                var event;
                var message = {event: 'CONNECT', socket: socket.id};
                let consumerMeta = setupConsumer(consumer.name, consumer.id || socket.id);
                registerIdentity(consumer.name);
                message.id = consumerMeta.id;
                let subscribedTos = consumerMeta.subscribeTos;
                if (subscribedTos && subscribedTos.size > 0) {
                    let producers = Array.from(subscribedTos);
                    producers.forEach(function (producerName) {
                        var producerMeta = getProducerMetaInfo(currentRealmId(), producerName);

                        if (producerMeta && producerMeta.socket) {
                            message.consumer = consumer.name;
                            event = eventManager.toOnConnectEvent(producerMeta.id);
                            server.logger.debug("Notifying producer '" + producerName + "' of consumer reconnect — event: " + event);
                            sendMessage(producerMeta.socket, event, message, consumer.name);
                        }
                    });
                }
            });

            /**
             * On producer is ready
             */
            onAuthorized('PING', [], function (msg, callback) {
                server.logger.debug("PING from " + socket.id + ": " + JSON.stringify(msg));
                if (callback) {
                    const response = Object.assign({}, msg, { pong: "PONG", timestamp: new Date().toISOString() });
                    callback(JSON.stringify(response));
                }
            });

            onAuthorized('PRODUCER', ['producer'], function (msg) {
                if (limiter.enabled() && !registrationAdmitted())
                    return;

                let producer;
                if (typeof msg === "string")
                    try {
                        producer = JSON.parse(msg);
                    }
                    catch (e) {
                        server.logger.warn("PRODUCER: failed to parse JSON: " + msg);
                        return;
                    }
                else
                    producer = msg;

                if (typeof producer.name !== "string") {
                    server.logger.warn("PRODUCER: missing or non-string name field: " + JSON.stringify(producer));
                    sendErrorMessage({message: "Incorrect producer's name", code: -1});
                    return;
                }

                if (!identityBindingAllows(producer.name, producer.device_proof))
                    return;

                // Enforce the realm's anonymous policy for unnamed producers too.
                if (isAnonymousName(producer.name) && !isAnonymousAllowed(currentRealmId())) {
                    server.logger.warn("ANONYMOUS producer rejected in realm '" + currentRealmId() + "' — anonymous producers are not allowed here.");
                    sendErrorMessage({message: "Anonymous producers are not allowed in realm '" + currentRealmId() + "'. Set a unique app_id per broker/instance.", code: -4});
                    socket.disconnect();
                    return;
                }

                var producerName = producer.name;
                var producerId = producer.id || socket.id;

                server.logger.log("Producer joined: name='" + producer.name + "'  socket=" + socket.id + "  id=" + producerId);
                // var producerMeta = getProducerMetaInfo(producerName);

                /**
                 * @todo
                 * 
                 *  Already a producer with such a name exists
                 */
                // if (producerMeta) {
                //     // @todo
                //     socket.disconnect();
                //     return;
                // }

                var producerMeta = getProducerMetaInfo(currentRealmId(), producerName); // producers[producerName] = producers[producerName] || {subscribers: new Set()};
                var resendSubscriptionMessage = false;
                if (producer.default_ttl !== undefined)
                    producerMeta.default_ttl = producer.default_ttl;

                if (producerMeta.id && producerMeta.id !== producerId) {
                    sendErrorMessageById(producerMeta.id, "The same producer newly joined");

                    // try {
                    //     if (producerMeta.socket)
                    //         producerMeta.socket.disconnect();
                    // }
                    // catch (err) {
                    //     server.logger.error("Failed to disconnect previous joind producer: " + producerMeta.id);
                    // }

                    resendSubscriptionMessage = true;
                }

                setupProducer(producerName, producerId);
                registerIdentity(producerName);

                // in case the consumer connect before producer is ready
                var ids = getSubscribersByProducer(currentRealmId(), producerName);

                var event;
                var message = {event: 'CONNECT', socket: socket.id};

                for (var id in ids) {
                    var obj = ids[id];
                    var consumer = obj.name;
                    var events = [];

                    var consumerMeta = getConsumerMetaInfo(currentRealmId(), consumer);

                    if (!producerMeta.subscribers.has(consumer))
                        producerMeta.subscribers.add(consumer);
                    
                    Array.from(obj.events).forEach(function (event) {
                        var subscription = getEventSubscriber(currentRealmId(), event, consumer);

                        if (resendSubscriptionMessage || !subscription.acked) {
                            events.push(event);

                            subscription.acked = true;
                            subscription.subscribeToId = socket.id;
                        }
                    });

                    if (events.length > 0) {
                        sendSubscriptionMessage(events, producerMeta, consumerMeta, consumerMeta.online);
                    }

                    // now we send the producer online message to the consumer(s)
                    message.producer = producerName;
                    event = eventManager.toOnConnectEvent(consumerMeta.id);
                    server.logger.log("Producer '" + producerName + "' online — notifying consumer '" + consumer + "' via event: " + event);
                    if (consumerMeta.socket)
                        sendMessage(consumerMeta.socket, event, message, producerName);
                    else
                        server.logger.debug("Trying to inform consumer (" + consumerMeta.name + ") that producer (" + producerName + ") is online but it seems the consumer is offline");
                }

            });

            /**
             * E2EE public-key directory (E2EE.md) — discovery only, never a trust
             * anchor. A client publishes its own public key under a name it has
             * itself registered as CONSUMER/PRODUCER on this connection; any
             * registered client may look up a peer's published keys. The broker
             * stores and relays public keys only — it never sees a private key.
             */

            onAuthorized('KEY_PUBLISH', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try {
                        obj = JSON.parse(msg);
                    }
                    catch (e) {
                        server.logger.warn("KEY_PUBLISH: failed to parse JSON: " + msg);
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                var identity = obj.identity || obj.name;
                var publicKey = obj.public_key || obj.publicKey;
                var keyId = obj.key_id || obj.keyId || obj.kid || 'default';
                var alg = obj.alg || 'ecdh-es-p256-a256gcm';

                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity is required'});
                    return;
                }
                if (typeof publicKey !== 'string' || !publicKey) {
                    if (callback) callback({ok: false, code: 400, message: 'public_key is required'});
                    return;
                }
                // Directory entries are tiny by nature (a base64 P-256 point is
                // ~88 chars), so oversized fields are either a bug or an attempt
                // to balloon broker memory — reject both outright.
                if (publicKey.length > Constants.E2EE_MAX_PUBLIC_KEY_LENGTH) {
                    if (callback) callback({ok: false, code: 400, message: 'public_key exceeds ' + Constants.E2EE_MAX_PUBLIC_KEY_LENGTH + ' characters'});
                    return;
                }
                if (typeof keyId !== 'string' || keyId.length > Constants.E2EE_MAX_KEY_ID_LENGTH) {
                    if (callback) callback({ok: false, code: 400, message: 'key_id must be a string of at most ' + Constants.E2EE_MAX_KEY_ID_LENGTH + ' characters'});
                    return;
                }
                if (typeof alg !== 'string' || alg.length > Constants.E2EE_MAX_KEY_ID_LENGTH) {
                    if (callback) callback({ok: false, code: 400, message: 'alg must be a string of at most ' + Constants.E2EE_MAX_KEY_ID_LENGTH + ' characters'});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(identity)) {
                    server.logger.warn("KEY_PUBLISH rejected: '" + identity + "' is not a name registered on this connection (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: "identity '" + identity + "' is not registered on this connection"});
                    return;
                }

                var realm = currentRealm();
                realm.keys = realm.keys || {};
                var list = realm.keys[identity] = realm.keys[identity] || [];
                var idx = -1;
                for (var i = 0; i < list.length; i++) {
                    if (list[i].key_id === keyId) { idx = i; break; }
                }
                // Cap distinct key_ids per identity: rotation needs a handful of
                // concurrent keys at most; anything more is unbounded growth.
                if (idx < 0 && list.length >= Constants.E2EE_MAX_KEYS_PER_IDENTITY) {
                    if (callback) callback({ok: false, code: 429, message: 'identity already has ' + Constants.E2EE_MAX_KEYS_PER_IDENTITY + ' published keys — republish an existing key_id or rotate'});
                    return;
                }
                var entry = {key_id: keyId, alg: alg, public_key: publicKey, updated_at: new Date().toISOString()};
                if (idx >= 0)
                    list[idx] = entry;
                else
                    list.push(entry);

                // In a cluster, mirror so a KEY_LOOKUP on any peer node finds it.
                mirrorKeyDirectoryToCluster(currentRealmId(), identity, list);

                server.logger.log("KEY_PUBLISH: '" + identity + "' published key_id='" + keyId + "' in realm '" + currentRealmId() + "'");
                if (callback) callback({ok: true});
            });

            onAuthorized('KEY_LOOKUP', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try {
                        obj = JSON.parse(msg);
                    }
                    catch (e) {
                        if (callback) callback({keys: []});
                        return;
                    }
                else
                    obj = msg || {};

                var identity = obj.identity || obj.name;
                var realm = currentRealm();
                var keys = (identity && realm.keys && realm.keys[identity]) || [];
                if (callback) callback({keys: keys});
            });

            /**
             * Signal prekey directory (secure-chat) — X3DH bundle distribution.
             * A client publishes its own bundle (identity key + signed prekey +
             * a pool of one-time prekeys) under a name it has registered on this
             * connection; a peer TAKEs the bundle to start a session, atomically
             * consuming ONE one-time prekey so no two sessions reuse it. Public
             * material only — the broker never sees a private key.
             *
             * Single-node / in-memory: the consume-once is atomic on this
             * broker's event loop. A multi-node cluster would need the one-time
             * pool in a shared Redis list (LPOP) — NOT the last-writer-wins doc
             * sync used for public keys — so this directory is intentionally
             * node-local for now (the TW brokers run single-node).
             */

            var prekeyFieldOk = function (v) {
                return typeof v === 'string' && v.length > 0 && v.length <= Constants.E2EE_MAX_PUBLIC_KEY_LENGTH;
            };

            onAuthorized('PREKEY_PUBLISH', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                var identity = obj.identity || obj.name;
                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity is required'});
                    return;
                }
                // Multi-device: `device` (absent = 1) selects the per-device bundle.
                // `identity` may be the account or already the `<account>.<N>` name.
                var pubParts = deviceNameParts(identity);
                var pubDevice = obj.device !== undefined ? Number(obj.device) : pubParts.device;
                if (!Number.isInteger(pubDevice) || pubDevice < 1 || pubDevice > DEVICE_MAX || (pubParts.device !== 1 && pubParts.device !== pubDevice)) {
                    if (callback) callback({ok: false, code: 400, message: 'device must be an integer 1..' + DEVICE_MAX + ' and agree with the identity name'});
                    return;
                }
                identity = directoryKeyFor(pubParts.account, pubDevice);
                var pubRefusal = deviceListRefusal(currentRealm(), pubParts.account, pubDevice);
                if (pubRefusal) {
                    server.logger.warn("PREKEY_PUBLISH rejected: '" + identity + "' — " + pubRefusal + " (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: pubRefusal});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(identity)) {
                    server.logger.warn("PREKEY_PUBLISH rejected: '" + identity + "' is not registered on this connection (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: "identity '" + identity + "' is not registered on this connection"});
                    return;
                }
                // Required static material: X3DH (identity key + signed prekey)
                // AND PQXDH (a signed Kyber prekey). All are opaque base64 blobs —
                // the broker stores/serves them and never inspects the crypto.
                if (!prekeyFieldOk(obj.identity_key)
                    || !prekeyFieldOk(obj.signed_prekey) || !prekeyFieldOk(obj.signed_prekey_sig)
                    || !prekeyFieldOk(obj.kyber_prekey) || !prekeyFieldOk(obj.kyber_prekey_sig)) {
                    if (callback) callback({ok: false, code: 400, message: 'identity_key, signed_prekey (+sig) and kyber_prekey (+sig) are required (base64, <= ' + Constants.E2EE_MAX_PUBLIC_KEY_LENGTH + ' chars)'});
                    return;
                }
                // One-time prekeys are {id, key}: the id must travel so the
                // recipient can look up the matching private key on decrypt.
                var oneTime = Array.isArray(obj.one_time_prekeys) ? obj.one_time_prekeys : [];
                if (oneTime.length > Constants.PREKEY_PUBLISH_BATCH_MAX) {
                    if (callback) callback({ok: false, code: 400, message: 'one_time_prekeys exceeds ' + Constants.PREKEY_PUBLISH_BATCH_MAX + ' per publish'});
                    return;
                }
                var cleanedOneTime = [];
                for (var i = 0; i < oneTime.length; i++) {
                    var e = oneTime[i];
                    if (!e || !Number.isFinite(Number(e.id)) || !prekeyFieldOk(e.key)) {
                        if (callback) callback({ok: false, code: 400, message: 'each one-time prekey must be {id: integer, key: base64 <= ' + Constants.E2EE_MAX_PUBLIC_KEY_LENGTH + ' chars}'});
                        return;
                    }
                    cleanedOneTime.push({id: Number(e.id), key: e.key});
                }

                var realm = currentRealm();
                realm.prekeys = realm.prekeys || {};
                var bundle = realm.prekeys[identity];
                // A publish whose identity key differs from the stored bundle means a
                // NEW identity re-registered under this name (a reinstall / pm-clear).
                // The prior identity's signed-prekey and one-time material is dead — the
                // new client no longer holds those private keys — so EVICT the old
                // bundle rather than append to it. Otherwise a fresh contact's
                // PREKEY_TAKE can hand out a stale one-time prekey (or a stale signed
                // prekey) and the recipient fails with "invalid PreKey message:
                // decryption failed". A same-identity republish (e.g. the
                // signed-prekey-only reload) keeps its existing one-time pool.
                if (!bundle || (bundle.identity_key && bundle.identity_key !== obj.identity_key)) {
                    bundle = realm.prekeys[identity] = { one_time: [] };
                }
                // Static parts are replaced (identity / signed-prekey / kyber
                // rotation); one-time prekeys are APPENDED to the pool, capped.
                bundle.identity_key = obj.identity_key;
                bundle.registration_id = Number(obj.registration_id) || 0;
                bundle.device_id = Number(obj.device_id) || 1;
                bundle.signed_prekey_id = Number(obj.signed_prekey_id) || 0;
                bundle.signed_prekey = obj.signed_prekey;
                bundle.signed_prekey_sig = obj.signed_prekey_sig;
                bundle.kyber_prekey_id = Number(obj.kyber_prekey_id) || 0;
                bundle.kyber_prekey = obj.kyber_prekey;
                bundle.kyber_prekey_sig = obj.kyber_prekey_sig;
                bundle.updated_at = new Date().toISOString();
                bundle.one_time = bundle.one_time.concat(cleanedOneTime).slice(0, Constants.PREKEY_POOL_MAX);

                // Mirror to the durable store so this bundle survives a restart
                // (best-effort — the in-memory directory is authoritative for this
                // run; a store failure must never fail the publish).
                if (prekeyStore) {
                    try { prekeyStore.putBundle(currentRealmId(), identity, bundle); }
                    catch (e) { server.logger.warn("PREKEY_PUBLISH: durable mirror failed for '" + identity + "': " + e.message); }
                }

                if (clusterSync)
                    server.logger.warn("PREKEY_PUBLISH: prekey directory is node-local; a multi-node cluster needs a shared Redis pool (not yet implemented).");
                server.logger.log("PREKEY_PUBLISH: '" + identity + "' bundle updated in realm '" + currentRealmId() + "' (pool=" + bundle.one_time.length + ")");
                if (callback) callback({ok: true, one_time_available: bundle.one_time.length});
            });

            /**
             * SEALED_CERT_REQUEST: issue a Signal sealed-sender certificate
             * binding an owned identity + its public identity key to a
             * short-lived, broker-signed SenderCertificate. Only public
             * material in, only public material out — the broker never sees
             * a private key. 501s when this broker has no sealed-sender
             * signing material configured (TYO_MQ_SEALED_SERVER_CERT/KEY).
             */
            onAuthorized('SEALED_CERT_REQUEST', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                if (!SealedSender.isConfigured(sealedConfig)) {
                    if (callback) callback({ok: false, code: 501, message: 'sealed sender not configured on this broker'});
                    return;
                }
                var identity = obj.identity || obj.name;
                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity required'});
                    return;
                }
                // Multi-device: a cert for (account, device N) is minted only for the
                // socket registered as `<account>.<N>` (device 1 = the bare name) —
                // never on the requested device id alone.
                var certParts = deviceNameParts(identity);
                var certDevice = obj.device_id !== undefined ? Number(obj.device_id) : certParts.device;
                if (!Number.isInteger(certDevice) || certDevice < 1 || certDevice > DEVICE_MAX || (certParts.device !== 1 && certParts.device !== certDevice)) {
                    if (callback) callback({ok: false, code: 400, message: 'device_id must be an integer 1..' + DEVICE_MAX + ' and agree with the identity name'});
                    return;
                }
                identity = certParts.account;
                var certName = directoryKeyFor(identity, certDevice);
                var certRefusal = deviceListRefusal(currentRealm(), identity, certDevice);
                if (certRefusal) {
                    server.logger.warn("SEALED_CERT_REQUEST rejected: '" + certName + "' — " + certRefusal + " (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: certRefusal});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(certName)) {
                    server.logger.warn("SEALED_CERT_REQUEST rejected: '" + certName + "' is not registered on this connection (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: 'identity not registered on this connection'});
                    return;
                }
                if (!sealedEnabledForRealm(currentRealmId())) {
                    if (callback) callback({ok: false, code: 403, message: 'sealed sender not enabled for this realm'});
                    return;
                }
                if (typeof obj.identity_key !== 'string' || obj.identity_key.length === 0 || obj.identity_key.length > Constants.E2EE_MAX_PUBLIC_KEY_LENGTH) {
                    if (callback) callback({ok: false, code: 400, message: 'identity_key required'});
                    return;
                }
                // Key pin (1.11.2): once the account has a published bundle, a cert is
                // minted only for THAT identity key (shared-identity model: one key for
                // all of an account's devices). Without it a socket that merely holds
                // the name — an anon-token squatter on an offline device's slot — could
                // obtain a server-signed sender cert for (account, N) under its own key.
                var pinned = currentRealm().prekeys && currentRealm().prekeys[identity];
                if (pinned && pinned.identity_key && pinned.identity_key !== obj.identity_key) {
                    server.logger.warn("SEALED_CERT_REQUEST rejected: '" + certName + "' presented an identity_key that does not match the account's published bundle (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: "identity_key does not match the account's published bundle"});
                    return;
                }
                var deviceId = certDevice;
                try {
                    var out = SealedSender.issueSenderCert(sealedConfig, identity, Buffer.from(obj.identity_key, 'base64'), deviceId, Constants.SEALED_CERT_TTL_MS, Date.now());
                    if (callback) callback({ok: true, sender_cert: out.senderCert.toString('base64'), server_cert: out.serverCert.toString('base64')});
                } catch (e) {
                    server.logger.warn('SEALED_CERT_REQUEST failed: ' + e.message);   // never log key bytes
                    if (callback) callback({ok: false, code: 400, message: 'could not issue certificate'});
                }
            });

            /**
             * SEALED_UAK_SET: register a per-identity, per-realm sealed-sender
             * access mode. 'require-uak' pins a 16-byte Unidentified Access Key
             * that senders must present; 'unrestricted' accepts any sealed
             * sender. Only public/opaque material in — the broker never sees
             * a private key. Node-local; DURABLE across restarts whenever the
             * prekey store is present (same SQLite file — see prekey-store.js),
             * in-memory only otherwise. The ack reports which (`durable`).
             */
            onAuthorized('SEALED_UAK_SET', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                if (!SealedSender.isConfigured(sealedConfig)) {
                    if (callback) callback({ok: false, code: 501, message: 'sealed sender not configured on this broker'});
                    return;
                }
                var identity = obj.identity || obj.name;
                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity required'});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(identity)) {
                    server.logger.warn("SEALED_UAK_SET rejected: '" + identity + "' is not registered on this connection (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: 'identity not registered on this connection'});
                    return;
                }
                if (!sealedEnabledForRealm(currentRealmId())) {
                    if (callback) callback({ok: false, code: 403, message: 'sealed sender not enabled for this realm'});
                    return;
                }
                var mode;
                if (obj.mode === undefined || obj.mode === null || obj.mode === 'require-uak') mode = 'require-uak';
                else if (obj.mode === 'unrestricted') mode = 'unrestricted';
                else { if (callback) callback({ok: false, code: 400, message: 'invalid mode'}); return; }
                var uakB64 = obj.uak;
                if (mode === 'require-uak') {
                    // Bound the raw string BEFORE base64-decoding: a 16-byte UAK is
                    // 24 base64 chars; > 64 short-circuits before any attacker-forced
                    // large allocation (maxHttpBufferSize is 50MB). '||' order matters.
                    if (typeof uakB64 !== 'string' || uakB64.length > 64 ||
                        Buffer.from(uakB64, 'base64').length !== Constants.SEALED_UAK_LENGTH) {
                        if (callback) callback({ok: false, code: 400, message: 'uak (16 bytes) required for require-uak mode'});
                        return;
                    }
                }
                var realm = currentRealm();
                realm.sealedUak = realm.sealedUak || {};
                realm.sealedUak[identity] = { uak: mode === 'require-uak' ? Buffer.from(uakB64, 'base64') : null, mode: mode };
                // Write-through to the durable store so the record survives a
                // restart. Best-effort, exactly like PREKEY_PUBLISH: a store
                // failure leaves the in-memory record authoritative for this run.
                // Never logs the UAK.
                if (prekeyStore) {
                    try { prekeyStore.putSealedUak(currentRealmId(), identity, realm.sealedUak[identity]); }
                    catch (e) { server.logger.warn("SEALED_UAK_SET: durable write failed for '" + identity + "' (in-memory only until re-set): " + e.message); }
                }
                if (clusterSync)
                    server.logger.warn('SEALED_UAK_SET: sealed UAK registry is node-local (cluster mirror not implemented).');
                server.logger.log("SEALED_UAK_SET: '" + identity + "' mode set to '" + mode + "' in realm '" + currentRealmId() + "'");
                if (callback) callback({ok: true, mode: mode, durable: !!prekeyStore});
            });

            /**
             * PUSH_REGISTER: register/rotate this connection's push endpoint so
             * the broker can fire a CONTENTLESS wake when a sealed message is
             * durably queued for the (offline) identity. Mirrors SEALED_UAK_SET:
             * onAuthorized + the identity MUST be registered on THIS connection
             * — this binds the token to the authenticated identity so an
             * attacker cannot register their device to receive someone else's
             * wakes. Node-local registry, capped/deduped per identity.
             * SECURITY: never log the token material.
             */
            onAuthorized(Push.PUSH_REGISTER_EVENT, ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                if (!Push.isConfigured(pushConfig)) {
                    if (callback) callback({ok: false, code: 501, message: 'push wake not configured on this broker'});
                    return;
                }
                if (!pushRegisterAdmitted(socket)) {
                    if (callback) callback({ok: false, code: 429, message: 'push register rate exceeded'});
                    return;
                }
                var identity = obj.identity || obj.name;
                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity required'});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(identity)) {
                    server.logger.warn("PUSH_REGISTER rejected: '" + identity + "' is not registered on this connection (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: 'identity not registered on this connection'});
                    return;
                }
                var transport = obj.transport;
                if (typeof transport !== 'string' || Push.KNOWN_TRANSPORTS.indexOf(transport) < 0) {
                    if (callback) callback({ok: false, code: 400, message: 'unknown or unsupported transport'});
                    return;
                }
                // accept token or endpoint (UnifiedPush/ntfy uses an endpoint URL).
                var token = typeof obj.token === 'string' ? obj.token : (typeof obj.endpoint === 'string' ? obj.endpoint : null);
                if (typeof token !== 'string' || token.length === 0 || token.length > Push.PUSH_MAX_TOKEN_LENGTH) {
                    if (callback) callback({ok: false, code: 400, message: 'token/endpoint required'});
                    return;
                }
                var appId = obj.app_id;
                if (appId !== undefined && appId !== null && (typeof appId !== 'string' || appId.length > Push.PUSH_MAX_APP_ID_LENGTH)) {
                    if (callback) callback({ok: false, code: 400, message: 'invalid app_id'});
                    return;
                }
                // APNs endpoints carry an env ('sandbox'|'production', default
                // 'production') so a wake routes to the matching Apple host. Other
                // transports ignore it; a stray env on them is simply not stored.
                var pushEnv;
                if (transport === 'apns' || transport === Push.TRANSPORT_APNS_VOIP) {
                    pushEnv = obj.env;
                    if (pushEnv === undefined || pushEnv === null) pushEnv = 'production';
                    if (pushEnv !== 'production' && pushEnv !== 'sandbox') {
                        if (callback) callback({ok: false, code: 400, message: "env must be 'sandbox' or 'production'"});
                        return;
                    }
                }
                var realmId = currentRealmId();
                var finishRegister = function () {
                    // apns-voip is ONE slot per identity (side by side with
                    // apns): a new PushKit token replaces the previous one.
                    if (transport === Push.TRANSPORT_APNS_VOIP) {
                        pushRegistry.list(realmId, identity).forEach(function (ep) {
                            if (ep.transport === transport && ep.token !== token)
                                pushRegistry.unregister(realmId, identity, {transport: transport, token: ep.token});
                        });
                    }
                    pushRegistry.register(realmId, identity, {
                        transport: transport, token: token, app_id: appId || null, env: pushEnv, now: Date.now()
                    });
                    if (clusterSync)
                        server.logger.warn('PUSH_REGISTER: push token registry is node-local (cluster mirror not implemented).');
                    server.logger.log("PUSH_REGISTER: '" + identity + "' registered a '" + transport + "' endpoint in realm '" + realmId + "'");   // never log token
                    if (callback) callback({ok: true, transport: transport, count: pushRegistry.count(realmId, identity)});
                };
                // SSRF guard: a unifiedpush endpoint is a client-supplied URL the
                // broker will POST to. Validate it BEFORE storing (scheme, no
                // credentials, and — crucially — reject any host resolving into
                // private/loopback/link-local/metadata ranges). Re-checked again
                // at send time inside the transport. SECURITY: never log the URL.
                if (transport === 'unifiedpush') {
                    var allowLocal = pushConfig && pushConfig.allowLocal;
                    Push.isSafePushUrl(token, { allowLocal: allowLocal }).then(function (check) {
                        if (!check.ok) {
                            server.logger.warn("PUSH_REGISTER rejected unsafe unifiedpush endpoint (reason=" + check.reason + ")");   // never log the URL
                            if (callback) callback({ok: false, code: 400, message: 'endpoint URL rejected (unsafe or unroutable)'});
                            return;
                        }
                        finishRegister();
                    }).catch(function () {
                        if (callback) callback({ok: false, code: 400, message: 'endpoint URL validation failed'});
                    });
                    return;
                }
                finishRegister();
            });

            /**
             * PUSH_UNREGISTER: remove a previously-registered endpoint for an
             * identity owned by THIS connection. Same auth binding as
             * PUSH_REGISTER. SECURITY: never log the token material.
             */
            onAuthorized(Push.PUSH_UNREGISTER_EVENT, ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                if (!Push.isConfigured(pushConfig)) {
                    if (callback) callback({ok: false, code: 501, message: 'push wake not configured on this broker'});
                    return;
                }
                if (!pushRegisterAdmitted(socket)) {
                    if (callback) callback({ok: false, code: 429, message: 'push register rate exceeded'});
                    return;
                }
                var identity = obj.identity || obj.name;
                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity required'});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(identity)) {
                    if (callback) callback({ok: false, code: 403, message: 'identity not registered on this connection'});
                    return;
                }
                var transport = obj.transport;
                var token = typeof obj.token === 'string' ? obj.token : (typeof obj.endpoint === 'string' ? obj.endpoint : null);
                if (typeof transport !== 'string' || typeof token !== 'string' || !token) {
                    if (callback) callback({ok: false, code: 400, message: 'transport and token/endpoint required'});
                    return;
                }
                var removed = pushRegistry.unregister(currentRealmId(), identity, { transport: transport, token: token });
                if (callback) callback({ok: true, removed: removed});
            });

            /**
             * SEALED_DELIVER: deliver an opaque sealed-sender blob to a
             * recipient identity, possibly in a different realm. The sender
             * is expected to be connected ANONYMOUSLY (no _tyoIdentities
             * check here) — authorisation is entirely the RECIPIENT's UAK,
             * compared in constant time, never the sender's realm membership.
             * Online recipients get SEALED_MESSAGE pushed to their live
             * socket; offline recipients are durably queued (keyed by
             * recipient identity) and drained via SEALED_SUBSCRIBE.
             * SECURITY: never log the sender, the blob, or the uak.
             */
            onAuthorized('SEALED_DELIVER', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                if (!SealedSender.isConfigured(sealedConfig)) {
                    if (callback) callback({ok: false, code: 501, message: 'sealed sender not configured on this broker'});
                    return;
                }
                if (!sealedSendAdmitted(socket)) {
                    if (callback) callback({ok: false, code: 429, message: 'sealed send rate exceeded'});
                    return;
                }

                var to = obj.to || {};
                // Multi-device stale-devices signal: a sender that fanned out against
                // `devices_seq` older than the recipient account's stored list gets
                // the current list in the ack so it can re-fan. Optional field.
                if (callback && obj.devices_seq !== undefined) {
                    var staleCb = callback;
                    var staleAccount = deviceNameParts(typeof to.identity === 'string' ? to.identity : '').account;
                    callback = function (res) {
                        try {
                            var dr = (typeof to.realm === 'string') ? realms[to.realm] : null;
                            var cur = dr && dr.deviceLists && dr.deviceLists[staleAccount];
                            if (res && res.ok !== false && cur && Number(obj.devices_seq) < cur.seq)
                                res = Object.assign({}, res, {stale_devices: true, devices_seq: cur.seq, devices: {record: cur.record, sig: cur.sig}});
                        } catch (e) { /* never break the ack */ }
                        staleCb(res);
                    };
                }
                if (typeof to.realm !== 'string' || typeof to.identity !== 'string' || typeof obj.blob !== 'string' ||
                    to.realm.length > 256 || to.identity.length > 256) {
                    if (callback) callback({ok: false, code: 400, message: 'to.realm, to.identity, blob required'});
                    return;
                }
                // base64 length bound (a 64KiB blob is ~87400 base64 chars).
                if (obj.blob.length === 0 || obj.blob.length > Math.ceil(Constants.SEALED_MAX_BLOB_LENGTH * 4 / 3) + 4) {
                    if (callback) callback({ok: false, code: 400, message: 'blob too large'});
                    return;
                }
                // msg_id is optional; if present it must be a short string (it is
                // forwarded verbatim, so it must not become a blob-cap bypass).
                if (obj.msg_id !== undefined && (typeof obj.msg_id !== 'string' || obj.msg_id.length > 128)) {
                    if (callback) callback({ok: false, code: 400, message: 'invalid msg_id'});
                    return;
                }

                // hasOwnProperty guards: to.realm/to.identity are attacker-controlled
                // and could be '__proto__'/'constructor'/'toString', which would
                // otherwise resolve to an inherited Object.prototype value and act as
                // a truthy probing oracle that skips the 404.
                var destRealm = Object.prototype.hasOwnProperty.call(realms, to.realm) ? realms[to.realm] : null;
                // Gate on the DESTINATION realm's e2ee policy — only once destRealm
                // has resolved to a real, already-established runtime realm (guarded
                // above), so a prototype-polluted realm name (e.g. '__proto__', which
                // resolves destRealm to null) skips this and falls through to the
                // existing 404 below instead of leaking policy state via getRealmConfig()
                // resolving an inherited Object.prototype value.
                // SECURITY: keep the `destRealm &&` guard — it ensures sealedEnabledForRealm() (which does an
                // UNGUARDED getRealmConfig[to.realm] lookup) is only called for a real, hasOwnProperty-verified
                // realm. Removing it reopens the __proto__ oracle. Do not "simplify".
                if (destRealm && !sealedEnabledForRealm(to.realm)) {
                    if (callback) callback({ok: false, code: 403, message: 'sealed sender not enabled for the destination realm'});
                    return;
                }
                var rec = (destRealm && destRealm.sealedUak && Object.prototype.hasOwnProperty.call(destRealm.sealedUak, to.identity))
                    ? destRealm.sealedUak[to.identity] : null;
                if (!rec) {
                    if (callback) callback({ok: false, code: 404, message: 'recipient not reachable'});
                    return;
                }

                if (rec.mode !== 'unrestricted') {
                    var presented = typeof obj.uak === 'string' ? Buffer.from(obj.uak, 'base64') : Buffer.alloc(0);
                    if (!SealedSender.uakEqual(presented, rec.uak)) {
                        if (callback) callback({ok: false, code: 403, message: 'not authorised'});
                        return;
                    }
                }

                // Optional per-message `ttl` (seconds, top level, like PRODUCE's):
                // can only SHORTEN the sealed inbox lifetime, never extend it
                // (e.g. a call signal that is worthless after 60 s).
                var sealedTtl = sealedInboxTtlSeconds;
                if (obj.ttl !== undefined && obj.ttl !== null) {
                    var reqTtl = Number(obj.ttl);
                    if (!Number.isFinite(reqTtl) || reqTtl <= 0) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid ttl'});
                        return;
                    }
                    sealedTtl = Math.min(Math.ceil(reqTtl), sealedInboxTtlSeconds);
                }

                var payload = {blob: obj.blob, msg_id: obj.msg_id || ''};
                // The sender's per-message hint (top-level `wake`) decides the KIND
                // of wake a queued copy gets; the realm default covers hint-less ones.
                var wakePolicy = wakePolicyFor(to.realm, obj.wake);

                // Durable store-and-forward for the recipient, keyed by identity.
                // consumer_id mirrors the shape enqueueDurableMessage uses so
                // dequeue(realm, event, consumer) — keyed by identity in
                // SEALED_SUBSCRIBE — finds it. Shared by the offline branch and
                // by the online branch's lost-ack requeue below.
                var enqueueSealedForRecipient = function () {
                    return Promise.resolve(server.store.enqueue(to.realm, 'sealed:' + to.identity, {
                        consumer_id: to.identity,
                        payload: payload,
                        // Durable-inbox TTL fix: pin the sealed inbox lifetime
                        // to SEALED_INBOX_TTL (default days) instead of the
                        // store's generic 24h default, decoupled from the
                        // 5-min consumer idle-eviction grace, so a push-woken
                        // device has time to reconnect and drain.
                        ttl: sealedTtl
                    })).then(function () {
                        // Best-effort, async, CONTENTLESS wake for the offline
                        // recipient. Fired AFTER a successful enqueue and never
                        // allowed to block or break delivery. Coalesced +
                        // gone-pruned inside Push.fireWake. No-op unless push is
                        // configured AND the identity has a registered endpoint.
                        // kind:false (sender said "no push") skips it entirely.
                        try {
                            // The sender is known to the broker at the SOCKET level only
                            // (never on the wire to the recipient); the per-sender tally
                            // is counts, not pairs.
                            // A socket that never registered a name (e.g. an anonymous
                            // producer whose PRODUCER was refused) still counts, under an
                            // explicit bucket — a suppressed-wake spike from unregistered
                            // senders is exactly the kind of thing worth seeing.
                            var senderIdentity = (socket._tyoIdentities && socket._tyoIdentities.size)
                                ? socket._tyoIdentities.values().next().value : '(unregistered)';
                            Push.fireWake(pushConfig, pushRegistry, to.realm, to.identity,
                                { now: Date.now(), logger: server.logger, kind: wakePolicy.kind, alert: wakePolicy.alert, callAt: wakePolicy.at })
                                .then(function (res) { recordWakeDecision(to.realm, to.identity, senderIdentity, wakePolicy.kind, res); })
                                .catch(function () { /* wake must never break delivery */ });
                        } catch (e) { /* wake must never break delivery */ }
                    });
                };

                var sock = findRecipientSocket(destRealm, to.identity);
                var liveSocket = sock ? io.sockets.sockets.get(sock) : null;
                if (liveSocket && liveSocket.connected) {
                    // Emit directly on the resolved socket object (mirrors the AUTH_OK /
                    // replay paths). A room emit — io.to(sock) — to an id that no longer
                    // maps to a live socket silently reaches nobody yet still looks like
                    // success, which is exactly how a stale mapping dropped messages while
                    // reporting 'online'. Resolving the socket first makes that impossible.
                    //
                    // `.connected` is not proof the device is there: a killed phone
                    // still reads connected until pingTimeout (~15 s in prod), and a
                    // bare emit into that window is acked to the sender as 'online'
                    // and LOST — never queued, never woken. So for a recipient that
                    // has declared it acks sealed frames (SEALED_SUBSCRIBE {ack:true}
                    // — current Android/iOS), emit WITH an ack and, on timeout or
                    // disconnect before the ack, durably requeue + wake. The sender
                    // still gets 'online' immediately (no added latency); a true
                    // duplicate on the rare lost-ack-after-receipt case is rejected
                    // by the client's ratchet. Recipients that never declared ack
                    // capability (older builds) keep the fire-and-forget emit, so
                    // they are never flooded with timeout requeues.
                    if (liveSocket._sealedAckCapable) {
                        liveSocket.timeout(sealedOnlineAckTimeoutMs).emit('SEALED_MESSAGE', payload, function (err, resp) {
                            if (!err) {
                                resp = Array.isArray(resp) ? resp[0] : resp;
                                if (resp && resp.ok === false)
                                    server.logger.warn("SEALED_DELIVER: recipient '" + to.identity + "' refused an online sealed frame" + (resp.message ? ': ' + String(resp.message).slice(0, 200) : ''));   // never log the blob
                                return;
                            }
                            server.logger.warn("SEALED_DELIVER: no ack from recipient '" + to.identity + "' (socket " + liveSocket.id + ") within " + sealedOnlineAckTimeoutMs + "ms — requeueing durably + waking.");
                            enqueueSealedForRecipient().catch(function (e) {
                                server.logger.error('SEALED_DELIVER lost-ack requeue failed: ' + e.message);   // never log the blob
                            });
                        });
                    } else {
                        liveSocket.emit('SEALED_MESSAGE', payload);
                    }
                    if (callback) callback({ok: true, delivered: 'online'});
                } else {
                    if (sock)
                        server.logger.warn("SEALED_DELIVER: recipient '" + to.identity + "' mapped to socket " + sock + " which is no longer connected — falling back to durable enqueue.");
                    var doSealedEnqueue = function () {
                        return enqueueSealedForRecipient().then(function () {
                            if (callback) callback({ok: true, delivered: 'queued'});
                        }).catch(function (e) {
                            server.logger.warn('SEALED_DELIVER enqueue failed: ' + e.message);   // never log the blob
                            if (callback) callback({ok: false, code: 500, message: 'delivery failed'});
                        });
                    };
                    // Two queue-depth quotas, keyed on the DESTINATION realm:
                    // - max_queued_per_realm (outer bound): same realm-wide cap
                    //   the regular durable path (enqueueDurableMessage) uses —
                    //   otherwise an anonymous sender could grow a victim
                    //   realm's queue without bound.
                    // - max_queued_per_recipient: per-identity sealed-inbox cap
                    //   — otherwise one sender (anonymous in unrestricted mode)
                    //   could fill the whole realm quota against a single
                    //   victim and starve every other identity (#41).
                    // A store may report `null` for a form it cannot count
                    // (RedisStore only counts the realm+event+consumer form) —
                    // a null count skips ONLY that check.
                    var maxQueuedRealm = limiter.enabled() ? limiter.value(to.realm, 'max_queued_per_realm') : Infinity;
                    var maxQueuedRecipient = limiter.enabled() ? limiter.value(to.realm, 'max_queued_per_recipient') : Infinity;
                    var canCount = server.store && typeof server.store.countQueued === 'function';
                    if (canCount && (Number.isFinite(maxQueuedRealm) || Number.isFinite(maxQueuedRecipient))) {
                        var realmCountPromise = Number.isFinite(maxQueuedRealm)
                            ? Promise.resolve(server.store.countQueued(to.realm))
                            : Promise.resolve(null);
                        realmCountPromise.then(function (count) {
                            // null/undefined → store cannot count realm-wide
                            // (e.g. Redis): skip the realm check, not delivery.
                            if (count !== null && count !== undefined && count >= maxQueuedRealm) {
                                incMetric('tyo_mq_rate_limited_total', {reason: 'max_queued_per_realm'});
                                if (callback) callback({ok: false, code: 507, message: 'recipient queue full'});
                                return;
                            }
                            if (!Number.isFinite(maxQueuedRecipient))
                                return doSealedEnqueue();
                            return Promise.resolve(server.store.countQueued(to.realm, 'sealed:' + to.identity, to.identity)).then(function (recipientCount) {
                                if (recipientCount !== null && recipientCount !== undefined && recipientCount >= maxQueuedRecipient) {
                                    incMetric('tyo_mq_rate_limited_total', {reason: 'max_queued_per_recipient'});
                                    if (callback) callback({ok: false, code: 507, message: 'recipient inbox full'});
                                    return;
                                }
                                return doSealedEnqueue();
                            });
                        }).catch(function (e) {
                            // Count failures only — doSealedEnqueue handles its
                            // own errors (500) and never rejects.
                            server.logger.warn('SEALED_DELIVER queue cap check failed: ' + e.message);
                            if (callback) callback({ok: false, code: 500, message: 'delivery failed'});
                        });
                        return;
                    }
                    doSealedEnqueue();
                    return;
                }
            });

            /**
             * SEALED_SUBSCRIBE: drain durably-queued sealed messages for an
             * owned identity (queued by SEALED_DELIVER while the recipient
             * was offline).
             *
             * Two modes:
             * - Legacy (no `ack` flag): each replayed entry is immediately
             *   acked on emit — mirrors the non-ack_required durable replay
             *   behavior in replayDurableMessages. A mid-replay disconnect
             *   can drop messages; kept byte-for-byte for old clients.
             * - Ack mode (`ack: true`): guaranteed-once drain. Entries are
             *   emitted sequentially with a server-side ack callback; each
             *   entry is store.ack()ed only when the client confirms
             *   {ok:true}, dead-lettered on a client-reported {ok:false}
             *   (poison), and left queued on timeout/disconnect so the next
             *   drain re-delivers it. Payload gains queue_id for client-side
             *   dedup. Concurrent drains for the same (socket, identity) are
             *   rejected with 409.
             */
            onAuthorized('SEALED_SUBSCRIBE', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({ok: false, code: 400, message: 'invalid JSON'});
                        return;
                    }
                else
                    obj = msg || {};

                if (!SealedSender.isConfigured(sealedConfig)) {
                    if (callback) callback({ok: false, code: 501, message: 'sealed sender not configured on this broker'});
                    return;
                }
                var identity = obj.identity || obj.name;
                if (typeof identity !== 'string' || !identity) {
                    if (callback) callback({ok: false, code: 400, message: 'identity required'});
                    return;
                }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(identity)) {
                    if (callback) callback({ok: false, code: 403, message: 'identity not registered on this connection'});
                    return;
                }
                var realmId = currentRealmId();
                if (!sealedEnabledForRealm(realmId)) {
                    if (callback) callback({ok: false, code: 403, message: 'sealed sender not enabled for this realm'});
                    return;
                }
                if (obj.ack === true) {
                    // This connection acks sealed frames — so online SEALED_DELIVER
                    // may emit WITH an ack to it and requeue on a lost one (see the
                    // online branch there). Declared once, remembered for the socket.
                    socket._sealedAckCapable = true;
                    // Guaranteed-once drain: per-message emit-with-ack; the entry is
                    // removed only when the client confirms it processed the blob.
                    socket._sealedDraining = socket._sealedDraining || new Set();
                    if (socket._sealedDraining.has(identity)) {
                        if (callback) callback({ok: false, code: 409, message: 'drain in progress'});
                        return;
                    }
                    socket._sealedDraining.add(identity);
                    Promise.resolve(server.store.dequeue(realmId, 'sealed:' + identity, identity))
                        .then(function (entries) {
                            entries = entries || [];
                            var batch = entries.slice(0, Constants.SEALED_REPLAY_BATCH);
                            var replayed = 0, dead = 0, pending = 0;
                            // Sequential: preserves ratchet order, keeps ≤1 message in flight.
                            var chain = Promise.resolve();
                            batch.forEach(function (entry) {
                                chain = chain.then(function () {
                                    if (socket.disconnected) { pending++; return; }
                                    var payload = Object.assign({queue_id: entry.id}, entry.message);
                                    return new Promise(function (resolve) {
                                        socket.timeout(sealedReplayAckTimeoutMs).emit('SEALED_MESSAGE', payload, function (err, resp) {
                                            // socket.io timeout(): err set on timeout/disconnect —
                                            // leave the entry queued; reconnect is the retry.
                                            if (err) { pending++; return resolve(); }
                                            resp = Array.isArray(resp) ? resp[0] : resp;
                                            if (resp && resp.ok === true) {
                                                replayed++;
                                                server.store.ack(entry.id).catch(function (e) {
                                                    server.logger.error('SEALED_SUBSCRIBE ack failed: ' + e.message);   // never log the blob
                                                }).then(resolve);
                                            } else {
                                                // Client received the blob but the core refused it
                                                // (undecryptable/poison): dead-letter, never requeue-loop.
                                                dead++;
                                                deadLetterMessage(realmId, entry.id,
                                                    'client refused sealed blob' + (resp && resp.message ? ': ' + String(resp.message).slice(0, 200) : ''))
                                                    .then(resolve, resolve);
                                            }
                                        });
                                    });
                                });
                            });
                            return chain.then(function () {
                                socket._sealedDraining.delete(identity);
                                if (callback) callback({ok: true, replayed: replayed, dead: dead, pending: pending,
                                    more: entries.length > batch.length || pending > 0});
                            });
                        })
                        .catch(function (e) {
                            socket._sealedDraining.delete(identity);
                            server.logger.warn('SEALED_SUBSCRIBE replay failed: ' + e.message);
                            if (callback) callback({ok: false, code: 500});
                        });
                    return;
                }
                Promise.resolve(server.store.dequeue(realmId, 'sealed:' + identity, identity))
                    .then(function (entries) {
                        entries = entries || [];
                        // Cap the drain so a huge backlog cannot flood the
                        // client or stall the event loop in one call. The
                        // unacked remainder stays queued; the client re-calls
                        // SEALED_SUBSCRIBE (while `more` is true) to continue.
                        var batch = entries.slice(0, Constants.SEALED_REPLAY_BATCH);
                        batch.forEach(function (entry) {
                            io.to(socket.id).emit('SEALED_MESSAGE', entry.message);
                            // NOTE: best-effort replay — acks on emit (not on client-confirmed receipt),
                            // so a mid-replay disconnect can drop a message. Guaranteed-once (client-ack /
                            // ack_required, like deliverDurableEntry) is a tracked follow-up.
                            if (entry.id != null) {
                                server.store.ack(entry.id).catch(function (err) {
                                    server.logger.error('SEALED_SUBSCRIBE ack failed: ' + err.message);
                                });
                            }
                        });
                        if (callback) callback({ok: true, replayed: batch.length, more: entries.length > batch.length});
                    })
                    .catch(function (e) {
                        server.logger.warn('SEALED_SUBSCRIBE replay failed: ' + e.message);
                        if (callback) callback({ok: false, code: 500});
                    });
            });

            onAuthorized('PREKEY_TAKE', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) {
                        if (callback) callback({found: false});
                        return;
                    }
                else
                    obj = msg || {};

                var identity = obj.identity || obj.name;
                var realm = currentRealm();
                // Multi-device: `device` (absent = 1) selects the per-device bundle;
                // the reply carries the account's signed device list (or null).
                var takeParts = deviceNameParts(identity || '');
                var takeDevice = obj.device !== undefined ? Number(obj.device) : takeParts.device;
                if (!Number.isInteger(takeDevice) || takeDevice < 1 || takeDevice > DEVICE_MAX) takeDevice = 1;
                var takeAccount = takeParts.account;
                identity = identity ? directoryKeyFor(takeAccount, takeDevice) : identity;
                var takeList = realm.deviceLists && realm.deviceLists[takeAccount] ? {record: realm.deviceLists[takeAccount].record, sig: realm.deviceLists[takeAccount].sig} : null;
                var bundle = identity && realm.prekeys && realm.prekeys[identity];
                if (!bundle || !bundle.identity_key) {
                    if (callback) callback({found: false, device: takeDevice, devices: takeList});
                    return;
                }
                // Atomically consume one one-time prekey (single event loop → no
                // race). Empty pool ⇒ return the bundle without one; X3DH still
                // works with reduced forward secrecy on the first message.
                var oneTime = bundle.one_time.length > 0 ? bundle.one_time.shift() : null;
                // Persist the consume so a restart can't hand the same OTK out
                // twice (best-effort — never fail the take on a store error).
                if (oneTime && prekeyStore) {
                    try { prekeyStore.consumeOneTime(currentRealmId(), identity, oneTime.id); }
                    catch (e) { server.logger.warn("PREKEY_TAKE: durable consume failed for '" + identity + "': " + e.message); }
                }
                if (callback) callback({
                    found: true,
                    identity_key: bundle.identity_key,
                    registration_id: bundle.registration_id,
                    device_id: bundle.device_id,
                    signed_prekey_id: bundle.signed_prekey_id,
                    signed_prekey: bundle.signed_prekey,
                    signed_prekey_sig: bundle.signed_prekey_sig,
                    kyber_prekey_id: bundle.kyber_prekey_id,
                    kyber_prekey: bundle.kyber_prekey,
                    kyber_prekey_sig: bundle.kyber_prekey_sig,
                    one_time_prekey_id: oneTime ? oneTime.id : null,
                    one_time_prekey: oneTime ? oneTime.key : null,
                    one_time_remaining: bundle.one_time.length,
                    device: takeDevice,
                    devices: takeList
                });
            });

            /**
             * DEVICE_CHALLENGE {account, device}: a single-use, socket-bound nonce the
             * device signs with the account identity key to register `<account>.N`.
             */
            onAuthorized('DEVICE_CHALLENGE', ['producer', 'consumer'], function (msg, callback) {
                if (!callback) return;
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) { callback({ok: false, code: 400, message: 'invalid JSON'}); return; }
                else
                    obj = msg || {};
                var account = typeof obj.account === 'string' ? deviceNameParts(obj.account).account : '';
                var device = obj.device !== undefined ? Number(obj.device) : deviceNameParts(obj.account || '').device;
                if (!account || account.length > 256 || !Number.isInteger(device) || device < 1 || device > DEVICE_MAX) {
                    callback({ok: false, code: 400, message: 'account and device (1..' + DEVICE_MAX + ') required'});
                    return;
                }
                var nonce = require('crypto').randomBytes(32).toString('base64');
                socket._tyoDeviceChallenge = { nonce: nonce, account: account, device: device, expires: Date.now() + DEVICE_CHALLENGE_TTL_MS };
                callback({ok: true, nonce: nonce, expires_ms: DEVICE_CHALLENGE_TTL_MS, account: account, device: device});
            });

            /**
             * DEVICES_PUBLISH {record, sig}: store the account's phone-signed device
             * list (multi-device Phase 1). Only the socket identity-bound as the bare
             * account (device 1) may publish; the record must be canonical, well-formed,
             * signed by the account's device-1 identity key, and carry a seq greater
             * than the stored one (an identical re-publish is idempotent). Durable.
             */
            onAuthorized('DEVICES_PUBLISH', ['producer', 'consumer'], function (msg, callback) {
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) { if (callback) callback({ok: false, code: 400, message: 'invalid JSON'}); return; }
                else
                    obj = msg || {};
                var realm = currentRealm();
                var v = verifyDeviceList(realm, obj);
                if (!v.ok) { if (callback) callback({ok: false, code: v.code, message: v.message}); return; }
                if (!socket._tyoIdentities || !socket._tyoIdentities.has(v.account)) {
                    server.logger.warn("DEVICES_PUBLISH rejected: '" + v.account + "' (device 1) is not registered on this connection (socket=" + socket.id + ")");
                    if (callback) callback({ok: false, code: 403, message: 'only the account\'s device 1 may publish its device list'});
                    return;
                }
                var cur = realm.deviceLists[v.account];
                if (cur) {
                    if (cur.seq === v.seq && cur.record === obj.record) { if (callback) callback({ok: true, account: v.account, seq: v.seq, unchanged: true}); return; }
                    if (cur.seq >= v.seq) { if (callback) callback({ok: false, code: 409, message: 'seq must increase (stored ' + cur.seq + ')', seq: cur.seq}); return; }
                }
                realm.deviceLists[v.account] = { seq: v.seq, record: obj.record, sig: obj.sig, ids: v.parsed.devices.map(function (d) { return Number(d.id); }) };
                if (prekeyStore) {
                    try { prekeyStore.putDeviceList(currentRealmId(), v.account, realm.deviceLists[v.account]); }
                    catch (e) { server.logger.warn("DEVICES_PUBLISH: durable write failed for '" + v.account + "': " + e.message); }
                }
                server.logger.log("DEVICES_PUBLISH: '" + v.account + "' seq " + v.seq + " (" + v.parsed.devices.length + " device(s)) in realm '" + currentRealmId() + "'");
                if (callback) callback({ok: true, account: v.account, seq: v.seq});
            });

            /**
             * DEVICES_FETCH {account}: the account's current signed device list, or
             * devices:null when none was ever published (clients treat that as [1]).
             */
            onAuthorized('DEVICES_FETCH', ['producer', 'consumer'], function (msg, callback) {
                if (!callback) return;
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) { callback({ok: false, code: 400, message: 'invalid JSON'}); return; }
                else
                    obj = msg || {};
                var account = deviceNameParts(obj.account || obj.identity || obj.name || '').account;
                if (!account) { callback({ok: false, code: 400, message: 'account required'}); return; }
                var cur = currentRealm().deviceLists[account];
                callback(cur ? {ok: true, account: account, seq: cur.seq, devices: {record: cur.record, sig: cur.sig}}
                             : {ok: true, account: account, seq: null, devices: null});
            });

            /**
             * PREKEY_STATS: read-only diagnostic for the prekey directory.
             * Returns PUBLIC metadata ONLY — never any key material — scoped to
             * the CALLER'S realm (the directory is realm-isolated, so this never
             * leaks another realm's accounts). With `identity`, reports just that
             * account; without it, every account in the realm. Lets an operator
             * confirm, after a restart, whether a long-lived account still has a
             * published bundle and how many one-time prekeys remain — the exact
             * signal for the "first contact fails with NoSession" investigation.
             */
            onAuthorized('PREKEY_STATS', ['producer', 'consumer'], function (msg, callback) {
                if (!callback) return; // pure query — useless without an ack
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) { callback({ok: false, code: 400, message: 'invalid JSON'}); return; }
                else
                    obj = msg || {};

                var realm = currentRealm();
                var dir = realm.prekeys || {};
                // Public metadata for one bundle: existence, pool depth, and the
                // last-published timestamp. No identity/signed/kyber/one-time key
                // bytes ever leave this handler.
                var meta = function (bundle) {
                    return {
                        has_bundle: !!(bundle && bundle.identity_key),
                        pool_size: bundle && Array.isArray(bundle.one_time) ? bundle.one_time.length : 0,
                        updated_at: (bundle && bundle.updated_at) || null
                    };
                };

                var wanted = obj.identity || obj.name;
                if (wanted) {
                    var one = {};
                    one[wanted] = meta(dir[wanted]);
                    callback({ok: true, realm: currentRealmId(), durable: !!prekeyStore,
                        count: (dir[wanted] && dir[wanted].identity_key) ? 1 : 0, identities: one});
                    return;
                }

                var identities = {};
                var count = 0;
                Object.keys(dir).forEach(function (id) {
                    var m = meta(dir[id]);
                    identities[id] = m;
                    if (m.has_bundle) count++;
                });
                callback({ok: true, realm: currentRealmId(), durable: !!prekeyStore,
                    count: count, identities: identities});
            });

            /**
             * PUSH_WAKE_STATS: read-only tally of push-wake decisions since boot,
             * scoped to the CALLER'S realm. Per recipient identity: how many wakes
             * were asked for as alert / silent / suppressed (`wake:false`), how
             * many were sent, and how many were skipped and why (coalesced,
             * no-endpoints, …). `by_sender` is a pair-free count per SENDER of
             * how many of its sends suppressed the wake — the signal for a client
             * whose user messages are carrying `wake:false` by mistake. With
             * `identity`, just that recipient. No tokens, no message data.
             */
            // Diagnostics are scoped to the caller's realm. A wildcard-realm token
            // (admin) has no realm of its own, so it may name one in the payload
            // (1.12.8) — read-only, metadata only, so no new exposure.
            function diagRealmId (obj) {
                var mine = currentRealmId();
                if (mine === '*' && obj && typeof obj.realm === 'string' && obj.realm && obj.realm.length <= 256)
                    return obj.realm;
                return mine;
            }
            onAuthorized('PUSH_WAKE_STATS', ['producer', 'consumer'], function (msg, callback) {
                if (!callback) return;
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) { callback({ok: false, code: 400, message: 'invalid JSON'}); return; }
                else
                    obj = msg || {};
                var realmId = diagRealmId(obj);
                var byRecipient = wakeStats[realmId] || {};
                var wanted = obj.identity || obj.name;
                if (wanted) {
                    var one = {};
                    one[wanted] = byRecipient[wanted] || null;
                    callback({ok: true, realm: realmId, since: wakeStatsSince, identities: one});
                    return;
                }
                callback({ok: true, realm: realmId, since: wakeStatsSince,
                    count: Object.keys(byRecipient).length, identities: byRecipient,
                    by_sender: wakeStatsBySender[realmId] || {}});
            });

            /**
             * SUBSCRIPTIONS: read-only diagnostic for the plaintext pub/sub
             * routing table, scoped to the CALLER'S realm. Answers the question
             * that was unanswerable from outside the process on 2026-11-10
             * ("is chat-X actually in subscriptions[eventStr] right now?") when
             * a browser-reply frame vanished. Metadata only: per consumer, its
             * live-socket state, the producers it is linked to (what
             * generateMessage routes on) and each subscription's event string
             * and options. No message content, no tokens. With `consumer`,
             * just that consumer; with `event`, only subscriptions whose
             * event string contains it (case-insensitive).
             */
            onAuthorized('SUBSCRIPTIONS', ['producer', 'consumer'], function (msg, callback) {
                if (!callback) return;
                var obj;
                if (typeof msg === 'string')
                    try { obj = JSON.parse(msg); }
                    catch (e) { callback({ok: false, code: 400, message: 'invalid JSON'}); return; }
                else
                    obj = msg || {};
                var realmId = diagRealmId(obj);
                var realm = currentRealm();
                var wantConsumer = obj.consumer || obj.name || obj.identity || null;
                var wantEvent = obj.event ? String(obj.event).toLowerCase() : null;

                var consumers = {};
                var total = 0;
                Object.keys(realm.subscriptions || {}).forEach(function (eventStr) {
                    if (wantEvent && String(eventStr).toLowerCase().indexOf(wantEvent) < 0)
                        return;
                    var subs = realm.subscriptions[eventStr];
                    Object.keys(subs).forEach(function (consumer) {
                        if (wantConsumer && consumer !== wantConsumer)
                            return;
                        var sub = subs[consumer];
                        if (!consumers[consumer]) {
                            var meta = realm.consumers && realm.consumers[consumer];
                            consumers[consumer] = {
                                online: !!(meta && meta.socket),
                                socket: (meta && meta.socket) || null,
                                linked_producers: meta && meta.subscribeTos ? Array.from(meta.subscribeTos) : [],
                                subscriptions: []
                            };
                        }
                        consumers[consumer].subscriptions.push({
                            event: eventStr,
                            producers: sub.subscribeTos ? Array.from(sub.subscribeTos) : [],
                            durable: !!sub.durable,
                            ack_required: !!sub.ack_required,
                            group: sub.group || null,
                            mode: sub.mode || null,
                            topic_pattern: (realm.topicPatterns && realm.topicPatterns[eventStr]) || null
                        });
                        total++;
                    });
                });
                callback({ok: true, realm: realmId, count: total,
                    consumers_count: Object.keys(consumers).length,
                    limits: limiter.enabled() ? {
                        max_subscriptions_per_socket: limiter.value(realmId, 'max_subscriptions_per_socket'),
                        max_subscriptions_per_realm: limiter.value(realmId, 'max_subscriptions_per_realm'),
                        realm_subscriptions: realmSubscriptionCount(realm)
                    } : null,
                    consumers: consumers});
            });

            /**
             * On HELLO
             */

            onAuthorized('HELLO', [], function (message) {
                server.logger.info("HELLO from '" + message.name + "' (type: " + message.type + ")  socket=" + socket.id);
            });

            onAuthorized('REMOTE_TICKET_REQUEST', [], function (message, callback) {
                if (typeof message === 'string')
                    try {
                        message = JSON.parse(message);
                    }
                    catch (e) {
                        var parseFail = {ok: false, code: 400, message: 'Invalid remote ticket request JSON'};
                        socket.emit('REMOTE_TICKET_FAIL', parseFail);
                        if (callback) callback(parseFail);
                        return;
                    }

                var data = message || {};
                var role = data.role === 'viewer' ? 'viewer' : 'agent';
                var sessionId = data.session_id || data.sessionId || crypto.randomBytes(8).toString('hex');
                var machineId = data.machine_id || data.machineId || data.client_id || data.clientId || socket.id;
                var ticket = remoteNamespace.issueTicket({
                    session_id: sessionId,
                    realm: currentRealmId(),
                    machine_id: machineId,
                    role: role
                });
                var response = {
                    ok: true,
                    session_id: sessionId,
                    ticket: ticket,
                    role: role,
                    expires_in: 60
                };
                socket.emit('REMOTE_TICKET', response);
                if (callback) callback(response);
                server.logger.info("REMOTE_TICKET issued session=" + sessionId + " role=" + role + " realm=" + currentRealmId());
            });

            // ── secure-chat anonymous tier — issue a one-shot attachment ticket ──
            // An authenticated (possibly anonymous) chat socket asks the broker to
            // mint a short-lived capability it then presents to the store directly;
            // the store redeems it via POST /chat/attachments/verify-ticket. The
            // authenticated socket IS the proof-of-possession; the ticket leaks no
            // identity. upload → no ref (store generates it); download → bound to ref.
            onAuthorized('CHAT_TICKET_REQUEST', [], function (message, callback) {
                if (typeof message === 'string')
                    try { message = JSON.parse(message); }
                    catch (e) {
                        var pf = {ok: false, code: 400, message: 'Invalid chat ticket request JSON'};
                        socket.emit('CHAT_TICKET_FAIL', pf);
                        if (callback) callback(pf);
                        return;
                    }
                var data = message || {};
                var cfg = getChatConfig();
                if (!cfg) {
                    var off = {ok: false, code: 404, message: 'chat attachment tickets not enabled'};
                    socket.emit('CHAT_TICKET_FAIL', off);
                    if (callback) callback(off);
                    return;
                }
                if (cfg.realm && currentRealmId() !== cfg.realm) {
                    var wrongRealm = {ok: false, code: 403, message: 'not permitted for this realm'};
                    socket.emit('CHAT_TICKET_FAIL', wrongRealm);
                    if (callback) callback(wrongRealm);
                    return;
                }
                var op = data.op;
                var ref = (op === 'download') ? data.ref : undefined;
                // One session == one authenticated connection: the per-session UPLOAD
                // cap keys on the chat identity when present, else the socket id.
                var session = (socket.tyoAuth && socket.tyoAuth.identity) || socket.id;
                var ticket;
                try {
                    ticket = chatTicketStore.issue(session, op, ref, Date.now());
                }
                catch (e) {
                    var code = e.code === 'cap_exceeded' ? 429
                        : (e.code === 'store_full' ? 503 : 400);
                    var fail = {ok: false, code: code, reason: e.code, message: e.message};
                    socket.emit('CHAT_TICKET_FAIL', fail);
                    if (callback) callback(fail);
                    return;
                }
                var response = {ok: true, ticket: ticket, op: op, expires_in: Math.round(chatTicketStore.ttlMs / 1000)};
                socket.emit('CHAT_TICKET', response);
                if (callback) callback(response);
            });

            // TURN_CREDENTIALS: short-lived coturn REST login for call relay.
            // Any authenticated socket (signed-in or anonymous) in the
            // configured realm; rate-limited per identity (socket when anonymous).
            // The username carries no identity. Never logs the secret/credential.
            onAuthorized('TURN_CREDENTIALS', [], function (message, callback) {
                if (typeof message === 'function') { callback = message; message = null; }
                var res = TurnCredentials.handleRequest({
                    config: server.options.turn || server.settings.get('turn'),
                    realmId: currentRealmId(),
                    key: (socket.tyoAuth && socket.tyoAuth.identity) || socket.id,
                    limiter: turnRate,
                    realmLimiter: turnRealmRate,
                });
                if (!res.ok && res.code !== 404)
                    server.logger.warn("TURN_CREDENTIALS refused (" + res.code + ") in realm '" + currentRealmId() + "' (socket=" + socket.id + ")");
                if (callback) callback(res);
                else socket.emit(res.ok ? 'TURN_CREDENTIALS' : 'TURN_CREDENTIALS_FAIL', res);
            });

            socket.on('AUTHORIZATION_REQUEST', function (message, callback) {
                if (typeof message === 'string')
                    try {
                        message = JSON.parse(message);
                    }
                    catch (e) {
                        var parseFail = {ok: false, code: 400, message: 'Invalid authorization request JSON'};
                        socket.emit('AUTHORIZATION_REQUEST_FAIL', parseFail);
                        if (callback) callback(parseFail);
                        return;
                    }

                if (!message || typeof message.realm !== 'string' || typeof message.client_id !== 'string'
                        || typeof message.client_token !== 'string' || typeof message.client_name !== 'string') {
                    var invalid = {ok: false, code: 400, message: 'Authorization request requires realm, client_id, client_token, and client_name'};
                    socket.emit('AUTHORIZATION_REQUEST_FAIL', invalid);
                    if (callback) callback(invalid);
                    return;
                }

                // Pending-request cap: authorization submission is
                // unauthenticated by design, so the pending pool is the one
                // unauthenticated allocation an attacker can grow.
                if (limiter.enabled()) {
                    var maxPending = limiter.value(null, 'max_pending_authorization_requests');
                    if (Number.isFinite(maxPending)) {
                        var pendingCount = authorizationRequests.filter(function (entry) {
                            return entry && entry.status === 'pending';
                        }).length;
                        if (pendingCount >= maxPending) {
                            incMetric('tyo_mq_rate_limited_total', {reason: 'max_pending_authorization_requests'});
                            var limited = {ok: false, code: 429, message: 'Too many pending authorization requests — try again later'};
                            socket.emit('AUTHORIZATION_REQUEST_FAIL', limited);
                            if (callback) callback(limited);
                            return;
                        }
                    }
                }

                var role = normalizeRole(message.role);
                if (['producer', 'consumer', 'both', 'manager', 'admin'].indexOf(role) < 0)
                    role = 'both';

                var request = {
                    request_id: 'authreq-' + Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex'),
                    status: 'pending',
                    realm: message.realm,
                    role: role,
                    client_id: message.client_id,
                    client_name: message.client_name,
                    client_token: message.client_token,
                    client_token_hash: hashToken(message.client_token),
                    challenge_response: message.challenge_response || message.challengeResponse || null,
                    created_at: new Date().toISOString(),
                    socket_id: socket.id,
                    node_id: clusterSync ? clusterSync.nodeId : null
                };

                saveLatestAuthorizationRequest(request);
                mirrorAuthRequestToCluster(request);

                var response = {ok: true, request_id: request.request_id, status: request.status};
                socket.emit('AUTHORIZATION_REQUEST_OK', response);
                if (callback) callback(response);
            });

            socket.on('AUTHORIZATION_NEXT', function (message, callback) {
                message = message || {};
                var body = message.body || {};
                var verified = verifyAuthorizationNextProof(body, message.proof);
                if (!verified.ok) {
                    if (callback) callback(verified);
                    else socket.emit('AUTHORIZATION_FAIL', verified);
                    return;
                }

                claimClusterNonce(message.proof).then(function (claimed) {
                    if (!claimed) {
                        var used = {ok: false, code: 401, message: 'Manager proof nonce was already used'};
                        if (callback) callback(used);
                        else socket.emit('AUTHORIZATION_FAIL', used);
                        return;
                    }

                    findNextAuthorizationRequest(body).then(function (request) {
                        var response = {ok: true, request: publicAuthorizationRequest(request)};
                        if (callback) callback(response);
                        else socket.emit('AUTHORIZATION_NEXT_RESULT', response);
                    });
                });
            });

            socket.on('AUTHORIZATION_DECIDE', function (message, callback) {
                message = message || {};
                var body = message.body || {};
                lookupAuthorizationRequest(body.request_id).then(function (request) {
                    var verified = verifyAuthorizationDecisionProof(body, message.proof, request);
                    if (!verified.ok) {
                        if (callback) callback(verified);
                        else socket.emit('AUTHORIZATION_FAIL', verified);
                        return;
                    }

                    claimClusterNonce(message.proof).then(function (claimed) {
                        if (!claimed) {
                            var used = {ok: false, code: 401, message: 'Manager proof nonce was already used'};
                            if (callback) callback(used);
                            else socket.emit('AUTHORIZATION_FAIL', used);
                            return;
                        }

                        if (!request || request.status !== 'pending') {
                            var missing = {ok: false, code: 404, message: 'Pending authorization request not found'};
                            if (callback) callback(missing);
                            else socket.emit('AUTHORIZATION_FAIL', missing);
                            return;
                        }

                        request.status = body.approved ? 'approved' : 'rejected';
                        request.decided_at = new Date().toISOString();
                        request.decision_reason = body.reason || null;

                        if (body.approved) {
                            request.role = normalizeRole(body.role || request.role);
                            addRuntimeAuthToken(request.client_token, request.realm, request.role, {
                                client_id: request.client_id,
                                client_name: request.client_name,
                                approved_at: request.decided_at
                            });
                            persistSettings();
                            if (isLocalRequester(request))
                                server.send(request.socket_id, 'AUTHORIZATION_APPROVED', {
                                    request_id: request.request_id,
                                    realm: request.realm,
                                    role: request.role
                                });
                        }
                        else {
                            if (isLocalRequester(request))
                                server.send(request.socket_id, 'AUTHORIZATION_REJECTED', {
                                    request_id: request.request_id,
                                    reason: request.decision_reason
                                });
                        }

                        syncLocalAuthRequest(request);
                        persistAuthDecisionToCluster(request);

                        var response = {ok: true, request: publicAuthorizationRequest(request)};
                        if (callback) callback(response);
                        else socket.emit('AUTHORIZATION_DECIDE_RESULT', response);
                    });
                });
            });

            socket.on('AUTH_MANAGEMENT_COMMAND', function (message, callback) {
                message = message || {};
                var body = message.body || {};
                var verified = verifyGlobalManagerProof('AUTH_MANAGEMENT_COMMAND', body, message.proof);
                // Realm-scoped fallback (0.17+): if the global admin proof did not
                // match but this is a whitelisted command, allow a realm's own
                // manager_key to sign it for that realm — then clamp lifetime
                // changes to the realm's provisioning limits.
                if (!verified.ok && REALM_SCOPED_COMMANDS[body.command]) {
                    var realmVerified = verifyRealmManagerProof('AUTH_MANAGEMENT_COMMAND', body, message.proof);
                    if (realmVerified.ok) {
                        verified = realmVerified;
                        enforceRealmScopedLimits(body);
                    }
                }
                if (!verified.ok) {
                    if (callback) callback(verified);
                    else socket.emit('AUTH_MANAGEMENT_FAIL', verified);
                    return;
                }

                claimClusterNonce(message.proof).then(function (claimed) {
                    if (!claimed) {
                        var used = {ok: false, code: 401, message: 'Manager proof nonce was already used'};
                        if (callback) callback(used);
                        else socket.emit('AUTH_MANAGEMENT_FAIL', used);
                        return;
                    }

                    var scopeIfRealm = function (response) {
                        return verified.scope === 'realm'
                            ? scopeManagementResponseToRealm(response, verified.realm)
                            : response;
                    };

                    var asyncCommand = handleAsyncManagementCommand(body);
                    if (asyncCommand) {
                        asyncCommand.then(function (response) {
                            response = scopeIfRealm(response);
                            if (callback) callback(response);
                            else socket.emit(response.ok ? 'AUTH_MANAGEMENT_RESULT' : 'AUTH_MANAGEMENT_FAIL', response);
                        }).catch(function (err) {
                            var fail = {ok: false, code: 500, message: err.message};
                            if (callback) callback(fail);
                            else socket.emit('AUTH_MANAGEMENT_FAIL', fail);
                        });
                        return;
                    }

                    var response = scopeIfRealm(applyAuthManagementCommand(body));
                    if (callback) callback(response);
                    else socket.emit('AUTH_MANAGEMENT_RESULT', response);
                });
            });

            /**
             * @todo
             * On Authentication
             */
            socket.on('AUTHENTICATION', function (message) {
                if (typeof message === 'string')
                    try {
                        message = JSON.parse(message);
                    }
                    catch (e) {
                        // Do NOT log the raw message — a malformed auth
                        // payload can contain token material.
                        server.logger.warn("AUTHENTICATION: failed to parse JSON payload (" + message.length + " bytes) from socket " + socket.id);
                        sendAuthFail(socket, 401, "Invalid authentication payload");
                        return;
                    }

                if (!isAuthEnabled()) {
                    socket.tyoAuth = {authenticated: true, realm: DEFAULT_REALM, role: 'both'};
                    socket.emit('AUTH_OK', {realm: DEFAULT_REALM, role: 'both'});
                    return;
                }

                if (socket.tyoAuth && socket.tyoAuth.authenticated) {
                    sendAuthFail(socket, 403, "Socket is already authenticated");
                    return;
                }

                // Client may declare a desired realm upfront so the server can
                // check its auth requirement before token validation.
                var desiredRealm = (message && typeof message.realm === 'string' && message.realm)
                    ? message.realm : null;

                if (desiredRealm)
                    socket._pendingRealm = desiredRealm;

                var hasToken = !!(message && typeof message.token === 'string' && message.token);
                var requestedRole = (message && typeof message.role === 'string' && message.role)
                    ? message.role : null;

                // Manager connections always require manual authorization — the
                // role is only obtainable through an approved or configured token.
                if (!hasToken && requestedRole === 'manager') {
                    sendAuthFail(socket, 401, "Manager role requires manual authorization");
                    return;
                }

                // Allow token-less access to explicitly open realms.
                if (!hasToken && desiredRealm && !isAuthRequiredForRealm(desiredRealm)) {
                    var openRole = CONNECT_ROLES.indexOf(requestedRole) >= 0 ? requestedRole : 'both';
                    socket.tyoAuth = {
                        authenticated: true,
                        realm: desiredRealm,
                        role: openRole
                    };
                    getRealm(desiredRealm);
                    server.logger.info("AUTHENTICATION: open realm '" + desiredRealm + "' — token not required, socket=" + socket.id);
                    socket.emit('AUTH_OK', {realm: desiredRealm, role: openRole});
                    return;
                }

                // Role-declared connection authorization (no token):
                //  - consumer / both present the realm pre-shared key when required
                //  - producer / both must be accepted into the realm when required
                if (!hasToken && (requestedRole || (message && message.key !== undefined))) {
                    var connectRole = CONNECT_ROLES.indexOf(requestedRole) >= 0 ? requestedRole : 'both';
                    var effectiveRealm = desiredRealm || DEFAULT_REALM;

                    if ((connectRole === 'consumer' || connectRole === 'both') && isKeyRequiredForRealm(effectiveRealm)) {
                        // Hashed compare (constant-time); the previous key is accepted
                        // only inside its rotation grace window. A realm with
                        // require_key but no key configured refuses every token-less
                        // consumer — the way to say "tokens only" for a realm.
                        if (!message || !realmKeyAccepted(effectiveRealm, message.key)) {
                            sendAuthFail(socket, 401, "Realm '" + effectiveRealm + "' requires a valid pre-shared key");
                            return;
                        }
                    }

                    if ((connectRole === 'producer' || connectRole === 'both') && isAcceptanceRequiredForRealm(effectiveRealm)) {
                        sendAuthFail(socket, 403, "Producer must be accepted into realm '" + effectiveRealm + "'");
                        return;
                    }

                    socket.tyoAuth = {
                        authenticated: true,
                        realm: effectiveRealm,
                        role: connectRole
                    };
                    getRealm(effectiveRealm);
                    server.logger.info("AUTHENTICATION: connection authorized — realm='" + effectiveRealm + "' role='" + connectRole + "' socket=" + socket.id);
                    socket.emit('AUTH_OK', {realm: effectiveRealm, role: connectRole});
                    return;
                }

                if (!hasToken) {
                    sendAuthFail(socket, 401, "Missing authentication token");
                    return;
                }

                validateToken(message.token, desiredRealm).then(function (authResult) {
                    if (!authResult || !authResult.realm || !authResult.role) {
                        // A rejected token is a decision, so it is logged — the
                        // validator has already named the reason (expired, unknown
                        // kid, bad signature, scope…); this line ties it to the
                        // socket. Never the token itself.
                        server.logger.warn("AUTHENTICATION: token rejected — socket=" + socket.id
                            + (desiredRealm ? " realm='" + desiredRealm + "'" : "") + " ip=" + handshakeIp(socket.handshake)
                            + (authResult ? " (validator result lacked realm/role)" : ""));
                        sendAuthFail(socket, 401, "Invalid authentication token");
                        return;
                    }

                    socket.tyoAuth = {
                        authenticated: true,
                        realm: String(authResult.realm),
                        role: normalizeRole(authResult.role)
                    };
                    // Identity-bearing tokens (e.g. jwks user tokens) BIND the
                    // connection: the only name it may register as (CONSUMER /
                    // PRODUCER) is this identity — see identityBindingAllows.
                    // Tokens without the claim leave the connection unrestricted.
                    if (typeof authResult.identity === 'string' && authResult.identity)
                        socket.tyoAuth.identity = String(authResult.identity);
                    getRealm(socket.tyoAuth.realm);
                    // `sub` is logged for auditing; the token itself never is.
                    server.logger.info("AUTHENTICATION: token accepted — realm='" + socket.tyoAuth.realm + "' role='" + socket.tyoAuth.role + "'"
                        + (authResult.sub ? " sub='" + String(authResult.sub) + "'" : "")
                        + (socket.tyoAuth.identity ? " identity='" + socket.tyoAuth.identity + "'" : "")
                        + " socket=" + socket.id);
                    socket.emit('AUTH_OK', {realm: socket.tyoAuth.realm, role: socket.tyoAuth.role});
                }).catch(function (err) {
                    server.logger.warn("AUTHENTICATION: token validation failed: " + err.message);
                    sendAuthFail(socket, 401, "Authentication failed");
                });

            });

            /**
             * On Disconnect
             * 
             * Please be noted losing connection doesn't mean unsubscribing / stop producing
             * 
             * for unsubscribe / unpublish, see #UNSUBSCRIBE, #UNPUBLISH messages
             */

            socket.on('disconnect', function (reason) {
                if (socket._tyoAuthGrace) { clearTimeout(socket._tyoAuthGrace); socket._tyoAuthGrace = null; }
                // The socket.io reason ('io server disconnect' = we dropped it,
                // 'ping timeout'/'transport close' = the client went away) is the
                // single most useful clue when a connection "won't come back";
                // surface it at debug for every socket, including ones that were
                // rejected before registering (which otherwise leave no trace).
                server.logger.debug("Socket disconnected: " + socket.id + " reason=" + reason);
                // Clean up any in-flight chunked transfers for this socket
                var prefix = socket.id + ':';
                delete pendingChunkStats[socket.id];
                Object.keys(pendingChunks).forEach(function (key) {
                    if (key.indexOf(prefix) === 0) delete pendingChunks[key];
                });
                var wakeAfterDisconnect = {};
                Object.keys(pendingAcks).forEach(function (msgId) {
                    if (pendingAcks[msgId].socket === socket.id) {
                        var pa = pendingAcks[msgId];
                        clearTimeout(pa.timer);
                        delete pendingAcks[msgId];
                        // The entry stays in its durable queue; wake the consumer so
                        // it comes back for it (one wake per consumer, coalesced).
                        if (pa.entry && pa.subscription && !wakeAfterDisconnect[pa.entry.realm + '\u0000' + pa.subscription.name])
                            wakeAfterDisconnect[pa.entry.realm + '\u0000' + pa.subscription.name] = {entry: pa.entry, subscription: pa.subscription};
                    }
                });
                // ANY reason (1.12.11). 1.12.9 skipped client-initiated closes as
                // "the app is alive and will return" — but Hilia's phone now closes
                // its own socket when backgrounded (and ACKs first), so a clean close
                // with a still-pending entry is precisely a frame that landed in the
                // last few ms and would otherwise sit until the next unrelated wake.
                // Coalescing (one wake per identity per window) bounds a misbehaving
                // client that connects, leaves without ACKing, and repeats.
                Object.keys(wakeAfterDisconnect).forEach(function (k) {
                    wakeUnresponsiveConsumer(wakeAfterDisconnect[k].entry, wakeAfterDisconnect[k].subscription, 'lost its socket before the ack (' + reason + ')');
                });

                if (socket._tyoLimitIp !== undefined)
                    limiter.releaseConnection(socket._tyoLimitIp);
                limiter.forgetSocket(socket.id);

                var event;
                var message = {event: 'DISCONNECT', socket: socket.id};
                
                // var id = socket.id;

                /**
                 * @todo
                 * 
                 * update the registration information
                 * 
                 */
                // var isProducer = false;

                 // check if it is a producer
                var realm = currentRealm();
                for (var name in realm.producers) {
                    var producerMeta = realm.producers[name];
                    if (producerMeta.socket && producerMeta.socket === socket.id) {
                        // isProducer = true;
                        producerMeta.online = false;

                        producerMeta.subscribers.forEach (function (consumerName) {
                            var consumerMeta = getConsumerMetaInfo(currentRealmId(), consumerName);

                            if (consumerMeta) {
                                // consumerMeta.subscribeTos.delete(name);
                                message.producer = name;
                                event = eventManager.toOnDisconnectEvent(consumerMeta.id);
                                server.logger.warn("Producer disconnected: '" + name + "' — notifying consumer '" + consumerName + "' via event: " + event);
                                if (consumerMeta.socket)
                                    sendMessage(consumerMeta.socket, event, message, name);
                                else
                                    server.logger.debug("Trying to inform consumer that producer is offline but it seems the consumer is offline too");
                            }
                        });

                        producerMeta.socket = null;
                        producerMeta.offline_at = Date.now();

                        // deleteProducerFromSubscriptions(name);
                        // no we are not gonna do it, as consumer still can wait for producer to come back online
                        // for whatever reasons it loses connection

                        // delete producers[name];

                        /**
                         * @todo
                         * 
                         * send disconn info to subscribers
                         */
                        break;
                    }
                }

                 // check if it is a consumer
                 // a producer could be also a consumer
                 //if (!isProducer) {
                     for (var consumerName in realm.consumers) {
                        var consumerMeta = realm.consumers[consumerName];
                        if (consumerMeta.socket && consumerMeta.socket === socket.id) {
                            server.logger.warn("Consumer disconnected: '" + consumerName + "'  socket=" + socket.id);

                            consumerMeta.online = false;

                            consumerMeta.subscribeTos.forEach( function (producerName) {
                                var producerMeta = getProducerMetaInfo(currentRealmId(), producerName);

                                if (producerMeta && producerMeta.socket) {
                                    message.consumer = consumerName;
                                    event = eventManager.toOnDisconnectEvent(producerMeta.id);
                                    server.logger.info("Notifying producer '" + producerName + "' of consumer '" + consumerName + "' disconnect — event: " + event);
                                    sendMessage(producerMeta.socket, event, message, consumerName);
                                    // producerMeta.subscribers.delete(consumerName);
                                }
                            }); 

                            consumerMeta.socket = null;
                            consumerMeta.offline_at = Date.now();
                            // deleteConsumerFromSubscriptions(consumerName);

                            // delete consumers[consumerName];
                            break;
                        }
                     }
                //  }
            });

        });

        /**
         * broadcast message to all connected sockets
         */

        this.broadcast = function (event, message) {
            io.emit(event, message);
        };

        /**
         * sending the volatile message to all connected sockets
         */

        this.volatile = function (event, message, id) {
            if (id) 
                io.to(id).volatile.emit(event, message);
            else
                io.volatile.emit(event, message);
        };

    
        /**
         * Send event / message to a particular endpoint
         */
    
        this.send = function (socketId, event, message) {
            io.to(socketId).emit(event, message);
        };


    };
}

module.exports = Server;
