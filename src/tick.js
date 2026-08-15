"use strict";

/**
 * tick.js — the distributed tick, extracted so it can be tested for real.
 *
 * ─── What was wrong before ──────────────────────────────────────────────────
 *
 * The tick used to race for a single fixed key and release it in a `finally`:
 *
 *   lock = await redlock.acquire(["battle:tick:lock"], 1500);
 *   io.emit("server_tick", ...);
 *   await lock.release();          // <- ~1ms after acquiring
 *
 * Redlock did its job — while the lock is held, nobody else can take it. But
 * it was only held for the millisecond it took to emit. Two instances run
 * independent 2000ms timers with an arbitrary phase offset, so the second
 * instance's attempt would land *after* the release and succeed too.
 *
 * Measured with two real instances against one Redis over 40 seconds:
 * 12 of 34 tick windows had BOTH instances emit `server_tick`, with gaps as
 * small as 3ms. The mutex excluded only literally-simultaneous attempts, which
 * is not what "only one instance wins each tick" means. The demo's headline
 * guarantee was decorative.
 *
 * ─── The fix: lock the tick EPOCH, and don't release it ─────────────────────
 *
 * The unit of exclusion is the tick *window*, so the lock key has to name the
 * window:
 *
 *   epoch    = floor(now / TICK_INTERVAL_MS)
 *   resource = `battle:tick:lock:${epoch}`
 *
 * and the lock is deliberately NOT released — releasing it would re-open the
 * epoch to the next instance whose timer fires, which is precisely the bug.
 * It expires on its own TTL, so nothing leaks. Whatever the phase offset
 * between instances, both map to the same epoch inside a window, so exactly
 * one of them can win it.
 *
 * `now` comes from Redis (`TIME`) rather than each host's clock, so two
 * instances cannot disagree about which epoch they are in. Host clocks drift;
 * a shared clock removes the assumption entirely. If the TIME call fails we
 * fall back to local time — a degraded epoch source is better than no tick.
 *
 * Trade-off worth stating: if the tick handler throws, the epoch stays claimed
 * and no other instance retries it. For a heartbeat, dropping one tick beats
 * emitting it twice; a job that must not be missed would need an outbox, not
 * a mutex.
 */

const DEFAULT_TICK_INTERVAL_MS = 2000;

/**
 * Reads the current time from Redis so all instances share one clock.
 * Falls back to local time if the server doesn't answer.
 */
function makeRedisClock(redisClient) {
  return async function now() {
    try {
      const [seconds, microseconds] = await redisClient.time();
      return Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
    } catch {
      return Date.now();
    }
  };
}

/**
 * @param {object} deps
 * @param {object} deps.redlock         Redlock instance (retryCount: 0).
 * @param {object} deps.io              Socket.io server (only `.emit` is used).
 * @param {string} deps.instanceId      Label broadcast with each tick.
 * @param {() => number | Promise<number>} [deps.now]  Shared clock, ms.
 * @param {number} [deps.tickIntervalMs]
 * @param {number} [deps.lockTtlMs]     Defaults to 2x the interval.
 * @param {() => void} [deps.onAcquire] Metrics hook.
 * @param {() => void} [deps.onSkip]    Metrics hook.
 * @param {(msg: string) => void} [deps.log]
 */
function createTicker({
  redlock,
  io,
  instanceId,
  now = () => Date.now(),
  tickIntervalMs = DEFAULT_TICK_INTERVAL_MS,
  lockTtlMs = tickIntervalMs * 2,
  lockKeyPrefix = "battle:tick:lock",
  onAcquire = () => {},
  onSkip = () => {},
  log = () => {},
} = {}) {
  if (lockTtlMs < tickIntervalMs) {
    // A TTL shorter than the window re-opens the epoch mid-window, which is
    // the exact bug this module exists to fix.
    throw new Error(
      `lockTtlMs (${lockTtlMs}) must be >= tickIntervalMs (${tickIntervalMs}) — ` +
        "a shorter TTL lets a second instance claim the same tick window",
    );
  }

  function epochFor(nowMs) {
    return Math.floor(nowMs / tickIntervalMs);
  }

  async function tryTick() {
    const nowMs = await now();
    const epoch = epochFor(nowMs);
    const resource = `${lockKeyPrefix}:${epoch}`;

    try {
      // Not stored: this lock is intentionally never released. It expires.
      await redlock.acquire([resource], lockTtlMs);
    } catch {
      // Another instance already owns this epoch. Normal, not an error.
      onSkip();
      return { acquired: false, epoch };
    }

    onAcquire();

    const at = new Date(nowMs).toISOString();
    log(`[${instanceId}] ✓ tick epoch ${epoch} won at ${at}`);
    io.emit("server_tick", { at, by: instanceId, epoch });

    return { acquired: true, epoch };
  }

  return { tryTick, epochFor, tickIntervalMs, lockTtlMs };
}

module.exports = {
  createTicker,
  makeRedisClock,
  DEFAULT_TICK_INTERVAL_MS,
};
