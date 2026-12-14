/**
 * @file alerts.js
 *
 * Operator alerts for broker failures, sent as TYO Notify (ntfy-compatible)
 * pushes so a dead relay or a crash-restart reaches a phone instead of only
 * the journal.
 *
 * settings.json:
 *   "alerts": {
 *     "enabled": true,
 *     "url": "https://freemq.tyo.com.au/notify/<topic>",
 *     "token_file": "/etc/tyo-mq/alerts.token",   // or "token": "..."
 *     "name": "bus gateway",                       // shown in titles (default: cluster node id / hostname)
 *     "repeat_ms": 600000,                         // same alert key at most once per window
 *     "on_start": true                             // announce every (re)start
 *   }
 *
 * Never throws and never blocks: a failed alert is logged and dropped. The
 * token is read from disk per send (so rotation needs no restart) and never
 * logged.
 */

'use strict';

const fs = require('fs');
const os = require('os');

function Alerts(options) {
    options = options || {};
    this.logger = options.logger || null;
    this.fetch = options.fetch || (options.config && typeof options.config.fetch === 'function' ? options.config.fetch : null)
        || (typeof fetch === 'function' ? fetch : null);
    this.now = options.now || Date.now;
    this.lastSent = {};
    this.configure(options.config);
}

Alerts.prototype.configure = function (config) {
    config = config || {};
    this.config = config;
    this.enabled = !!(config.enabled !== false && config.url && this.fetch && (config.token || config.token_file || config.tokenFile || config.no_token));
    this.repeatMs = Number(config.repeat_ms || config.repeatMs) || 10 * 60 * 1000;
};

Alerts.prototype.setName = function (name) {
    this.defaultName = name;
};

Alerts.prototype.name = function () {
    return this.config.name || this.defaultName || os.hostname();
};

Alerts.prototype._token = function () {
    if (this.config.token)
        return String(this.config.token).trim();
    var file = this.config.token_file || this.config.tokenFile;
    if (!file)
        return null;
    try {
        return fs.readFileSync(file, 'utf8').trim();
    }
    catch (err) {
        this._log('warn', 'Alert token unreadable (' + file + '): ' + err.code);
        return null;
    }
};

Alerts.prototype._log = function (level, text) {
    if (!this.logger) return;
    var fn = this.logger[level] || this.logger.log;
    if (typeof fn === 'function') fn.call(this.logger, text);
};

/**
 * send(key, {title, message, priority, tags, force})
 * `key` deduplicates: the same key is sent at most once per repeat window
 * unless `force`. Returns a promise resolving true when sent.
 */
Alerts.prototype.send = function (key, alert) {
    alert = alert || {};
    if (!this.enabled)
        return Promise.resolve(false);

    var now = this.now();
    if (!alert.force && this.lastSent[key] && now - this.lastSent[key] < this.repeatMs)
        return Promise.resolve(false);
    this.lastSent[key] = now;

    var headers = {
        'Title': ('tyo-mq ' + this.name() + ': ' + (alert.title || key)).replace(/[\r\n]+/g, ' '),
        'Priority': String(alert.priority || 3),
        'X-Tyo-Sender': os.hostname(),
        'Content-Type': 'text/plain; charset=utf-8'
    };
    if (alert.tags) headers['Tags'] = alert.tags;
    var token = this._token();
    if (token) headers['Authorization'] = 'Bearer ' + token;

    var self = this;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 10000) : null;
    if (timer && timer.unref) timer.unref();

    return Promise.resolve().then(function () {
        return self.fetch(self.config.url, {
            method: 'POST',
            headers: headers,
            body: String(alert.message || ''),
            signal: controller ? controller.signal : undefined
        });
    }).then(function (res) {
        if (timer) clearTimeout(timer);
        if (res && res.ok === false) {
            self._log('warn', 'Alert "' + key + '" rejected by notify endpoint: HTTP ' + res.status);
            return false;
        }
        self._log('log', 'Alert sent: ' + key);
        return true;
    }).catch(function (err) {
        if (timer) clearTimeout(timer);
        self._log('warn', 'Alert "' + key + '" failed: ' + (err && err.message));
        return false;
    });
};

/** Forget a dedupe key so the next send of it goes out immediately. */
Alerts.prototype.reset = function (key) {
    delete this.lastSent[key];
};

module.exports = Alerts;
