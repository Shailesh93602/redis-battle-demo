"use strict";

const { test, expect } = require("@playwright/test");

/**
 * ui.spec.js — does the demo actually work in a browser?
 *
 * The Jest suite never opens a page, so "live UI shows server tick events"
 * was an unverified claim. These tests load the real page against a real
 * server and a real Redis, and assert the live tick visualisation updates
 * with a clean console.
 */

/** Collects console errors and uncaught page exceptions for the whole test. */
function watchForErrors(page) {
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("requestfailed", (req) => {
    // Socket.io upgrades and aborts some transports by design; only flag real
    // resource failures.
    const failure = req.failure();
    if (failure && !req.url().includes("/socket.io/")) {
      errors.push(`requestfailed: ${req.url()} — ${failure.errorText}`);
    }
  });
  return errors;
}

test("page loads and the socket connects", async ({ page }) => {
  const errors = watchForErrors(page);

  await page.goto("/");
  await expect(page).toHaveTitle(/redis|battle/i);

  // Socket ID stops saying "connecting…" once the handshake completes.
  const socketId = page.locator("#socket-id");
  await expect(socketId).not.toHaveText(/connecting/i, { timeout: 15_000 });
  await expect(socketId).toHaveClass(/online/);

  await expect(page.locator("#conn-status")).toContainText(/online|connected/i);

  expect(errors).toEqual([]);
});

test("the live tick visualisation updates as ticks arrive", async ({
  page,
}) => {
  const errors = watchForErrors(page);

  await page.goto("/");
  await expect(page.locator("#socket-id")).not.toHaveText(/connecting/i, {
    timeout: 15_000,
  });

  // Ticks fire every 2s. Wait for the counter to leave zero.
  const tickCount = page.locator("#tick-count");
  await expect(tickCount).not.toHaveText(/^0 ticks/, { timeout: 15_000 });

  // The winner is announced with a real instance id, not the placeholder.
  const winner = page.locator("#lock-winner");
  await expect(winner).not.toHaveText(/waiting for first tick/i);
  await expect(winner).toContainText(/server:/);

  // The tick bar renders a segment per tick received.
  await expect
    .poll(async () => page.locator("#tick-bar > *").count(), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  expect(errors).toEqual([]);
});

test("consecutive ticks keep arriving and the counter climbs", async ({
  page,
}) => {
  const errors = watchForErrors(page);

  await page.goto("/");
  await expect(page.locator("#socket-id")).not.toHaveText(/connecting/i, {
    timeout: 15_000,
  });

  const readCount = async () => {
    const text = await page.locator("#tick-count").textContent();
    return parseInt(text.replace(/\D/g, ""), 10) || 0;
  };

  await expect.poll(readCount, { timeout: 15_000 }).toBeGreaterThan(0);
  const first = await readCount();

  // Two more tick intervals must produce at least one more tick.
  await expect.poll(readCount, { timeout: 15_000 }).toBeGreaterThan(first);

  expect(errors).toEqual([]);
});

test("joining a room then attacking updates the score, with no console errors", async ({
  page,
}) => {
  const errors = watchForErrors(page);

  await page.goto("/");
  await expect(page.locator("#socket-id")).not.toHaveText(/connecting/i, {
    timeout: 15_000,
  });

  // Attacking before joining is a no-op by design — the client guards on
  // `currentRoom` and the server ignores an attack for an unknown room.
  await page.locator("#btn-attack-red").click();
  await expect(page.locator("#log")).toContainText(/join a room first/i);
  await expect(page.locator("#score-red")).toHaveText("0");

  await page.locator("#room-id").fill("e2e-room");
  await page.getByRole("button", { name: /join room/i }).click();
  await expect(page.locator("#current-room")).toContainText("e2e-room");

  await page.locator("#btn-attack-red").click();
  await expect(page.locator("#score-red")).not.toHaveText("0", {
    timeout: 10_000,
  });

  expect(errors).toEqual([]);
});

test("/metrics exposes the five custom Prometheus series", async ({
  request,
}) => {
  const res = await request.get("/metrics");
  expect(res.status()).toBe(200);

  const body = await res.text();
  for (const metric of [
    "battle_connected_clients",
    "battle_active_rooms",
    "battle_attacks_total",
    "battle_ticks_acquired_total",
    "battle_ticks_skipped_total",
  ]) {
    expect(body).toContain(metric);
  }
});

test("/health reports the instance", async ({ request }) => {
  const res = await request.get("/health");
  expect(res.status()).toBe(200);

  const body = await res.json();
  expect(body.status).toBe("ok");
  expect(body.instance).toMatch(/^server:/);
  expect(typeof body.uptime).toBe("number");
});
