// Microphone source with real audio: Chrome's fake capture device plays a WAV file (a 1000 Hz sine) as
// the microphone, and the tab plays 440 Hz, so the scene's peak tells the two sources apart.
//
// Not covered: a real unplug. Revoking the microphone permission stands in for it: Chrome ends the
// track the extension holds, as when a device goes away, and the extension sees the same 'ended'
// event. A real unplug ends the track in Chrome's device monitor instead, may not end it at all when
// the OS switches to another input (PulseAudio/PipeWire, Windows default device), and was not tried.
import fs from 'node:fs';
import path from 'node:path';
import { type CDPSession, expect, type Page, test } from '@playwright/test';
import {
    type BackgroundErrors,
    captureSourceSelect,
    clickIcon,
    collectPageErrors,
    type ExtensionBrowser,
    expectSceneHearsTone,
    launchWithExtension,
    liveCaptures,
    openTonePage,
    recordSceneAudio,
    sceneAudio,
    startToneServer,
    type TonePage,
    type ToneServer,
    waitForVisualizer,
    watchBackgroundErrors,
    writeToneWav,
} from './realChrome';

const MIC_HZ = 1000;

let tones: ToneServer;
let micWav: string;
/** The running test's browser. */
let b: ExtensionBrowser;
/** Set once this test's browser launched, for afterEach to close (unset if beforeEach failed). */
let launched: ExtensionBrowser | undefined;
let background: BackgroundErrors | undefined;
let pageErrors: string[];
/** Holds the microphone permission override: CDP drops it when the session that set it detaches. */
let permissions: CDPSession;

test.beforeAll(async () => {
    tones = await startToneServer();
    micWav = writeToneWav(MIC_HZ);
});

test.afterAll(async () => {
    await tones?.close();
    if (micWav) fs.rmSync(path.dirname(micWav), { recursive: true, force: true });
});

test.beforeEach(async () => {
    launched = undefined;
    background = undefined;
    pageErrors = [];
    // Not --use-fake-ui-for-media-stream: with it, tab capture silently captures nothing.
    b = launched = await launchWithExtension([
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${micWav}`,
    ]);
    background = await watchBackgroundErrors(b);
    const browser = b.ctx.browser();
    if (!browser) throw new Error('no Browser for this context');
    permissions = await browser.newBrowserCDPSession();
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

/** Set the extension's microphone permission, as the user does in Chrome's prompt or site settings. */
async function setMicPermission(setting: 'granted' | 'denied') {
    await permissions.send('Browser.setPermission', {
        permission: { name: 'microphone' },
        setting,
        origin: `chrome-extension://${b.extensionId}`,
    });
}

/** Open the visualizer on a 440 Hz tab, then pick Microphone in the settings panel. */
async function visualizerOnMicrophone(): Promise<{ tab: TonePage; visualizer: Page }> {
    // What clicking Allow in the prompt the visualizer shows on the first Microphone pick leaves behind
    await setMicPermission('granted');
    const tab = await openTonePage(b, tones, 440);
    const visualizer = await waitForVisualizer(b, () => clickIcon(b, tab.page));
    pageErrors = collectPageErrors(visualizer);
    await recordSceneAudio(visualizer);
    await expectSceneHearsTone(visualizer, tab);

    const select = captureSourceSelect(visualizer);
    await expect(select).toHaveValue('tab');
    await select.selectOption('microphone');
    await expect(select).toHaveValue('microphone');
    // Disabled until background acks the switch
    await expect(select).toBeEnabled({ timeout: 15_000 });
    return { tab, visualizer };
}

test('picking Microphone in the dropdown makes the microphone audio reach the scene and releases the tab', async () => {
    const { tab, visualizer } = await visualizerOnMicrophone();

    await expectSceneHearsTone(visualizer, { hz: MIC_HZ, sampleRate: tab.sampleRate });
    await expect.poll(() => liveCaptures(b), { message: 'the tab is no longer captured' }).toEqual([]);
    await expect(visualizer.locator('#no-audio-notice')).toHaveCount(0);
});

test('revoking the microphone permission (stand-in for an unplug) shows the notice and moves the dropdown back to Tab', async () => {
    const { tab, visualizer } = await visualizerOnMicrophone();
    await expectSceneHearsTone(visualizer, { hz: MIC_HZ, sampleRate: tab.sampleRate });

    await setMicPermission('denied');

    const notice = visualizer.locator('#no-audio-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('data-problem', 'mic-ended');
    await expect(notice).toContainText('Microphone / system audio stopped');
    await expect(captureSourceSelect(visualizer)).toHaveValue('tab');
    await expect(captureSourceSelect(visualizer)).toBeEnabled();
    // Nothing is captured until the user picks a source again (one frame may still be in flight)
    expect(await liveCaptures(b)).toEqual([]);
    const stopped = (await sceneAudio(visualizer)).frames;
    await visualizer.waitForTimeout(1500);
    expect((await sceneAudio(visualizer)).frames - stopped, 'audio frames after the revoke').toBeLessThanOrEqual(1);
});
