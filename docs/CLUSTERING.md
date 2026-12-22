# tyo-mq Clustering Setup

This guide sets up multiple tyo-mq nodes (one per VM) that share one Redis.

## What clustering currently provides

| Capability | Status |
|------------|--------|
| Settings sync — realms, pre-shared keys, acceptance flags, approved/revoked tokens, persistence config applied on any node propagate to every node | ✅ |
| Cluster-wide manager-proof replay protection (a signed manager command works on exactly one node) | ✅ |
| Durable message replay across nodes — a durable subscriber can reconnect to a *different* node and still receive its queued messages (requires `storage: "redis"`) | ✅ |
| Live message routing across nodes — a producer on node A reaches live subscribers on node B (plain, topic, and realm-broadcast messages relayed via Redis pub/sub) | ✅ |
| Pending authorization requests — submit on any node, poll and decide from any node; the requester is notified on whichever node holds its socket | ✅ |

**Delivery semantics across nodes:** the origin node delivers with full
semantics (live, durable enqueue, group selection). Peer nodes deliver
relayed messages to their locally connected subscribers only — durable
enqueueing happens exactly once, on the origin node. Durable + ACK delivery
remains at-least-once: a durable consumer that switches nodes may see a
duplicate after the switch, so handlers should stay idempotent.

**Consumer groups are per-node:** each node load-balances a group among its
own members and relayed messages skip group subscriptions, so members of one
group should connect to the same node (pin the group's workers to one
backend, or use sticky sessions keyed so they land together).

## Architecture

```
                        ┌─────────────┐
              ┌────────►│  Redis      │◄────────┐
              │         │ 10.0.0.5    │         │
              │         └──────▲──────┘         │
              │                │                │
        ┌─────┴─────┐    ┌─────┴─────┐    ┌─────┴─────┐
        │ tyo-mq    │    │ tyo-mq    │    │ tyo-mq    │
        │ node VM 1 │    │ node VM 2 │    │ node VM 3 │
        └─────▲─────┘    └─────▲─────┘    └─────▲─────┘
              │                │                │
              └──────── load balancer ──────────┘
                    (sticky sessions required)
```

- All tyo-mq nodes are equal peers — there is no "master" node.
- One shared Redis is the source of truth for managed settings, manager-proof
  nonces, and durable message queues. It can run on a dedicated small VM, on
  one of the tyo-mq VMs, or be a managed service (ElastiCache, Memorystore…).
- Keep Redis and the nodes in the same VPC/region — sub-millisecond RTT.

## 1. Set up the shared Redis

On the Redis VM (Debian/Ubuntu shown):

```bash
sudo apt-get install redis-server
```

Edit `/etc/redis/redis.conf`:

```conf
bind 10.0.0.5            # the private address the nodes will reach
requirepass <strong-password>
maxmemory 256mb          # cap it; queues + settings stay far below this
maxmemory-policy noeviction
appendonly yes           # survive Redis restarts with queued messages intact
```

```bash
sudo systemctl restart redis-server
```

Firewall: allow port 6379 **only** from the tyo-mq node VMs. Never expose
Redis to the internet.

For high availability, add a replica plus Redis Sentinel (or use a managed
Redis) — tyo-mq only needs a single connection URL either way.

## 2. Configure every tyo-mq node identically

Create the same `/etc/tyo-mq/settings.json` on **every** node:

```json
{
  "storage": "redis",
  "storage_options": {
    "url": "redis://:<strong-password>@10.0.0.5:6379/0",
    "prefix": "tyo-mq"
  },
  "cluster": {
    "enabled": true
  },
  "auth": {
    "enabled": true
  }
}
```

- `cluster.redis_url` is optional — it defaults to `storage_options.url`, so
  most deployments configure Redis exactly once. Set it only when settings
  sync should use a different Redis than message storage.
- Optional cluster fields: `prefix` (key/channel namespace, default
  `tyo-mq:cluster`) and `node_id` (defaults to a random id per process).
- Cluster config is read at startup; changing it requires a node restart.
  Everything else in the file stays hot-reloadable.

Create the same `.env` on every node, with the **same admin token**:

```bash
TYO_MQ_AUTH_ENABLED=true
TYO_MQ_ADMIN_TOKEN=<one-shared-admin-token>
TYO_MQ_SETTINGS_FILE=/etc/tyo-mq/settings.json
```

Setting `TYO_MQ_ADMIN_TOKEN` explicitly matters in a cluster: if you let each
node auto-generate its own token on first start, the last node to publish its
settings wins and the other nodes' generated tokens stop working. One shared
token avoids the race (approved client tokens have no such problem — they are
created once and synced).

Start each node:

```bash
npm start                      # or: node server.js --port 17352
```

The log line `Cluster sync active (node <id>)` confirms the node joined.

## 3. Load balancer

socket.io needs sticky sessions (its handshake spans multiple requests).
Live routing works across nodes, so producers and consumers may land on
different backends — only consumer-group members should be kept together
(see above).

nginx example:

```nginx
upstream tyo_mq {
    ip_hash;                          # sticky by client IP
    server 10.0.0.11:17352;
    server 10.0.0.12:17352;
    server 10.0.0.13:17352;
}

server {
    listen 443 ssl;
    location / {
        proxy_pass http://tyo_mq;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;     # websocket upgrade
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 86400;
    }
}
```

## 3b. Alternative: a floating IP instead of a load balancer

If every client connects with `transports: ["websocket"]` (the official
tyo-mq clients do), socket.io's handshake is a single upgraded connection
and sticky sessions are unnecessary. A two-node LAN deployment can then skip
the balancer: give the cluster one floating IP (VRRP via keepalived) and a
DNS name for it, point clients at that name, and let the IP follow a healthy
node. Both nodes run tyo-mq all the time; live routing between them goes
through Redis as described above.

Redis is the shared state, so it needs the same treatment: run the primary on
the node that normally holds the VIP and a replica on the other, and let
keepalived's notify script promote the replica when the VIP moves. Both
brokers then point at `redis://…@<VIP>:6379` and reconnect to whichever
instance is primary.

```conf
# /etc/keepalived/keepalived.conf on the PRIMARY node (BACKUP node: state BACKUP, lower priority)
vrrp_script chk_tyo_mq {
    script "/usr/bin/curl -fsS -m 2 http://127.0.0.1:17352/health"
    interval 3
    fall 2
    rise 2
}
vrrp_instance TYO_MQ {
    state MASTER
    interface eth0
    virtual_router_id 52
    priority 150              # BACKUP: 100
    advert_int 1
    nopreempt                 # fail back by hand, after re-syncing Redis
    authentication { auth_type PASS  auth_pass <short-shared-secret> }
    virtual_ipaddress { 10.0.0.50/24 }
    track_script { chk_tyo_mq }
    notify_master "/usr/local/sbin/tyo-mq-redis-promote"
    notify_backup "/usr/local/sbin/tyo-mq-redis-demote 10.0.0.50"
}
```

```bash
# /usr/local/sbin/tyo-mq-redis-promote — this node now owns the VIP
redis-cli -a "$REDIS_PASSWORD" REPLICAOF NO ONE
# /usr/local/sbin/tyo-mq-redis-demote <vip> — the other node owns the VIP
redis-cli -a "$REDIS_PASSWORD" REPLICAOF "$1" 6379
```

Redis on both nodes: `bind 0.0.0.0` (firewalled to the two nodes),
`requirepass`/`masterauth` set to the same password, `appendonly yes`,
`replica-serve-stale-data no`. With `nopreempt`, a recovered primary stays
BACKUP (and re-syncs as a replica) until you move the VIP back deliberately.

## 4. Verify the cluster

From any machine that can reach the nodes:

```bash
# 1. Settings written through node 1...
TYO_MQ_HOST=10.0.0.11 npm run manager     # add a realm, set a consumer key

# 2. ...are enforced by node 2:
TYO_MQ_HOST=10.0.0.12 npm run manager     # option 1: Show auth settings
```

Both nodes must show the same realms, `key_configured` flags, and token list.
A consumer connecting to any node with the realm's pre-shared key must get
`AUTH_OK`; without it, `AUTH_FAIL 401` — on every node.

## How the sync works

- The full managed settings document lives in Redis under
  `<prefix>:settings`, with a revision counter and a
  `<prefix>:settings:changed` pub/sub channel.
- Any node that applies a signed management command (or approves an
  authorization request) writes the document and publishes the change; peers
  fetch and adopt it, then refresh their local `settings.json` file cache.
  Changes published by a node are ignored by that same node (echo guard).
- A node that starts with an empty cluster seeds Redis from its local
  settings; a node that joins an existing cluster adopts the Redis document
  as the source of truth (its local file is overwritten).
- Manager-proof nonces are claimed in Redis with `SET NX PX` (10-minute TTL,
  double the proof timestamp window), so a captured signed command cannot be
  replayed against another node.
- If Redis is briefly unavailable, nodes keep serving with their last-known
  settings; management commands still apply locally and replay protection
  falls back to per-node (fail-open). Re-sync happens on the next successful
  publish.

## Redis outages and health

- A Redis connection error never stops the broker. node-redis reconnects by
  itself and re-subscribes the relay channels. While the link is down, messages
  produced on other nodes don't reach this node's consumers.
- If Redis is unreachable when the broker **starts**, cluster sync retries with
  backoff (5 s doubling to 60 s; tune with `cluster.retry_min_ms` /
  `cluster.retry_max_ms`) until it connects. Before 1.12.12 a single failed
  start left the node out of the cluster until a manual restart.
- `GET /health` reports `cluster`: `ok`, `connecting`, `down`, `retrying` or
  `off` (null when clustering is disabled). It also reports `storage`
  (`backend`, `fell_back`) when durable storage was probed. The status stays
  200, so a keepalived check does not move the VIP because of a shared-Redis
  outage that affects both nodes.

## Heartbeat for busy clients

The broker pings every client every 5 s and drops one that hasn't answered
within 10 s. That's right for phones, where push wake depends on noticing a
dead client fast. A client that blocks its event loop for longer, such as a
trading server doing heavy work at bar close, is dropped while it's still
alive, and anything it emits during the stall is lost. Lengthen the window per
node with environment variables (a systemd drop-in, for example):

```ini
# /etc/systemd/system/tyo-mq.service.d/heartbeat.conf
[Service]
Environment=TYO_MQ_PING_INTERVAL_MS=25000
Environment=TYO_MQ_PING_TIMEOUT_MS=60000
```

Values from 1000 to 600000 ms are accepted. Anything else is ignored and logged,
and the broker logs the values in force at startup. Clients adopt the server's
values on connect. Give every node in a cluster the same values. The trade-off:
a client that has really died is noticed only after up to interval + timeout
(85 s with the values above).

## Failure alerts (TYO Notify)

Any ntfy-compatible publish endpoint can receive the broker's failure alerts:

```json
"alerts": {
  "enabled": true,
  "url": "https://freemq.tyo.com.au/notify/<private-topic>",
  "token_file": "/etc/tyo-mq/alerts.token",
  "name": "bus gateway"
}
```

The broker sends an alert when:

| Event | Priority |
|---|---|
| the broker starts (a crash or reboot restart shows up here; disable with `"on_start": false`) | 3 |
| the broker crashes (it still exits 1 for systemd; disable with `"crash": false`) | 5 |
| cluster sync fails to start, or has not connected 15 s after start | 5 |
| the cluster Redis link has been down for 15 s (`cluster.down_alert_after_ms`) | 5 |
| the cluster link recovers | 3 |
| a relay publish fails | 5 |
| durable storage falls back to sqlite at startup | 4 |

Each alert key repeats at most once per `repeat_ms` (default 10 min). The token
file is read on every send, so you can rotate it without a restart, and the
token never appears in logs or alert text.

## Sizing

For settings sync alone, Redis traffic is a few commands per management
action — idle otherwise. With `storage: "redis"`, memory grows with the
offline durable backlog (roughly payload + ~0.5 KB per queued message). A
1-core / 512 MB Redis VM is comfortable for typical fleets; cap it with
`maxmemory` as shown above.
