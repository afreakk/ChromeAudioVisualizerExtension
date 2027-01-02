import { defineConfig } from '@playwright/test';

// Real-Chrome tests (tests/real/): a real icon click, real tab audio. Not part of the required `e2e`
// job; CI runs them in the non-required "Real Chrome" workflow. Each test launches its own browser.
export default defineConfig({
    testDir: './tests/real',
    timeout: 90_000,
    expect: {
        timeout: 10_000,
    },
    // No retries: a flaky real-capture test should show as a failure, not pass on a second try.
    retries: 0,
    // Tests play sound and capture it; one at a time keeps captures from competing.
    workers: 1,
    use: {
        screenshot: 'only-on-failure',
        trace: 'retain-on-failure',
    },
    projects: [
        {
            name: 'real-chrome',
            testIgnore: 'upgrade.spec.ts',
            use: {
                browserName: 'chromium',
            },
        },
        // Its own project: CI runs it once per run, not in the 5x flake burn-in (each release tested
        // takes about a minute)
        {
            name: 'real-upgrade',
            testMatch: 'upgrade.spec.ts',
            use: {
                browserName: 'chromium',
            },
        },
    ],
    reporter: [['list']],
});
