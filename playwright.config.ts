import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  // Real-Chrome tests have their own config (playwright.real.config.ts) and CI job
  testIgnore: ['**/tests/real/**'],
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
    // Traced only on the retry: on GPU-less CI tracing doubled the scene sweep (44.6 s untraced vs
    // ~90 s traced, measured before the sweep got its motion and audio checks), so green runs do not
    // pay for it. A failure that does not repeat on retry still
    // fails the run (failOnFlakyTests), just without a trace. Records the persistent contexts the
    // suite launches itself too. No screencast, which slowed WebGL scenes further.
    trace: { mode: 'on-first-retry', screenshots: false, snapshots: true, sources: true },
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
