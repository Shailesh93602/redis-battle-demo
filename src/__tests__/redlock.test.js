"use strict";

/**
 * redlock.test.js
 *
 * Unit tests for the distributed tick, driving the REAL `createTicker` from
 * src/tick.js with an injected mock Redlock.
 *
 * This file used to define its own copy of `tryTick` inside the test and
 * assert against that copy — so it stayed green no matter what src/server.js
 * did, and it happily encoded the two properties that turned out to be the
 * bug ("lock TTL is less than TICK_INTERVAL_MS" and "lock is released after
 * emitting"). Both are now inverted, and the assertions run against the
 * shipped code.
 *
 * See tick-race.integration.test.js for the same guarantee proven against a
 * real Redis with genuinely separate instances.
 */

const { createTicker, makeRedisClock } = require("../tick");

const TICK_INTERVAL_MS = 2000;
const INSTANCE_ID = "server:3001";

function setup({ acquireFails = false } = {}) {
  const emitted = [];
  const acquire = jest.fn(() =>
    acquireFails
      ? Promise.reject(new Error("Lock held by another instance"))
      : Promise.resolve({ release: jest.fn() }),
  );

  let acquiredCount = 0;
  let skippedCount = 0;

  const ticker = createTicker({
    redlock: { acquire },
    io: { emit: (event, data) => emitted.push({ event, data }) },
    instanceId: INSTANCE_ID,
    now: () => 1_700_000_000_000,
    tickIntervalMs: TICK_INTERVAL_MS,
    onAcquire: () => (acquiredCount += 1),
    onSkip: () => (skippedCount += 1),
  });

  return {
    ticker,
    acquire,
    emitted,
    counts: () => ({ acquired: acquiredCount, skipped: skippedCount }),
  };
}

describe("Distributed tick — lock acquired", () => {
  test("emits server_tick", async () => {
    const { ticker, emitted } = setup();
    await ticker.tryTick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("server_tick");
  });

  test("payload carries at (ISO), by (instance id) and epoch", async () => {
    const { ticker, emitted } = setup();
    await ticker.tryTick();
    const { data } = emitted[0];
    expect(data.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(data.by).toBe(INSTANCE_ID);
    expect(typeof data.epoch).toBe("number");
  });

  test("increments the acquired counter", async () => {
    const { ticker, counts } = setup();
    await ticker.tryTick();
    expect(counts()).toEqual({ acquired: 1, skipped: 0 });
  });

  test("returns { acquired: true, epoch }", async () => {
    const { ticker } = setup();
    await expect(ticker.tryTick()).resolves.toEqual({
      acquired: true,
      epoch: expect.any(Number),
    });
  });
});

describe("Distributed tick — lock NOT acquired", () => {
  test("does not emit server_tick", async () => {
    const { ticker, emitted } = setup({ acquireFails: true });
    await ticker.tryTick();
    expect(emitted).toHaveLength(0);
  });

  test("resolves rather than throwing — a lost race is not an error", async () => {
    const { ticker } = setup({ acquireFails: true });
    await expect(ticker.tryTick()).resolves.toEqual({
      acquired: false,
      epoch: expect.any(Number),
    });
  });

  test("increments the skipped counter only", async () => {
    const { ticker, counts } = setup({ acquireFails: true });
    await ticker.tryTick();
    expect(counts()).toEqual({ acquired: 0, skipped: 1 });
  });
});

describe("Lock key and TTL", () => {
  test("the lock key is namespaced per EPOCH, not a single fixed key", async () => {
    // The core of the fix. A fixed key + immediate release only excludes
    // simultaneous attempts; keying on the window is what makes "one tick per
    // interval" true for instances whose timers are out of phase.
    const { ticker, acquire } = setup();
    await ticker.tryTick();

    const [keys] = acquire.mock.calls[0];
    expect(keys[0]).toMatch(/^battle:tick:lock:\d+$/);
  });

  test("lock TTL is at least the tick interval (NOT less)", async () => {
    // Inverted on purpose. The old assertion demanded a TTL *below* the
    // interval, which is exactly what let a second instance claim the same
    // window after the first released.
    const { ticker, acquire } = setup();
    await ticker.tryTick();

    const ttl = acquire.mock.calls[0][1];
    expect(ttl).toBeGreaterThanOrEqual(TICK_INTERVAL_MS);
  });

  test("the lock is never released — releasing would re-open the epoch", async () => {
    const release = jest.fn();
    const ticker = createTicker({
      redlock: { acquire: jest.fn().mockResolvedValue({ release }) },
      io: { emit: () => {} },
      instanceId: INSTANCE_ID,
      now: () => 1_700_000_000_000,
      tickIntervalMs: TICK_INTERVAL_MS,
    });

    await ticker.tryTick();

    expect(release).not.toHaveBeenCalled();
  });

  test("construction fails fast if the TTL is shorter than the interval", () => {
    expect(() =>
      createTicker({
        redlock: { acquire: jest.fn() },
        io: { emit: () => {} },
        instanceId: INSTANCE_ID,
        tickIntervalMs: 2000,
        lockTtlMs: 1500,
      }),
    ).toThrow(/must be >= tickIntervalMs/);
  });

  test("acquire is called exactly once per tryTick", async () => {
    const { ticker, acquire } = setup();
    await ticker.tryTick();
    expect(acquire).toHaveBeenCalledTimes(1);
  });
});

describe("Epoch arithmetic", () => {
  test("timestamps inside one interval map to the same epoch", () => {
    const { ticker } = setup();
    const base = 1_700_000_000_000;
    expect(ticker.epochFor(base)).toBe(ticker.epochFor(base + 1));
    expect(ticker.epochFor(base)).toBe(
      ticker.epochFor(base + TICK_INTERVAL_MS - 1),
    );
  });

  test("crossing the interval boundary advances the epoch by one", () => {
    const { ticker } = setup();
    const base = 1_700_000_000_000;
    expect(ticker.epochFor(base + TICK_INTERVAL_MS)).toBe(
      ticker.epochFor(base) + 1,
    );
  });

  test("two instances given the same clock compute the same epoch", () => {
    const a = setup().ticker;
    const b = setup().ticker;
    const t = 1_700_000_123_456;
    expect(a.epochFor(t)).toBe(b.epochFor(t));
  });
});

describe("makeRedisClock", () => {
  test("converts a Redis TIME reply to milliseconds", async () => {
    const now = makeRedisClock({
      time: jest.fn().mockResolvedValue(["1700000000", "500000"]),
    });
    await expect(now()).resolves.toBe(1_700_000_000_500);
  });

  test("falls back to local time when Redis TIME fails", async () => {
    const now = makeRedisClock({
      time: jest.fn().mockRejectedValue(new Error("connection lost")),
    });
    const before = Date.now();
    const value = await now();
    expect(value).toBeGreaterThanOrEqual(before);
  });
});

describe("Sequential ticks", () => {
  test("consecutive epochs each produce one tick", async () => {
    let clock = 1_700_000_000_000;
    const emitted = [];
    const ticker = createTicker({
      redlock: { acquire: jest.fn().mockResolvedValue({ release: jest.fn() }) },
      io: { emit: (event, data) => emitted.push({ event, data }) },
      instanceId: INSTANCE_ID,
      now: () => clock,
      tickIntervalMs: TICK_INTERVAL_MS,
    });

    await ticker.tryTick();
    clock += TICK_INTERVAL_MS;
    await ticker.tryTick();

    expect(emitted).toHaveLength(2);
    expect(emitted[1].data.epoch).toBe(emitted[0].data.epoch + 1);
  });

  test("alternating win/lose only emits on the wins", async () => {
    let clock = 1_700_000_000_000;
    const emitted = [];
    const acquire = jest
      .fn()
      .mockResolvedValueOnce({ release: jest.fn() })
      .mockRejectedValueOnce(new Error("held"))
      .mockResolvedValueOnce({ release: jest.fn() });

    const ticker = createTicker({
      redlock: { acquire },
      io: { emit: (event, data) => emitted.push({ event, data }) },
      instanceId: INSTANCE_ID,
      now: () => clock,
      tickIntervalMs: TICK_INTERVAL_MS,
    });

    await ticker.tryTick();
    clock += TICK_INTERVAL_MS;
    await ticker.tryTick();
    clock += TICK_INTERVAL_MS;
    await ticker.tryTick();

    expect(emitted).toHaveLength(2);
  });
});
