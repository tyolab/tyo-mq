var Params = require('node-programmer/params');
var Server = require('./lib/server');
var env = require('./lib/env');

env.loadEnvFile(process.env.TYO_MQ_ENV_FILE || '.env');

var params = new Params({
    "port": null,
    "auth-store": null,
});

var opts = params.getOpts();

// The SQLite auth store is strictly opt-in. Enable it explicitly with
// --auth-store [file], TYO_MQ_AUTH_STORE=true|<file>, or an "auth_store"
// block in the settings file; otherwise realms/tokens stay in the JSON
// settings file as always.
var authStore = opts['auth-store'] !== undefined && opts['auth-store'] !== null
    ? opts['auth-store']
    : process.env.TYO_MQ_AUTH_STORE;
if (authStore === 'true' || authStore === true)
    authStore = true;
else if (authStore === 'false' || !authStore)
    authStore = undefined;

var serverOptions = {
    serveClient: false,
    pingInterval: 5000,
    pingTimeout: 10000,
    allowEIO3: true,
    cors: {
        origin: "*",
        methods: ["GET", "POST"],
        credentials: true
    },
    perMessageDeflate: {
        threshold: 2048, // defaults to 1024

        zlibDeflateOptions: {
            chunkSize: 8 * 1024, // defaults to 16 * 1024
        },

        zlibInflateOptions: {
            windowBits: 14, // defaults to 15
            memLevel: 7, // defaults to 8
        },

        clientNoContextTakeover: true, // defaults to negotiated value.
        serverNoContextTakeover: true, // defaults to negotiated value.
        serverMaxWindowBits: 10, // defaults to negotiated value.

        concurrencyLimit: 20, // defaults to 10
    },
    auth: {
        enabled: process.env.TYO_MQ_AUTH_ENABLED === 'true',
        env_file: process.env.TYO_MQ_ENV_FILE || '.env',
        auto_admin_token: process.env.TYO_MQ_AUTO_ADMIN_TOKEN !== 'false'
    },
    auth_store: authStore,
};

// Max socket.io frame size in bytes. The library default is 50 MB — far larger
// than any real message needs and a memory-spike risk on small hosts; bulk data
// belongs on HTTP, not the bus. Set TYO_MQ_MAX_HTTP_BUFFER_SIZE per deploy to
// cap it. NB: this also bounds /remote desktop frames (base64 JPEG), so leave
// headroom on hosts that serve remote-desktop.
var maxHttpBufferSize = parseInt(process.env.TYO_MQ_MAX_HTTP_BUFFER_SIZE, 10);
if (Number.isFinite(maxHttpBufferSize) && maxHttpBufferSize > 0)
    serverOptions.maxHttpBufferSize = maxHttpBufferSize;

// Heartbeat: socket.io pings every pingInterval and drops a client that has
// not answered within pingTimeout. The 5 s / 10 s default notices a dead phone
// fast (push wake depends on it). A bus whose clients can block their event
// loop for >10 s (trading servers at bar close) needs a longer window, or the
// broker drops a live client and anything it emits in the stall is lost. Set
// per deploy, e.g. TYO_MQ_PING_INTERVAL_MS=25000 TYO_MQ_PING_TIMEOUT_MS=60000.
['PING_INTERVAL', 'PING_TIMEOUT'].forEach(function (name) {
    var raw = process.env['TYO_MQ_' + name + '_MS'];
    if (raw === undefined || raw === '')
        return;
    var ms = parseInt(raw, 10);
    var key = name === 'PING_INTERVAL' ? 'pingInterval' : 'pingTimeout';
    if (!Number.isFinite(ms) || ms < 1000 || ms > 600000) {
        console.error('Ignoring TYO_MQ_' + name + '_MS=' + JSON.stringify(raw) + ' (want 1000-600000 ms); keeping ' + serverOptions[key]);
        return;
    }
    serverOptions[key] = ms;
});

var server = new Server(serverOptions);
if (server.logger && server.logger.log)
    server.logger.log('Heartbeat: pingInterval ' + serverOptions.pingInterval + ' ms, pingTimeout ' + serverOptions.pingTimeout + ' ms');

if (process.env.TYO_MQ_SETTINGS_FILE)
    server.loadSettings(process.env.TYO_MQ_SETTINGS_FILE);

server.start(opts.port ? parseInt(opts.port) : undefined);

module.exports = server;
