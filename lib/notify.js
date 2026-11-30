'use strict';

// TYO Notify — ntfy-compatible message model + in-memory topic ring.
//
// Pure, transport-agnostic helpers used by the broker's public /notify HTTP
// surface (see docs/specs/2026-08-20-tyo-notify-service-design.md). No socket,
// no storage, no account data — this is the "publish a message to a topic and
// it appears on your phone" primitive, isolated to the reserved `notify` realm.
//
// "ntfy" here means the reference wire-format (ntfy.sh) we stay compatible
// with; the TYO product is TYO Notify.

var crypto = require('crypto');

// ── topic keys ────────────────────────────────────────────────────────────────
// Same charset ntfy allows: letters, digits, dash, underscore, 1..64 chars.
// (A stricter-than-realm charset also keeps the value safe as a Map key.)
var TOPIC_RE = /^[-_A-Za-z0-9]{1,64}$/;

function isValidTopic (topic) {
    return typeof topic === 'string' && TOPIC_RE.test(topic);
}

// ── priority ──────────────────────────────────────────────────────────────────
// 1..5, or the ntfy names. Default 3 (ntfy "default").
var PRIORITY_NAMES = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };

function parsePriority (v) {
    if (v === undefined || v === null || v === '') return 3;
    var s = String(v).trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(PRIORITY_NAMES, s))
        return PRIORITY_NAMES[s];
    var n = parseInt(s, 10);
    if (!isNaN(n) && n >= 1 && n <= 5) return n;
    return 3;
}

// ── tags ──────────────────────────────────────────────────────────────────────
var MAX_TAGS = 20;
var MAX_TAG_LEN = 64;
var MAX_TITLE_LEN = 256;
var MAX_SENDER_LEN = 64;

// ── Header text decoding (1.12.4) ───────────────────────────────────────────
// HTTP headers are ASCII on the wire. Publishers with non-ASCII titles/senders
// (a Chinese clinic message, store-api's gateway) send RFC 2047 encoded words,
// `=?UTF-8?B?…?=` / `=?UTF-8?Q?…?=`, as ntfy accepts; some clients (curl) send
// raw UTF-8 bytes, which Node surfaces as a latin1 string. decodeHeaderText
// handles both: encoded words (charsets utf-8, iso-8859-1/latin1, us-ascii;
// adjacent words joined per RFC 2047 §6.2) and a latin1-looking string that
// re-reads as valid UTF-8. Plain ASCII and JSON-body values pass through
// unchanged (an encoded word inside a JSON value is decoded too, like ntfy).
var ENCODED_WORD_RE = /=\?([A-Za-z0-9_-]+)\?([BbQq])\?([^?\s]*)\?=/g;
function decodeEncodedWordPayload(charset, enc, text) {
    var bytes;
    if (enc === 'B' || enc === 'b') {
        if (!/^[A-Za-z0-9+/]*=*$/.test(text)) return null;
        bytes = Buffer.from(text, 'base64');
    } else {
        var q = text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); });
        bytes = Buffer.from(q, 'latin1');
    }
    var cs = String(charset).toLowerCase();
    if (cs === 'utf-8' || cs === 'utf8') {
        var out = bytes.toString('utf8');
        return out.indexOf('\uFFFD') === -1 ? out : null;
    }
    if (cs === 'iso-8859-1' || cs === 'latin1' || cs === 'us-ascii' || cs === 'ascii') return bytes.toString('latin1');
    return null;                                  // unknown charset: leave the word as-is
}
function decodeHeaderText(value) {
    if (value == null) return value;
    var str = String(value);
    if (str.indexOf('=?') !== -1) {
        // Join adjacent encoded words (whitespace between two words is dropped).
        str = str.replace(/(\?=)\s+(=\?)/g, '$1$2').replace(ENCODED_WORD_RE, function (whole, charset, enc, text) {
            var d = decodeEncodedWordPayload(charset, enc, text);
            return d === null ? whole : d;
        });
    }
    // Raw UTF-8 bytes surfaced as latin1: every char ≤ 0xFF, at least one ≥ 0x80,
    // and the byte string decodes as UTF-8 without replacement characters.
    // Repeated (bounded) because a client or proxy that UTF-8-encodes an already
    // latin1-looking value arrives double-encoded — Node's own http client does
    // this for header values with chars ≥ 0x80 — and one pass only peels one layer.
    for (var pass = 0; pass < 3 && /[\u0080-\u00FF]/.test(str) && !/[\u0100-\uFFFF]/.test(str); pass++) {
        var re = Buffer.from(str, 'latin1').toString('utf8');
        if (re.indexOf('\uFFFD') !== -1 || re.length >= str.length) break;
        str = re;
    }
    return str.replace(/[\r\n\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}
var MAX_CLICK_LEN = 2048;

function parseTags (v) {
    if (!v) return [];
    if (Array.isArray(v)) v = v.join(',');
    return String(v).split(',')
        .map(function (t) { return t.trim(); })
        .filter(function (t) { return t.length > 0 && t.length <= MAX_TAG_LEN; })
        .slice(0, MAX_TAGS);
}

// ── actions (ntfy subset; spec 2026-08-28) ────────────────────────────────────
// Buttons the phone renders (shade: first 3, card: all). Cap 6 (laxer than
// ntfy's 3, format-identical). https-only; fail-loud — the publish path 400s
// on any violation rather than silently stripping a pipeline's buttons.
var MAX_ACTIONS = 6;
var MAX_ACTION_LABEL = 64;
var MAX_ACTION_URL = 2048;
var MAX_ACTION_BODY = 1024;
var MAX_ACTION_HEADERS = 8;
var MAX_ACTION_HEADER_LEN = 256;
var ACTION_METHODS = ['GET', 'POST', 'PUT', 'DELETE'];

// Returns {actions: [...normalized]} or {error: 'reason'}. Never throws.
function validateActions (raw) {
    if (!Array.isArray(raw)) return { error: 'actions must be an array' };
    if (raw.length > MAX_ACTIONS) return { error: 'too many actions (max ' + MAX_ACTIONS + ')' };
    var out = [];
    for (var i = 0; i < raw.length; i++) {
        var a = raw[i];
        if (!a || typeof a !== 'object' || Array.isArray(a))
            return { error: 'action ' + i + ': must be an object' };
        if (a.action !== 'http' && a.action !== 'view')
            return { error: 'action ' + i + ": type must be 'http' or 'view'" };
        if (typeof a.label !== 'string' || !a.label || a.label.length > MAX_ACTION_LABEL)
            return { error: 'action ' + i + ': label required (max ' + MAX_ACTION_LABEL + ')' };
        if (typeof a.url !== 'string' || a.url.indexOf('https://') !== 0 || a.url.length > MAX_ACTION_URL)
            return { error: 'action ' + i + ': url must be https (max ' + MAX_ACTION_URL + ')' };
        var norm = { action: a.action, label: a.label, url: a.url };
        if (a.action === 'http') {
            if (a.method !== undefined && typeof a.method !== 'string')
                return { error: 'action ' + i + ': method must be a string' };
            var method = a.method === undefined ? 'POST' : a.method.toUpperCase();
            if (ACTION_METHODS.indexOf(method) === -1)
                return { error: 'action ' + i + ': method must be one of ' + ACTION_METHODS.join('/') };
            norm.method = method;
            if (a.body !== undefined) {
                if (typeof a.body !== 'string' || a.body.length > MAX_ACTION_BODY)
                    return { error: 'action ' + i + ': body must be a string (max ' + MAX_ACTION_BODY + ')' };
                norm.body = a.body;
            }
            if (a.headers !== undefined) {
                if (!a.headers || typeof a.headers !== 'object' || Array.isArray(a.headers))
                    return { error: 'action ' + i + ': headers must be an object' };
                var keys = Object.keys(a.headers);
                if (keys.length > MAX_ACTION_HEADERS)
                    return { error: 'action ' + i + ': too many headers (max ' + MAX_ACTION_HEADERS + ')' };
                var headers = {};
                for (var k = 0; k < keys.length; k++) {
                    // Same prototype-pollution posture as isUnsafePubKey on
                    // realm/topic keys — and fail-loud rather than the silent
                    // drop a plain-object assignment of __proto__ would cause.
                    if (keys[k] === '__proto__' || keys[k] === 'constructor' || keys[k] === 'prototype')
                        return { error: 'action ' + i + ': unsafe header name' };
                    var v = a.headers[keys[k]];
                    if (typeof v !== 'string' || v.length > MAX_ACTION_HEADER_LEN || keys[k].length > MAX_ACTION_HEADER_LEN)
                        return { error: 'action ' + i + ': header entries must be strings (max ' + MAX_ACTION_HEADER_LEN + ')' };
                    headers[keys[k]] = v;
                }
                norm.headers = headers;
            }
        }
        out.push(norm);
    }
    return { actions: out };
}

// ── push mode ─────────────────────────────────────────────────────────────────
// content-ful vs contentless wake vs no phone push. Default 'wake' (the
// privacy-first choice); the publisher opts in to 'content' per message.
function parsePush (headerVal, queryVal) {
    var v = (queryVal !== undefined && queryVal !== null && queryVal !== '')
        ? queryVal : headerVal;
    if (v === undefined || v === null || v === '') return 'wake';
    var s = String(v).trim().toLowerCase();
    if (s === 'content' || s === 'message' || s === 'full') return 'content';
    if (s === 'off' || s === 'none' || s === 'no' || s === '0' || s === 'false') return 'off';
    return 'wake';
}

// ── canonical message ─────────────────────────────────────────────────────────
// Build the ntfy-shaped message object delivered to subscribers and cached in
// the ring. Empty optional fields are omitted so the JSON stays lean.
// Normalize a client-supplied message time to unix SECONDS. Accepts a plausible
// seconds value (year ~2001–2096); rejects garbage AND millisecond values (so a
// Date.now() sent by mistake can't land a card in the year 56000), falling back
// to the broker's receipt time.
function normalizeTime (t) {
    var n = Math.floor(Number(t));
    if (Number.isFinite(n) && n > 1000000000 && n < 4000000000) return n;
    return Math.floor(Date.now() / 1000);
}

function buildMessage (opts) {
    opts = opts || {};
    var msg = {
        id: opts.id || ('n-' + crypto.randomBytes(9).toString('hex')),
        time: normalizeTime(opts.time),
        event: 'message',
        topic: opts.topic,
        message: opts.message != null ? String(opts.message) : ''
    };
    // Bound optional fields so an oversized JSON-body field can't bloat the ring,
    // the SSE frame, or blow the FCM 4KB data limit downstream.
    if (opts.title) msg.title = decodeHeaderText(opts.title).slice(0, MAX_TITLE_LEN);
    var pr = parsePriority(opts.priority);
    if (pr !== 3) msg.priority = pr;
    var tags = Array.isArray(opts.tags) ? opts.tags.slice(0, MAX_TAGS) : parseTags(opts.tags != null ? decodeHeaderText(opts.tags) : opts.tags);
    if (tags.length) msg.tags = tags.map(function (t) { return String(t).slice(0, MAX_TAG_LEN); });
    if (opts.click) msg.click = String(opts.click).slice(0, MAX_CLICK_LEN);
    if (Array.isArray(opts.actions) && opts.actions.length) msg.actions = opts.actions;
    if (opts.markdown) msg.content_type = 'text/markdown';
    else if (opts.contentType) msg.content_type = String(opts.contentType);
    // Absolute expiry (unix SECONDS), already validated by parseExpires. A
    // message past it is never served from the ring and the app hides it —
    // built for short-lived codes (TYO ID 2FA), harmless for everything else.
    if (opts.expires) msg.expires = Number(opts.expires);
    // Sender display name, self-asserted by the publisher ("TYO ID",
    // "Queensland Children's Hospital"): the topic id is an address, this is
    // what a person reads. Not verified today — a "verified" mark can later be
    // stamped by the broker from the publisher-token record that authenticated
    // the publish; this field is just the label.
    if (opts.sender) msg.sender = decodeHeaderText(opts.sender).slice(0, MAX_SENDER_LEN);
    return msg;
}

// Parse a producer-supplied expiry: a duration in seconds from now ("300")
// or an absolute unix-seconds time ("1763300000"). Returns {expires} (unix
// seconds), {} when absent, or {error} — must be in the future and at most
// 7 days out. Anything else (negative, NaN, past, too far) is a 400 upstream.
var MAX_EXPIRES_S = 7 * 24 * 3600;
function parseExpires (v, nowMs) {
    if (v === undefined || v === null || v === '') return {};
    var n = Number(String(v).trim());
    if (!Number.isFinite(n) || n <= 0 || Math.floor(n) !== n) return {error: 'expires must be a positive integer (seconds from now, or unix seconds)'};
    var nowS = Math.floor((nowMs || Date.now()) / 1000);
    var abs = n > 1000000000 ? n : nowS + n;        // absolute when it looks like a timestamp
    if (abs <= nowS) return {error: 'expires is in the past'};
    if (abs - nowS > MAX_EXPIRES_S) return {error: 'expires is more than 7 days out'};
    return {expires: abs};
}

// ── topic ring ────────────────────────────────────────────────────────────────
// In-memory, per-topic, TTL-bounded buffer purely to serve `?since=` catch-up.
// Non-durable by design: lost on restart, never written to account storage.
function NotifyRing (opts) {
    opts = opts || {};
    this.ttlMs = opts.ttlMs || 12 * 60 * 60 * 1000; // 12h, like ntfy
    this.maxPerTopic = opts.maxPerTopic || 100;
    this.maxTopics = opts.maxTopics || 5000;
    this._topics = new Map(); // topic -> { msgs: [{at, msg}], last: ms }
}

NotifyRing.prototype._evictTopicsIfNeeded = function () {
    if (this._topics.size <= this.maxTopics) return;
    // LRU: drop the least-recently-touched topics until back under the cap.
    var entries = Array.from(this._topics.entries());
    entries.sort(function (a, b) { return a[1].last - b[1].last; });
    var toDrop = this._topics.size - this.maxTopics;
    for (var i = 0; i < toDrop; i++)
        this._topics.delete(entries[i][0]);
};

NotifyRing.prototype._prune = function (entry, now) {
    var cutoff = now - this.ttlMs;
    while (entry.msgs.length && entry.msgs[0].at < cutoff)
        entry.msgs.shift();
};

NotifyRing.prototype.append = function (topic, msg, now) {
    if (now === undefined) now = Date.now();
    var entry = this._topics.get(topic);
    if (!entry) { entry = { msgs: [], last: now }; this._topics.set(topic, entry); }
    entry.last = now;
    this._prune(entry, now);
    entry.msgs.push({ at: now, msg: msg });
    if (entry.msgs.length > this.maxPerTopic)
        entry.msgs.splice(0, entry.msgs.length - this.maxPerTopic);
    this._evictTopicsIfNeeded();
    return msg;
};

// since: 'all' | a message id | a duration with unit ('30s','10m','2h','1d').
// Returns the matching cached messages (oldest→newest). An unknown id yields
// the whole retained window (ntfy's "give me what you have" behaviour).
NotifyRing.prototype.since = function (topic, since, now) {
    if (now === undefined) now = Date.now();
    var entry = this._topics.get(topic);
    if (!entry) return [];
    this._prune(entry, now);
    // Expired messages are never replayed: a reconnecting app must not be
    // handed a dead one-time code.
    var all = entry.msgs.filter(function (r) { return !(r.msg && r.msg.expires && r.msg.expires * 1000 <= now); });
    var pick = function (r) { return r.msg; };

    if (since === undefined || since === null || since === '') return [];
    if (since === 'all') return all.map(pick);

    var durMatch = /^(\d+)([smhd])$/.exec(String(since));
    if (durMatch) {
        var mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[durMatch[2]];
        var cutoff = now - parseInt(durMatch[1], 10) * mult;
        return all.filter(function (r) { return r.at >= cutoff; }).map(pick);
    }

    // otherwise treat as a message id → everything strictly after it
    for (var i = 0; i < all.length; i++)
        if (all[i].msg.id === since)
            return all.slice(i + 1).map(pick);
    return all.map(pick); // unknown id → the whole window
};

NotifyRing.prototype.topicCount = function () { return this._topics.size; };

module.exports = {
    decodeHeaderText: decodeHeaderText,
    TOPIC_RE: TOPIC_RE,
    isValidTopic: isValidTopic,
    parsePriority: parsePriority,
    parseTags: parseTags,
    parsePush: parsePush,
    validateActions: validateActions,
    MAX_ACTIONS: MAX_ACTIONS,
    buildMessage: buildMessage,
    parseExpires: parseExpires,
    normalizeTime: normalizeTime,
    NotifyRing: NotifyRing
};
