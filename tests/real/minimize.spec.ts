// A minimized visualizer, minimized for real: a window manager (openbox) iconifies it, and Chrome runs
// without Playwright's launch flags and focus emulation, which keep windows rendering. Linux/X11 only:
// the test starts openbox on its own Xvfb display (opt-in, REAL_CHROME_OPENBOX=1).
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import {
    type BackgroundErrors,
    clickIcon,
    collectPageErrors,
    expectSceneHearsTone,
    launchOwnChrome,
    liveCaptures,
    type OwnChrome,
    openTonePage,
    recordSceneAudio,
    sceneAudio,
    sceneRendering,
    startOpenbox,
    startToneServer,
    type ToneServer,
    visualizerWindowState,
    waitForVisualizer,
    watchBackgroundErrors,
} from './realChrome';

test.skip(process.platform !== 'linux', 'minimizing through openbox is set up for Linux/X11 only');
test.skip(
    process.env.REAL_CHROME_OPENBOX !== '1',
    'set REAL_CHROME_OPENBOX=1 to start openbox; only on a private Xvfb display, never your desktop',
);

let wm: ChildProcess;
let tones: ToneServer;
let b: OwnChrome;
let background: BackgroundErrors;
let pageErrors: string[];

test.beforeAll(async () => {
    wm = await startOpenbox();
    tones = await startToneServer();
});

test.afterAll(async () => {
    await tones?.close();
    wm?.kill();
});

test.beforeEach(async () => {
    b = await launchOwnChrome();
    background = await watchBackgroundErrors(b);
    pageErrors = [];
});

test.afterEach(async () => {
    try {
        await background.flush();
        expect(background.errors, 'service worker / offscreen document errors').toEqual([]);
        expect(pageErrors, 'visualizer page errors').toEqual([]);
    } finally {
        await b.close();
    }
});

test('a minimized visualizer stops rendering while the capture keeps running; an icon click restores it', async () => {
    const tone = await openTonePage(b, tones, 440, b.ctx.pages()[0]);
    const visualizer = await waitForVisualizer(b, () => clickIcon(b, tone.page));
    pageErrors = collectPageErrors(visualizer);
    await recordSceneAudio(visualizer);
    await expectSceneHearsTone(visualizer, tone);
    const shown = await sceneRendering(visualizer);
    expect(shown.visibility).toBe('visible');
    expect(shown.rafPerSecond, 'rAF callbacks per second before minimize').toBeGreaterThan(10);
    expect(shown.drawsPerSecond, 'scene draw calls per second before minimize').toBeGreaterThan(10);

    const sw = await b.sw();
    const { id } = await visualizerWindowState(b);
    await sw.evaluate((windowId) => chrome.windows.update(windowId, { state: 'minimized' }), id);
    await expect.poll(async () => (await visualizerWindowState(b)).state).toBe('minimized');

    await expect.poll(async () => (await sceneRendering(visualizer, 1000)).visibility).toBe('hidden');
    const minimized = await sceneRendering(visualizer);
    expect(minimized.rafPerSecond, 'rAF callbacks per second while minimized').toBeLessThanOrEqual(0.5);
    expect(minimized.drawsPerSecond, 'scene draw calls per second while minimized').toBe(0);
    // Capture keeps running: the tab stays captured and audio still reaches the page (at any rate)
    expect(await liveCaptures(b)).toEqual([tone.tabId]);
    const framesBefore = (await sceneAudio(visualizer)).frames;
    await expect
        .poll(async () => (await sceneAudio(visualizer)).frames - framesBefore, {
            message: 'audio frames while minimized',
        })
        .toBeGreaterThan(0);

    // A click on the captured tab's icon brings the visualizer back (background restores a minimized window)
    await clickIcon(b, tone.page);
    await expect.poll(async () => (await visualizerWindowState(b)).state).toBe('normal');
    await expect.poll(async () => (await sceneRendering(visualizer, 1000)).rafPerSecond).toBeGreaterThan(10);
    const restored = await sceneRendering(visualizer);
    expect(restored.visibility).toBe('visible');
    expect(restored.drawsPerSecond, 'scene draw calls per second after restore').toBeGreaterThan(10);
    test.info().annotations.push({
        type: 'rendering',
        description: JSON.stringify({ shown, minimized, restored }),
    });
    await expectSceneHearsTone(visualizer, tone);
    expect(await liveCaptures(b)).toEqual([tone.tabId]);
});
