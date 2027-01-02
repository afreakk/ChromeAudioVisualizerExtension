// Real tab capture, started the way a user starts it: the toolbar icon (or Ctrl+Q) on a tab that plays
// sound. No stubs: Chrome grants activeTab, the extension captures the tab, and the tone the page plays
// must reach the scene. Run with playwright.real.config.ts (see TESTING.md).
import { expect, type Page, test } from '@playwright/test';
import {
    type BackgroundErrors,
    capturedTabs,
    clickIcon,
    collectPageErrors,
    type ExtensionBrowser,
    expectSceneHearsTone,
    launchWithExtension,
    liveCaptures,
    openTonePage,
    pressShortcut,
    recordSceneAudio,
    sceneAudio,
    startToneServer,
    type ToneServer,
    visualizerWindows,
    waitForVisualizer,
    watchBackgroundErrors,
} from './realChrome';

let tones: ToneServer;
/** The running test's browser. */
let b: ExtensionBrowser;
/** Set once this test's browser launched, for afterEach to close (unset if beforeEach failed). */
let launched: ExtensionBrowser | undefined;
let background: BackgroundErrors | undefined;
let pageErrors: string[];

test.beforeAll(async () => {
    tones = await startToneServer();
});

test.afterAll(async () => {
    await tones?.close();
});

// A fresh profile per test: the service worker's capture state and Chrome's capture bookkeeping
// start clean.
test.beforeEach(async () => {
    launched = undefined;
    background = undefined;
    pageErrors = [];
    b = launched = await launchWithExtension();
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
        await browser.ctx.close();
    }
});

/** An audible tab opened before the one the user clicks. Offscreen's stream recovery captures the first
 *  audible tab it finds, so with a decoy playing another tone, only capturing the clicked tab passes. */
async function openDecoy() {
    return openTonePage(b, tones, 1000);
}

async function openVisualizer(open: () => Promise<void>): Promise<Page> {
    const page = await waitForVisualizer(b, open);
    pageErrors = collectPageErrors(page);
    await recordSceneAudio(page);
    return page;
}

test('an icon click captures the clicked tab: its tone reaches the scene; closing the visualizer stops the capture', async () => {
    await openDecoy();
    const tone = await openTonePage(b, tones, 440);
    const visualizer = await openVisualizer(() => clickIcon(b, tone.page));

    await expectSceneHearsTone(visualizer, tone);
    expect(await capturedTabs(b)).toContainEqual({ tabId: tone.tabId, status: 'active' });
    expect(await liveCaptures(b)).toEqual([tone.tabId]);
    await expect(visualizer.locator('#no-audio-notice')).toHaveCount(0);

    await visualizer.close();
    await expect.poll(() => liveCaptures(b), { message: 'capture stopped after the window closed' }).toEqual([]);
    expect(await visualizerWindows(b)).toEqual({ chrome: 0, pages: 0 });
});

test('an icon click on another tab that plays sound moves the capture there, in the same window', async () => {
    const first = await openTonePage(b, tones, 440);
    const visualizer = await openVisualizer(() => clickIcon(b, first.page));
    await expectSceneHearsTone(visualizer, first);

    const second = await openTonePage(b, tones, 1000);
    await clickIcon(b, second.page);

    await expect.poll(() => liveCaptures(b), { message: 'only the second tab is captured' }).toEqual([second.tabId]);
    await expectSceneHearsTone(visualizer, second);
    const firstTab = (await capturedTabs(b)).find((c) => c.tabId === first.tabId);
    expect(firstTab?.status ?? 'gone', 'the first tab is released').toMatch(/^(stopped|gone)$/);
    expect(await visualizerWindows(b), 'still one visualizer window').toEqual({ chrome: 1, pages: 1 });
});

test('closing the captured tab stops the capture with a notice; an icon click on another tab captures it and the notice goes', async () => {
    const tone = await openTonePage(b, tones, 440);
    const visualizer = await openVisualizer(() => clickIcon(b, tone.page));
    await expectSceneHearsTone(visualizer, tone);

    await tone.page.close();

    const notice = visualizer.locator('#no-audio-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('data-problem', 'tab-closed');
    await expect(notice).toContainText('The captured tab was closed or stopped');
    await expect.poll(() => liveCaptures(b), { message: 'nothing captured after the tab closed' }).toEqual([]);
    // No more audio reaches the scene (one frame may still be in flight)
    const stopped = (await sceneAudio(visualizer)).frames;
    await visualizer.waitForTimeout(1500);
    expect((await sceneAudio(visualizer)).frames - stopped, 'audio frames after the tab closed').toBeLessThanOrEqual(1);

    // The user does what the notice says: click the icon on another tab that plays sound
    const next = await openTonePage(b, tones, 1000);
    await clickIcon(b, next.page);
    await expect.poll(() => liveCaptures(b), { message: 'the other tab is captured' }).toEqual([next.tabId]);
    await expectSceneHearsTone(visualizer, next);
    await expect(notice).toHaveCount(0);
    expect(await visualizerWindows(b), 'still one visualizer window').toEqual({ chrome: 1, pages: 1 });
});

test('the Ctrl+Q shortcut opens the visualizer and captures the tab it was pressed in, like the icon', async () => {
    await openDecoy();
    const tone = await openTonePage(b, tones, 440);
    const visualizer = await openVisualizer(() => pressShortcut(b, tone.page));

    await expectSceneHearsTone(visualizer, tone);
    expect(await liveCaptures(b)).toEqual([tone.tabId]);
});
