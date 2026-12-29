import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 120_000,
  expect: {
    timeout: 10_000,
  },
  // One retry on CI, but a test that only passes on retry still fails the run: the report labels it
  // flaky instead of hiding it. A retry starts a fresh browser (worker restart).
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: true,
  use: {
    viewport: { width: 1600, height: 900 },
    screenshot: 'only-on-failure',
    // Also records the persistent contexts the suite launches itself (launchPersistentContext).
    // No screencast: with it, heavy WebGL scenes ran ~50% slower on GPU-less CI (two runs, so
    // partly runner noise). Actions, console, DOM snapshots and sources are kept.
    trace: { mode: 'retain-on-failure', screenshots: false, snapshots: true, sources: true },
  },
  projects: [
    {
      name: 'chromium-extension',
      use: {
        browserName: 'chromium',
      },
    },
  ],
  reporter: [['list']],
});
