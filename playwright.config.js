"use strict";

const { defineConfig, devices } = require("@playwright/test");

const PORT = process.env.E2E_PORT ?? "3262";

/**
 * The UI is the whole point of this demo — a recruiter opens the live URL and
 * watches ticks arrive. Nothing verified that it still worked; the Jest suite
 * never loads a browser. This config boots a real server (which needs a real
 * Redis) and drives the page.
 */
module.exports = defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? "list" : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `node src/server.js`,
    url: `http://127.0.0.1:${PORT}/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      PORT,
      REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6379",
    },
  },
});
