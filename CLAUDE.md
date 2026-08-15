# CLAUDE.md — redis-battle-demo

## Project overview

Standalone "5-minute read" demo of three distributed-systems patterns extracted from EduScale. Live at <https://redis-battle-demo.onrender.com/>.

Two Node.js instances race for a Redlock distributed lock every 2 seconds; winning instance broadcasts a "tick" event to all connected browser clients via `@socket.io/redis-adapter`. A `/metrics` endpoint exposes 5 Prometheus counters/gauges (connected clients, active rooms, attacks, ticks acquired, ticks skipped).

**The lock is keyed on the tick EPOCH and is never released** (`src/tick.js`).
A fixed key released after emitting only excludes simultaneous attempts, which
let both instances tick in the same window — measured at 12/34 windows before
the fix. Don't "tidy" that by adding a release.

## Stack

Plain Node.js (no TypeScript — intentional for fastest review), Express, Socket.io, `@socket.io/redis-adapter`, `ioredis`, `redlock`, `prom-client`, Jest + supertest, Docker Compose (local Redis), ESLint + Prettier.

## Key commands

```bash
npm start                # production server on PORT (default 3001)
npm run dev              # node --watch on src/server.js
npm test                 # 62 Jest tests — tick-race suite NEEDS a real Redis
npm run test:e2e         # 6 Playwright tests — boots a server, drives the real UI
npm run test:coverage
npm run lint             # ESLint (flat config)
npm run format / format:check

docker compose up -d     # starts a local Redis on 6379
```

## Architecture

```
src/
  server.js        # Express app + Socket.io server + Redis adapter + tick loop + prom-client /metrics
  tick.js          # The distributed tick, extracted so it can be tested for real.
                   # Epoch-keyed Redlock + shared Redis clock. READ THE HEADER
                   # COMMENT before touching it — it explains the bug it fixes.
  __tests__/       # 62 tests

e2e/
  ui.spec.js       # Playwright — the browser UI, incl. a 0-console-errors assertion
playwright.config.js

public/
  index.html       # Browser UI — shows ticks as they arrive, Prometheus link, instance ID

docker-compose.yml # Redis container for local dev
railway.toml       # Old Railway deploy config — superseded by Render
```

There is **no `src/config.js`** — earlier docs listed one. Config is a handful
of consts at the top of `server.js`. `config.test.js` tests that `server.js`
loads with everything mocked; it is not testing a config module.

## Environment variables

| Variable      | Required | Purpose                                                                                      |
| ------------- | -------- | -------------------------------------------------------------------------------------------- |
| `REDIS_URL`   | Yes      | `redis://...` — Upstash on Render (free tier was paused, revived 2026-04-19)                 |
| `NODE_ENV`    | Optional | Affects log verbosity                                                                        |
| `PORT`        | Optional | Default 3000; Render convention uses 10000                                                   |
| `INSTANCE_ID` | Optional | Override auto-generated ID — useful when running 2 instances locally to see the Redlock race |

## Deployment

**Render (current):** Free tier, single instance. Limitation: the Redlock two-node race requires 2 instances — paid tier ($7/mo) or Fly.io (supports 2 free).

**Fly.io alternative (2 free instances):**

```bash
fly launch && fly redis create
fly secrets set REDIS_URL=<from fly redis>
fly deploy && fly scale count 2
```

## Upstash keepalive

Upstash Redis free tier pauses on inactivity. Kept alive via the portfolio's [url-health-check.yml](../portfolio_next/.github/workflows/url-health-check.yml) GitHub Action — daily GET on the Render URL wakes the free-tier instance, which reconnects to Upstash, which counts as activity.

If the Render service is idle for >15 min the instance spins down (cold start ~30s on next request — acceptable for a demo). If Upstash itself pauses, manual "Resume" from the Upstash dashboard is needed one time; the health check keeps it alive from then on.

## Testing

**62 Jest tests + 6 Playwright tests.** `npm test` needs a real Redis on
localhost:6379 (`docker compose up -d`); so does `npm run test:e2e`.

⚠️ **Know which tests can actually fail.** `config.test.js`,
`socket-events.test.js` and `http-endpoints.test.js` each _replicate_ the logic
from `src/server.js` inline instead of importing it — their own headers say so
("we replicate the endpoint logic inline", "replicates the EXACT handler logic
from server.js"). They assert against a copy, so they stay green no matter what
`src/` does. `redlock.test.js` used to do this too and has been rewritten to
drive the real `createTicker`.

That gap had a real cost: the distributed-tick mutex was broken (it released the
lock ~1ms after acquiring, so two out-of-phase instances both ticked in 12 of 34
windows) and 48 green tests could not see it, because the only test of it was a
replica of the broken code that also encoded the broken assumptions
("lock TTL is less than TICK_INTERVAL_MS", "lock is released after emitting").

Suites that exercise the shipped code:

- `src/__tests__/tick-race.integration.test.js` — real Redis, genuinely separate
  Redlock instances, asserts exactly one winner per epoch over many epochs.
- `e2e/ui.spec.js` — real browser against a real server; tick counter climbs,
  score updates, **zero console errors**.

If you add tests here, import from `src/` — do not paste the logic into the test.

No a11y / i18n / visual regression yet. This is a backend-focused demo so a11y is lower priority, but the `public/index.html` UI should have basic ARIA.

## Owner context

- Under review in MANUAL.md §3 (demos-vs-flagship decision): if the user picks "fold into flagship," this repo gets archived and EduScale's case-study page becomes the canonical Redlock demo. If they keep it, low maintenance (one Render service, one GitHub health check).

## Related

- Parent portfolio: `/Users/shaileshchaudhari/Desktop/Coding/portfolio_next/CLAUDE.md`
- EduScale (production equivalent): `/Users/shaileshchaudhary/Desktop/Coding/EduScale/Backend/src/` uses the same patterns at larger scale.
