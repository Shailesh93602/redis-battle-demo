# redis-battle-demo

Reference implementation for two distributed-systems patterns used in [EduScale](https://github.com/Shailesh93602/eduscale):

| Pattern                  | Library                    | What it solves                                                |
| ------------------------ | -------------------------- | ------------------------------------------------------------- |
| Multi-instance Socket.io | `@socket.io/redis-adapter` | Events emitted on instance A reach clients on instances B, C  |
| Distributed mutex        | `redlock`                  | Only one instance runs a periodic tick — no double processing |

## Architecture

```
Browser A ──┐                         ┌── Browser C
            │                         │
       ┌────▼────────────────────────▼────┐
       │  Node instance :3001             │  Node instance :3002
       │  io.adapter(redisAdapter)        │  io.adapter(redisAdapter)
       └────────────┬────────────────────-┘
                    │   pub/sub channels
              ┌─────▼─────┐
              │   Redis   │  ← single source of truth for events
              └─────┬─────┘
                    │   redlock key: "battle:tick:lock:{epoch}"
              only ONE instance wins the lock per tick window
```

The lock key ends in the **tick epoch** (`floor(now / 2000)`), and the winner
never releases it — it expires on its TTL. That detail is the whole guarantee;
see [Redlock — why the key is per-epoch](#redlock--why-the-key-is-per-epoch-and-never-released).

**What happens without the Redis adapter:**

- Browser A connects to instance :3001
- Browser C connects to instance :3002
- A's attack event is only broadcast to clients on :3001 — C never sees it

**What happens without Redlock:**

- Both :3001 and :3002 fire their `setInterval` tick at ~the same time
- Both emit `server_tick` → clients get duplicate events, scores double-count

(…and note that a _badly scoped_ Redlock produces the same duplicates while
looking correct — see [why the key is per-epoch](#redlock--why-the-key-is-per-epoch-and-never-released).)

## Quick start

```bash
# 1. Start Redis
docker compose up -d

# 2. Start two server instances in separate terminals
PORT=3001 node src/server.js
PORT=3002 node src/server.js

# 3. Open both in browser
open http://localhost:3001
open http://localhost:3002

# Join the same room on both tabs, attack from one —
# watch the score update on both tabs even though they
# hit different servers. Watch the tick log show only
# one server per 2-second window (Redlock at work).
```

## Environment variables

| Variable    | Default                  | Description                 |
| ----------- | ------------------------ | --------------------------- |
| `PORT`      | `3001`                   | HTTP port for this instance |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string     |

## Running tests

```bash
docker compose up -d   # Redis — required by the integration suite

npm test               # 62 Jest tests
npm run test:e2e       # 6 Playwright tests — boots a server, drives the real UI
npm run test:coverage
```

| Suite                           | What it tests                                                                             | Real Redis? |
| ------------------------------- | ----------------------------------------------------------------------------------------- | ----------- |
| `tick-race.integration.test.js` | **The headline guarantee**: N separate instances race; exactly one wins each epoch        | **yes**     |
| `redlock.test.js`               | The real `createTicker` with an injected mock Redlock — epoch key, TTL floor, no-release  | no          |
| `config.test.js`                | `server.js` loads and wires the adapter (everything mocked)                               | no          |
| `socket-events.test.js`         | `join_room`, `attack`, `disconnecting` via in-process Socket.io                           | no          |
| `http-endpoints.test.js`        | `/health` and `/metrics` shapes                                                           | no          |
| `e2e/ui.spec.js` (Playwright)   | The browser UI: socket connects, tick counter climbs, score updates, **0 console errors** | **yes**     |

> **A note on the older suites.** `config`, `socket-events` and `http-endpoints`
> deliberately _replicate_ the logic from `src/server.js` inline rather than
> importing it — each says so in its header. That keeps them dependency-free,
> but it means they assert against a copy and cannot fail when `src/` changes.
> `tick-race.integration.test.js` and the Playwright suite exist because of
> that gap: they exercise the shipped code. The distributed-tick guarantee in
> particular was previously "tested" only by a replica, which is why a real
> bug in it went unnoticed (see the section below).

## Key code sections

### Redis adapter — why two separate clients?

```js
// src/server.js
const pubClient = createClient(REDIS_URL);
const subClient = pubClient.duplicate(); // <-- must be a separate connection
io.adapter(createAdapter(pubClient, subClient));
```

Redis pub/sub requires a dedicated connection for the subscriber: once a client
issues `SUBSCRIBE` it enters subscriber mode and can no longer send regular
commands (like `PUBLISH`). The adapter therefore needs **two** connections —
one that stays in subscriber mode to receive broadcasts, and one that stays
free to publish and run other commands.

### Redlock — why `retryCount: 0`?

Setting `retryCount: 0` means: if the lock is already held by another instance,
throw immediately instead of queuing and retrying. The calling instance then
returns early. This is intentional for a periodic tick — it is better to
**skip** a tick than to pile up queued lock attempts that would fire in a burst
once the previous lock releases.

### Redlock — why the key is per-epoch (and never released)

This is the subtle part, and the demo originally got it wrong. The first
version raced for one fixed key and released it in a `finally`:

```js
// BROKEN — don't copy this
lock = await redlock.acquire(["battle:tick:lock"], 1500);
io.emit("server_tick", { at, by: INSTANCE_ID });
await lock.release(); // ~1ms after acquiring
```

Redlock behaves perfectly here: while the lock is held, nobody else can take
it. The problem is that it is only held for the millisecond it takes to emit.
Two instances run independent 2000ms timers with an arbitrary phase offset, so
the second instance's attempt lands _after_ the release and succeeds too.

Measured with two real instances against one Redis for 40 seconds:
**12 of 34 tick windows had both instances emit `server_tick`**, with gaps as
small as 3ms. The mutex only ever excluded literally-simultaneous attempts —
which is not what "only one instance wins each tick" means.

The unit of exclusion is the tick _window_, so the key has to name the window:

```js
// src/tick.js
const epoch = Math.floor((await now()) / TICK_INTERVAL_MS);
try {
  // deliberately not stored and never released — it expires on its TTL
  await redlock.acquire([`battle:tick:lock:${epoch}`], TICK_INTERVAL_MS * 2);
} catch {
  onSkip();
  return { acquired: false, epoch }; // another instance owns this epoch
}
onAcquire();
io.emit("server_tick", { at, by: INSTANCE_ID, epoch });
```

Two properties do the work:

1. **The key names the epoch**, so instances whose timers are out of phase still
   compete for the same key inside a window.
2. **The winner never releases**, so the epoch stays claimed for its whole
   duration. Releasing would re-open it to the next timer that fires — the
   original bug. The TTL (2× the interval) cleans up, so nothing leaks.

`now` is read from **Redis `TIME`**, not each host's clock, so two instances
cannot disagree about which epoch they are in.

Re-measured after the fix, same 40-second two-instance run:

```
instance A: battle_ticks_acquired_total 21   battle_ticks_skipped_total 0
instance B: battle_ticks_acquired_total 0    battle_ticks_skipped_total 21
27 tick emissions across both logs -> 27 unique epochs, 0 duplicated
```

**Trade-off:** if the tick handler throws, the epoch stays claimed and no other
instance retries it. For a heartbeat, dropping one tick beats emitting it
twice — but a job that must not be missed needs an outbox, not a mutex.

## Metrics & Observability

GET /health — JSON health check with live room and client counts
GET /metrics — Prometheus metrics (text/plain; version=0.0.4)

Tracked metrics:
| Metric | Type | Description |
|--------|------|-------------|
| battle_connected_clients | Gauge | Live Socket.io client count |
| battle_active_rooms | Gauge | Battle rooms with ≥1 player |
| battle_attacks_total{team} | Counter | Attack events by team |
| battle_ticks_acquired_total | Counter | Ticks where this instance won the lock |
| battle_ticks_skipped_total | Counter | Ticks skipped (lock held by another instance) |

These metrics expose the distributed-lock behavior directly: in a two-instance setup,
ticks_acquired + ticks_skipped across both instances should equal the total tick count.

## Related

- [EduScale architecture blog post](https://shaileshchaudhari.vercel.app/blog/eduscale-distributed-architecture) _(coming soon)_
- [`@socket.io/redis-adapter` docs](https://socket.io/docs/v4/redis-adapter/)
- [Redlock algorithm](https://redis.io/docs/manual/patterns/distributed-locks/)
