'use strict';
/**
 * TURN REST credentials (coturn `use-auth-secret`) minted for an authenticated
 * chat socket, e.g. Hilia voice/video call relay.
 *
 *   username   = "<unix expiry seconds>:<random tag>"   (no chat id, no identity)
 *   credential = base64(HMAC-SHA1(secret, username))
 *
 * The shared secret lives in a 0600 file (settings `turn.secret_file`), read
 * on every mint so rotation is "overwrite the file" with no restart. It is
 * never logged and never leaves this module except as the HMAC.
 *
 * Settings (all optional except secret_file + urls):
 *   "turn": {
 *     "secret_file": "/etc/tyo-mq/turn-hilia.secret",
 *     "urls": ["turn:turn-hk.tyo.com.au:3478?transport=udp", ...],
 *     "ttl_seconds": 3600,
 *     "realm": "apps:hilia:chat",          // only sockets in this realm may mint
 *     "rate_per_hour": 20,                  // per identity (or socket when anonymous)
 *     "realm_rate_per_hour": 600            // whole-realm ceiling
 *   }
 */
const crypto = require('crypto');
const fs = require('fs');

const DEFAULT_TTL_SECONDS = 3600;
const MIN_TTL_SECONDS = 600;
const MAX_TTL_SECONDS = 24 * 3600;
const DEFAULT_RATE_PER_HOUR = 20;
const DEFAULT_REALM_RATE_PER_HOUR = 600;
const HOUR_MS = 3600 * 1000;
const URL_RE = /^turns?:[a-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/;

function normalizeConfig(cfg) {
    if (!cfg || typeof cfg !== 'object' || cfg.enabled === false) return null;
    if (typeof cfg.secret_file !== 'string' || !cfg.secret_file) return null;
    const urls = Array.isArray(cfg.urls) ? cfg.urls.filter(u => typeof u === 'string' && URL_RE.test(u)) : [];
    if (!urls.length) return null;
    let ttl = Number(cfg.ttl_seconds);
    if (!Number.isFinite(ttl)) ttl = DEFAULT_TTL_SECONDS;
    ttl = Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.round(ttl)));
    const rate = Number(cfg.rate_per_hour) > 0 ? Number(cfg.rate_per_hour) : DEFAULT_RATE_PER_HOUR;
    const realmRate = Number(cfg.realm_rate_per_hour) > 0 ? Number(cfg.realm_rate_per_hour) : DEFAULT_REALM_RATE_PER_HOUR;
    return {
        secretFile: cfg.secret_file,
        urls: urls,
        ttl: ttl,
        realm: typeof cfg.realm === 'string' ? cfg.realm : null,
        rate: rate,
        realmRate: realmRate,
    };
}

function readSecret(file) {
    // Whitespace-stripped (the provisioned file carries a trailing newline).
    const s = fs.readFileSync(file, 'utf8').trim();
    if (!s) throw new Error('empty TURN secret');
    return s;
}

function mint(secret, ttlSeconds, nowMs, tag) {
    const expiry = Math.floor((nowMs || Date.now()) / 1000) + ttlSeconds;
    const username = expiry + ':' + (tag || crypto.randomBytes(8).toString('hex'));
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    return { username: username, credential: credential, expiry: expiry };
}

// Sliding one-hour window counters, per key. Bounded: stale keys are swept.
function RateWindow() {
    this._hits = new Map();
}
RateWindow.prototype.take = function (key, limit, now) {
    now = now || Date.now();
    const cutoff = now - HOUR_MS;
    let arr = this._hits.get(key);
    if (arr) {
        while (arr.length && arr[0] <= cutoff) arr.shift();
    } else {
        arr = [];
        this._hits.set(key, arr);
    }
    if (arr.length >= limit) {
        return { ok: false, retry_after: Math.max(1, Math.ceil((arr[0] + HOUR_MS - now) / 1000)) };
    }
    arr.push(now);
    if (this._hits.size > 10000) this.sweep(now);
    return { ok: true };
};
RateWindow.prototype.sweep = function (now) {
    const cutoff = (now || Date.now()) - HOUR_MS;
    for (const [k, arr] of this._hits) {
        if (!arr.length || arr[arr.length - 1] <= cutoff) this._hits.delete(k);
    }
};

/**
 * Handle one TURN_CREDENTIALS request. Never throws; returns the ack object.
 * ctx: {config (raw settings block), realmId, key (rate key), now, limiter, realmLimiter}
 */
function handleRequest(ctx) {
    const cfg = normalizeConfig(ctx.config);
    if (!cfg) return { ok: false, code: 404, message: 'TURN credentials not enabled' };
    if (cfg.realm && ctx.realmId !== cfg.realm) return { ok: false, code: 403, message: 'not permitted for this realm' };
    const now = ctx.now || Date.now();
    const r1 = ctx.realmLimiter.take(String(ctx.realmId), cfg.realmRate, now);
    if (!r1.ok) return { ok: false, code: 429, message: 'TURN credential rate exceeded', retry_after: r1.retry_after };
    const r2 = ctx.limiter.take(String(ctx.realmId) + '\u0000' + String(ctx.key), cfg.rate, now);
    if (!r2.ok) return { ok: false, code: 429, message: 'TURN credential rate exceeded', retry_after: r2.retry_after };
    let secret;
    try { secret = readSecret(cfg.secretFile); }
    catch (e) { return { ok: false, code: 503, message: 'TURN credentials unavailable' }; }
    const m = mint(secret, cfg.ttl, now);
    return { ok: true, urls: cfg.urls.slice(), username: m.username, credential: m.credential, ttl: cfg.ttl };
}

module.exports = {
    normalizeConfig: normalizeConfig,
    mint: mint,
    RateWindow: RateWindow,
    handleRequest: handleRequest,
    DEFAULT_TTL_SECONDS: DEFAULT_TTL_SECONDS,
};
