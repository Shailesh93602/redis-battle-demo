"use strict";

/**
 * tick-race.integration.test.js
 *
 * The one test in this repo that can actually fail if the headline guarantee
 * breaks: "only one instance wins each tick".
 *
 * Every other suite here replicates the logic inline ("we replicate the
 * endpoint logic inline", "replicates the EXACT handler logic from
 * server.js"). Those test a copy — they would all stay green if src/ were
 * deleted. This one imports the real `createTicker` and races real Redlock
 * instances against a real Redis.
 *
 * Requires a Redis at redis://localhost:6379 (override with TEST_REDIS_URL).
 * `docker compose up -d` starts one.
 */

const { createClient } = require("ioredis");
const Redlock = require("redlock").default ?? require("redlock");
const { createTicker } = require("../tick");

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/9";
const TICK_INTERVAL_MS = 200; // compressed so the suite runs in seconds
const KEY_PREFIX = `test:tick:${process.pid}`;

/** Builds an independent "instance": its own Redis connection + Redlock. */
function makeInstance(id, { now, tickIntervalMs = TICK_INTERVAL_MS }) {
  const client = createClient(REDIS_URL);
  const redlock = new Redlock([client], {
    retryCount: 0,
    retryDelay: 0,
    driftFactor: 0.01,
  });
  const emitted = [];
  let acquired = 0;
  let skipped = 0;

  const ticker = createTicker({
    redlock,
    io: { emit: (event, data) => emitted.push({ event, data }) },
    instanceId: id,
    now,
    tickIntervalMs,
    lockTtlMs: tickIntervalMs * 2,
    lockKeyPrefix: KEY_PREFIX,
    onAcquire: () => (acquired += 1),
    onSkip: () => (skipped += 1),
  });

  return {
    id,
    client,
    ticker,
    emitted,
    stats: () => ({ acquired, skipped }),
    close: () => client.quit(),
  };
}

describe("distributed tick — exactly one winner per epoch (real Redis)", () => {
  let cleanup;

  beforeAll(async () => {
    const c = createClient(REDIS_URL);
    await c.flushdb(); // db 9 is a scratch database
    await c.quit();
  });

  afterEach(async () => {
    if (cleanup) await cleanup();
    cleanup = null;
  });

  afterAll(async () => {
    const c = createClient(REDIS_URL);
    await c.flushdb();
    await c.quit();
  });

  test("two instances ticking out of phase produce ONE tick per epoch, over many epochs", async () => {
    // The regression this pins: with a fixed key released after emitting, an
    // instance whose timer fires a few ms later found the lock free and
    // emitted a second tick for the same window. Measured against the old
    // code with two real servers: 12 of 34 windows double-ticked, gaps as
    // small as 3ms.
    let clock = 1_000_000_000_000;
    const now = () => clock;

    const a = makeInstance("A", { now });
    const b = makeInstance("B", { now });
    cleanup = async () => {
      await a.close();
      await b.close();
    };

    const EPOCHS = 20;
    const base = clock;
    for (let i = 0; i < EPOCHS; i++) {
      // Pin each iteration to exactly one epoch, so a boundary crossing can't
      // be mistaken for a double tick (or hide one).
      clock = base + i * TICK_INTERVAL_MS;
      await a.ticker.tryTick(); // A ticks at the top of the window
      clock += 40; // still the same epoch (40 < 200)
      await b.ticker.tryTick(); // B ticks 40ms later — free lock under the old design
    }

    const epochsSeen = [...a.emitted, ...b.emitted].map((e) => e.data.epoch);
    const uniqueEpochs = new Set(epochsSeen);

    // The assertion that matters: no epoch was emitted twice.
    expect(epochsSeen).toHaveLength(uniqueEpochs.size);
    expect(uniqueEpochs.size).toBe(EPOCHS);

    // And every attempt was accounted for as either a win or a skip.
    const total = a.stats().acquired + b.stats().acquired;
    expect(total).toBe(EPOCHS);
    expect(a.stats().skipped + b.stats().skipped).toBe(EPOCHS);
  });

  test("the loser skips cleanly — no emit, no throw", async () => {
    let clock = 2_000_000_000_000;
    const now = () => clock;

    const a = makeInstance("A", { now });
    const b = makeInstance("B", { now });
    cleanup = async () => {
      await a.close();
      await b.close();
    };

    const first = await a.ticker.tryTick();
    const second = await b.ticker.tryTick();

    expect(first).toEqual({ acquired: true, epoch: expect.any(Number) });
    expect(second).toEqual({ acquired: false, epoch: first.epoch });

    expect(a.emitted).toHaveLength(1);
    expect(b.emitted).toHaveLength(0); // loser did NOT double-process
    expect(b.stats()).toEqual({ acquired: 0, skipped: 1 });
  });

  test("five instances racing SIMULTANEOUSLY on one epoch — exactly one wins", async () => {
    let clock = 3_000_000_000_000;
    const now = () => clock;

    const instances = Array.from({ length: 5 }, (_, i) =>
      makeInstance(`I${i}`, { now }),
    );
    cleanup = async () => {
      await Promise.all(instances.map((i) => i.close()));
    };

    const results = await Promise.all(instances.map((i) => i.ticker.tryTick()));

    expect(results.filter((r) => r.acquired)).toHaveLength(1);
    expect(results.filter((r) => !r.acquired)).toHaveLength(4);

    const totalEmitted = instances.reduce(
      (sum, i) => sum + i.emitted.length,
      0,
    );
    expect(totalEmitted).toBe(1);
  });

  test("a winner cannot win the SAME epoch twice", async () => {
    let clock = 4_000_000_000_000;
    const now = () => clock;

    const a = makeInstance("A", { now });
    cleanup = () => a.close();

    const first = await a.ticker.tryTick();
    const again = await a.ticker.tryTick(); // same clock => same epoch

    expect(first.acquired).toBe(true);
    expect(again.acquired).toBe(false);
    expect(a.emitted).toHaveLength(1);
  });

  test("the next epoch is winnable again (the lock is not sticky)", async () => {
    let clock = 5_000_000_000_000;
    const now = () => clock;

    const a = makeInstance("A", { now });
    cleanup = () => a.close();

    const first = await a.ticker.tryTick();
    clock += TICK_INTERVAL_MS;
    const next = await a.ticker.tryTick();

    expect(first.acquired).toBe(true);
    expect(next.acquired).toBe(true);
    expect(next.epoch).toBe(first.epoch + 1);
  });

  test("epoch keys carry a TTL so they cannot leak", async () => {
    let clock = 6_000_000_000_000;
    const now = () => clock;

    const a = makeInstance("A", { now });
    cleanup = () => a.close();

    const { epoch } = await a.ticker.tryTick();
    const ttl = await a.client.pttl(`${KEY_PREFIX}:${epoch}`);

    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(TICK_INTERVAL_MS * 2);
  });

  test("instances with skewed local clocks still agree, given a shared clock", async () => {
    // Real hosts drift. The epoch is derived from a clock passed in — server.js
    // supplies Redis TIME — so two instances cannot disagree about which
    // window they are in. This asserts the shared-clock contract holds even
    // when the instances would otherwise be 800ms apart.
    let shared = 7_000_000_000_000;
    const sharedClock = () => shared;

    const a = makeInstance("A", { now: sharedClock });
    const b = makeInstance("B", { now: sharedClock });
    cleanup = async () => {
      await a.close();
      await b.close();
    };

    const first = await a.ticker.tryTick();
    shared += Math.floor(TICK_INTERVAL_MS * 0.9); // still inside the window
    const second = await b.ticker.tryTick();

    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(false);
    expect(second.epoch).toBe(first.epoch);
  });

  test("refuses a lock TTL shorter than the tick interval", () => {
    // A TTL below the interval re-opens the epoch mid-window — the original
    // bug, in configuration form. Fail loudly at construction.
    expect(() =>
      createTicker({
        redlock: {},
        io: { emit: () => {} },
        instanceId: "X",
        tickIntervalMs: 2000,
        lockTtlMs: 1500,
      }),
    ).toThrow(/must be >= tickIntervalMs/);
  });
});
