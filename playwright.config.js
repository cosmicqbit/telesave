// @ts-check
const { defineConfig } = require("@playwright/test");

module.exports = defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.spec\.js/,
  outputDir: "./test-results",
  // Every test boots its own Chromium profile and unpacked extension, so a
  // small worker pool keeps runs fast without starving the download path.
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: {
    timeout: 10_000
  },
  reporter: [["list"]],
  use: {
    headless: true,
    trace: "retain-on-failure"
  }
});
