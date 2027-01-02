// A minimized visualizer, minimized for real: a window manager (openbox) iconifies it, and Chrome runs
// without Playwright's launch flags and focus emulation, which keep windows rendering. Linux/X11 only:
// the test starts openbox on its own Xvfb display (opt-in, REAL_CHROME_OPENBOX=1).
import type { ChildProcess } from 'node:child_process';
import { expect, type Page, test } from '@playwright/test';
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
    recordSceneSwitches,
    sceneAudio,
    sceneRendering,
    sceneSwitches,
    seedSettings,
    spyOnWindowUpdates,
    startOpenbox,
    startToneServer,
    stopProcess,
    type ToneServer,
    visualizerWindowState,
    waitForVisualizer,
    watchBackgroundErrors,
    windowUpdates,
} from './realChrome';

const OPT_IN = 'REAL_CHROME_OPENBOX=1 (starts openbox; only on a private Xvfb display, never your desktop)';

test.skip(process.platform !== 'linux', 'minimizing through openbox is set up for Linux/X11 only');
// Locally a missing opt-in skips; on CI (Linux) it fails in beforeAll, so coverage can't silently vanish
test.skip(process.env.REAL_CHROME_OPENBOX !== '1' && !process.env.CI, `needs ${OPT_IN}`);

let wm: ChildProcess | undefined;
let tones: ToneServer | undefined;
/** The running test's browser. */
let b: OwnChrome;
/** Set once this test's browser launched, for afterEach to close (unset if beforeEach failed). */
let launched: OwnChrome | undefined;
let background: BackgroundErrors | undefined;
let pageErrors: string[];

test.beforeAll(async () => {
    if (process.env.REAL_CHROME_OPENBOX !== '1') throw new Error(`CI on Linux must set ${OPT_IN}`);
    wm = await startOpenbox();
    tones = await startToneServer();
});

test.afterAll(async () => {
    await tones?.close();
    if (wm) await stopProcess(wm);
});

test.beforeEach(async () => {
    launched = undefined;
    background = undefined;
    pageErrors = [];
    b = launched = await launchOwnChrome();
    background = await watchBackgroundErrors(b);
});

test.afterEach(async () => {
    if (!launched) return;
    const browser = launched;
    launched = undefined;
    try {
        if (background) {
            await background.flush();
            expect(background.errors, 'service worker / offscreen document errors').toEqual([]);
        }
        expect(pageErrors, 'visualizer page errors').toEqual([]);
    } finally {
        await browser.close();
    }
});

function toneServer(): ToneServer {
    if (!tones) throw new Error('tone server not started');
    return tones;
}

/** Minimize the visualizer window (the window manager iconifies it) and wait until its page is hidden. */
async function minimize(visualizer: Page): Promise<number> {
    const sw = await b.sw();
    const { id } = await visualizerWindowState(b);
    await sw.evaluate((windowId) => chrome.windows.update(windowId, { state: 'minimized' }), id);
    await expect.poll(async () => (await visualizerWindowState(b)).state).toBe('minimized');
    await expect.poll(async () => (await sceneRendering(visualizer, 1000)).visibility).toBe('hidden');
    return id;
}

test('a minimized visualizer stops rendering while the capture keeps running; an icon click restores it', async () => {
    const tone = await openTonePage(b, toneServer(), 440, b.ctx.pages()[0]);
    const visualizer = await waitForVisualizer(b, () => clickIcon(b, tone.page));
    pageErrors = collectPageErrors(visualizer);
    await recordSceneAudio(visualizer);
    await expectSceneHearsTone(visualizer, tone);
    const shown = await sceneRendering(visualizer);
    expect(shown.visibility).toBe('visible');
    expect(shown.rafPerSecond, 'rAF callbacks per second before minimize').toBeGreaterThan(10);
    expect(shown.drawsPerSecond, 'scene draw calls per second before minimize').toBeGreaterThan(10);

    const id = await minimize(visualizer);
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

    // A click on the captured tab's icon brings the visualizer back. Background must un-minimize it
    // itself (state 'normal'): on openbox a plain focus request restores it too, but on other window
    // managers and OSes it may not.
    await spyOnWindowUpdates(b);
    await clickIcon(b, tone.page);
    await expect.poll(async () => (await visualizerWindowState(b)).state).toBe('normal');
    expect(await windowUpdates(b), 'background restores the minimized window').toContainEqual({
        id,
        info: { state: 'normal', focused: true },
    });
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

test('cycle scenes switches while the visualizer shows, not while it is minimized, and again once restored', async () => {
    const tone = await openTonePage(b, toneServer(), 440, b.ctx.pages()[0]);
    await seedSettings(b, { cycleScenes: 'true', cycleScenesSeconds: '2' });
    const visualizer = await waitForVisualizer(b, () => clickIcon(b, tone.page));
    pageErrors = collectPageErrors(visualizer);
    await recordSceneSwitches(visualizer);
    await expect
        .poll(() => sceneSwitches(visualizer), { message: 'scene switches while shown', timeout: 15_000 })
        .toBeGreaterThanOrEqual(1);

    await minimize(visualizer);
    const beforeWait = await sceneSwitches(visualizer);
    // Three intervals
    await visualizer.waitForTimeout(6000);
    expect((await sceneSwitches(visualizer)) - beforeWait, 'scene switches while minimized').toBe(0);

    await clickIcon(b, tone.page);
    await expect.poll(async () => (await visualizerWindowState(b)).state).toBe('normal');
    await expect
        .poll(async () => (await sceneSwitches(visualizer)) - beforeWait, {
            message: 'scene switches after restore',
            timeout: 15_000,
        })
        .toBeGreaterThanOrEqual(1);
});
