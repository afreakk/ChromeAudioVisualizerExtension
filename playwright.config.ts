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
    trace: 'retain-on-failure',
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
