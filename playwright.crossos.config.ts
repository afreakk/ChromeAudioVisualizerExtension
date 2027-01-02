import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// Smoke subset of tests/extension.spec.ts for the Windows and macOS jobs (.github/workflows/cross-os.yml):
// the extension loads, the visualizer opens, and the sweep through every scene with synthetic audio
// (one canvas, a rendering context, draws and reacts, no console or page errors). Same tests and
// retries as the Linux suite; only the selection and report paths differ.
export default defineConfig({
    ...base,
    testMatch: 'extension.spec.ts',
    grep: [
        /extension loads and service worker is active/,
        /animation window opens with sandbox iframe and dat\.gui/,
        /every scene builds one canvas, draws, and logs no errors/,
    ],
    outputDir: 'crossos-results/smoke',
    reporter: [['list'], ['json', { outputFile: 'crossos-results/smoke.json' }]],
});
