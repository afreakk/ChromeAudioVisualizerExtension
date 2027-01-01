import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    type BrowserContext,
    chromium,
    expect,
    type Frame,
    type FrameLocator,
    type Page,
    test,
    type Worker,
} from '@playwright/test';
import butterchurnPresets from 'butterchurn-presets';
import { sceneNames } from '@/src/scene/sceneNames';
import { ChromaWaveSetting } from '@/src/scene/scenes/chromaWave/setting';
import { RoundSpectrumSetting } from '@/src/scene/scenes/roundSpectrum/setting';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, '../.output/chrome-mv3');
// Max time per scene step in the sweep before the scene counts as hung (the sweep logs each step's
// time). A step pumps ~5 s of audio and reads the canvas 5 times; one read can take >1 s on CI.
const PER_SCENE_TIMEOUT = 30_000;
// Butterchurn on GPU-less CI (SwiftShader): ~5 s to build, ~5 s per full-canvas readback on a
// slow runner, and up to 5 reads while a dark preset blends in. Its step took up to 35 s in 10 CI
// runs, so it gets 90 s before it counts as hung.
const BUTTERCHURN_TIMEOUT = 90_000;

function sceneTimeout(sceneName: string): number {
    return sceneName === sceneNames.Butterchurn ? BUTTERCHURN_TIMEOUT : PER_SCENE_TIMEOUT;
}

/** Run an async function with a timeout. Rejects with 'timed out' if exceeded; the abandoned call's
 *  own later rejection (e.g. its page was closed) is swallowed. */
function withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
    const run = fn();
    run.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    });
    return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}

const SCENES = Object.values(sceneNames);

// ---------------------------------------------------------------------------------------------
// Audio, in the shapes the offscreen document really sends (entrypoints/offscreenWindow/main.ts):
// - normal scenes: NormalAudioDataDto, mono `timeByteArray` only, 512 bins (fftSize 2048 / 4)
// - Butterchurn:   ButterChurnAudioDataDto, `timeByteArray` + Left + Right, 1024 bins each
// ---------------------------------------------------------------------------------------------
const NORMAL_BINS = 512;
const BUTTERCHURN_BINS = 1024;

type AudioShape = 'normal' | 'butterchurn';
type Signal = (bin: number, bins: number) => number;
type AudioData = {
    timeByteArray: number[];
    timeByteArrayLeft?: number[];
    timeByteArrayRight?: number[];
    timestamp?: number;
};

function audioShapeFor(sceneName: string): AudioShape {
    return sceneName === sceneNames.Butterchurn ? 'butterchurn' : 'normal';
}

function toByte(value: number): number {
    return Math.max(0, Math.min(255, Math.round(value)));
}

/** One audio DTO of the given shape. Left/right are phase-shifted copies so they differ. */
function audioFrame(shape: AudioShape, signal: Signal): AudioData {
    const bins = shape === 'normal' ? NORMAL_BINS : BUTTERCHURN_BINS;
    const channel = (shift: number) => Array.from({ length: bins }, (_, i) => toByte(signal(i + shift, bins)));
    if (shape === 'normal') return { timeByteArray: channel(0) };
    return { timeByteArray: channel(0), timeByteArrayLeft: channel(bins / 16), timeByteArrayRight: channel(bins / 8) };
}

/** A moving mix of sines (values 0-255). */
function sineSignal(frame: number): Signal {
    const t = frame * 0.05;
    return (i, n) =>
        128 +
        60 * Math.sin((i / n) * Math.PI * 4 + t) +
        40 * Math.sin((i / n) * Math.PI * 8 + t * 1.5) +
        20 * Math.sin((i / n) * Math.PI * 16 + t * 0.7);
}

function loudSignal(frame: number): Signal {
    return (i, n) => 200 + 55 * Math.sin((i / n) * Math.PI * 4 + frame * 0.1);
}

/** Silence: 0 in the frequency domain (normal scenes), 128 in the time domain (Butterchurn). */
function silenceSignal(shape: AudioShape): Signal {
    return shape === 'butterchurn' ? () => 128 : () => 0;
}

/** Post a message to the sandbox iframe, as animationWindow/main.js relays it. */
async function postToSandbox(page: Page, message: object) {
    await page.evaluate((msg: object) => {
        const iframe = document.getElementById('theFrame') as HTMLIFrameElement;
        iframe.contentWindow?.postMessage(msg, '*');
    }, message);
}

/** Post audio frames to the sandbox at ~60 fps from inside the page: one test round-trip per batch,
 *  so the pacing does not depend on how slow a test read is (>1 s on GPU-less CI). */
async function postAudioFrames(page: Page, frames: AudioData[]) {
    await page.evaluate(async (batch: AudioData[]) => {
        const iframe = document.getElementById('theFrame') as HTMLIFrameElement;
        for (const audioData of batch) {
            iframe.contentWindow?.postMessage(
                {
                    target: 'animation',
                    action: 'update-audio-data',
                    audioData: { ...audioData, timestamp: Date.now() },
                },
                '*',
            );
            await new Promise((resolve) => setTimeout(resolve, 16));
        }
    }, frames);
}

async function pumpAudioFrames(page: Page, numFrames: number, shape: AudioShape = 'normal', startFrame = 0) {
    const frames = Array.from({ length: numFrames }, (_, f) => audioFrame(shape, sineSignal(startFrame + f)));
    await postAudioFrames(page, frames);
}

async function pumpSilence(page: Page, numFrames: number, shape: AudioShape = 'normal') {
    await postAudioFrames(
        page,
        Array.from({ length: numFrames }, () => audioFrame(shape, silenceSignal(shape))),
    );
}

async function pumpLoud(page: Page, numFrames: number, shape: AudioShape = 'normal') {
    await postAudioFrames(
        page,
        Array.from({ length: numFrames }, (_, f) => audioFrame(shape, loudSignal(f))),
    );
}

// ---------------------------------------------------------------------------------------------
// Errors. Every page records uncaught errors (pageerror) and console.error from creation on;
// tests fail on anything not listed here. The sandbox iframe's errors reach these events too
// (checked: thrown, rejected, reportError() and console.error inside sandbox.html all arrive).
// ---------------------------------------------------------------------------------------------

/** Known app bugs, allowed so the suite stays strict about everything else. One entry per bug,
 *  as narrow as possible, with the issue it is tracked in. */
const KNOWN_APP_ERRORS: { pattern: RegExp; bug: string }[] = [];

/** Every error any page collected during the current test, printed if the test fails. */
let errorsThisTest: string[] = [];

function collectErrors(page: Page): string[] {
    const errors: string[] = [];
    const record = (e: string) => {
        errors.push(e);
        errorsThisTest.push(`${page.url().split('/').pop()}: ${e}`);
    };
    page.on('pageerror', (err) => record(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
        if (msg.type() === 'error') record(`console.error: ${msg.text()}`);
    });
    return errors;
}

function unexpectedErrors(errors: string[], allowed: RegExp[] = []): string[] {
    const patterns = [...KNOWN_APP_ERRORS.map((k) => k.pattern), ...allowed];
    return errors.filter((e) => !patterns.some((p) => p.test(e)));
}

/** Unique errors with their counts, so a per-frame error does not flood the report. */
function summarizeErrors(errors: string[]): string {
    const counts = new Map<string, number>();
    for (const e of errors) counts.set(e, (counts.get(e) ?? 0) + 1);
    return [...counts].map(([e, n]) => (n > 1 ? `${e} (x${n})` : e)).join(' | ');
}

function expectNoUnexpectedErrors(errors: string[], allowed: RegExp[] = []) {
    const unexpected = unexpectedErrors(errors, allowed);
    expect(unexpected, `unexpected page/console errors: ${summarizeErrors(unexpected)}`).toEqual([]);
}

// ---------------------------------------------------------------------------------------------
// Background errors: the service worker and the offscreen document. Neither is a Playwright page
// (the offscreen document is a 'background_page' CDP target Playwright does not attach to), so a
// browser-level CDP session attaches to both and records console.error and uncaught exceptions,
// including unhandled promise rejections ("Uncaught (in promise)"). The global afterEach fails the
// test on any of them. Attached for the whole run, so a service worker restart or an offscreen
// document created mid-test is attached when its target appears.
// ---------------------------------------------------------------------------------------------

type KnownBackgroundError = { pattern: RegExp; why: string };

/** Background errors recorded since the last afterEach check, from every watched context. */
let backgroundErrors: string[] = [];

type BackgroundWatcher = { flush: () => Promise<void>; dispose: () => Promise<void> };
const backgroundWatchers = new Set<BackgroundWatcher>();

type RemoteObject = { type: string; value?: unknown; description?: string };
const formatRemoteObject = (o: RemoteObject) =>
    o.type === 'string' ? String(o.value) : (o.description ?? JSON.stringify(o.value));

async function watchBackgroundErrors(
    ctx: BrowserContext,
    id: string,
    known: KnownBackgroundError[] = [],
): Promise<BackgroundWatcher> {
    const browser = ctx.browser();
    if (!browser) throw new Error('no Browser for this context; cannot watch background targets');
    const cdp = await browser.newBrowserCDPSession();
    // Non-flat sessions: Playwright's CDPSession can only talk to child targets through
    // Target.sendMessageToTarget / receivedMessageFromTarget.
    const sessions = new Map<string, string>(); // sessionId -> file name, e.g. background.js
    const attached = new Set<string>(); // targetIds
    const replies = new Map<string, () => void>();
    let nextId = 1;
    let disposed = false;

    const sendTo = (sessionId: string, method: string, params: object = {}) =>
        new Promise<void>((resolve) => {
            const msgId = nextId++;
            const key = `${sessionId}:${msgId}`;
            replies.set(key, resolve);
            cdp.send('Target.sendMessageToTarget', {
                sessionId,
                message: JSON.stringify({ id: msgId, method, params }),
            }).catch(() => {
                replies.delete(key);
                resolve();
            });
        });

    const record = (where: string, error: string) => {
        if (disposed || known.some((k) => k.pattern.test(error))) return;
        backgroundErrors.push(`${where}: ${error}`);
        errorsThisTest.push(`${where}: ${error}`);
    };

    cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
        const msg = JSON.parse(message);
        if (msg.id !== undefined) {
            const key = `${sessionId}:${msg.id}`;
            replies.get(key)?.();
            replies.delete(key);
            return;
        }
        const where = sessions.get(sessionId) ?? 'background target';
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
            record(where, `console.error: ${(msg.params.args as RemoteObject[]).map(formatRemoteObject).join(' ')}`);
        } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
            record(where, `log(${msg.params.entry.source}): ${msg.params.entry.text}`);
        } else if (msg.method === 'Runtime.exceptionThrown') {
            const details = msg.params.exceptionDetails;
            record(where, `${details.text} ${details.exception ? formatRemoteObject(details.exception) : ''}`.trim());
        }
    });
    cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
        sessions.delete(sessionId);
        for (const [key, resolve] of replies) {
            if (key.startsWith(`${sessionId}:`)) {
                replies.delete(key);
                resolve();
            }
        }
    });

    const attach = async (info: { targetId: string; type: string; url: string }) => {
        if (info.type !== 'service_worker' && info.type !== 'background_page') return;
        if (!info.url.startsWith(`chrome-extension://${id}/`) || attached.has(info.targetId)) return;
        attached.add(info.targetId);
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: false });
        sessions.set(sessionId, info.url.split('/').pop() ?? info.url);
        // Runtime.enable also reports console messages logged before the attach
        await sendTo(sessionId, 'Runtime.enable');
        await sendTo(sessionId, 'Log.enable');
    };
    const onTarget = ({ targetInfo }: { targetInfo: { targetId: string; type: string; url: string } }) => {
        attach(targetInfo).catch(() => {
            // The target went away before the attach finished
        });
    };
    cdp.on('Target.targetCreated', onTarget);
    // A target can start on an empty URL and get its real one later
    cdp.on('Target.targetInfoChanged', onTarget);
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send('Target.getTargets');
    await Promise.all(targetInfos.map((targetInfo) => attach(targetInfo).catch(() => {})));

    const watcher: BackgroundWatcher = {
        // A round trip to every target: CDP delivers a target's events in order, so every error
        // logged before this call has been recorded when it resolves.
        flush: async () => {
            await Promise.all([...sessions.keys()].map((s) => sendTo(s, 'Runtime.evaluate', { expression: '0' })));
        },
        dispose: async () => {
            disposed = true;
            backgroundWatchers.delete(watcher);
            await cdp.detach().catch(() => {});
        },
    };
    backgroundWatchers.add(watcher);
    return watcher;
}

/** Fail the current test on background errors recorded since the last check, then reset. */
async function expectNoBackgroundErrors() {
    await Promise.all([...backgroundWatchers].map((w) => w.flush()));
    const unexpected = backgroundErrors;
    backgroundErrors = [];
    expect(unexpected, `unexpected service worker / offscreen document errors: ${summarizeErrors(unexpected)}`).toEqual(
        [],
    );
}

// ---------------------------------------------------------------------------------------------
// Pages and scenes
// ---------------------------------------------------------------------------------------------

type AnimationPage = { page: Page; frame: FrameLocator; errors: string[] };

/** A light 2D scene to start on. The real default (Butterchurn) is heavy WebGL: on GPU-less CI
 *  (SwiftShader) it slows every test read to >1 s, in tests that are not about rendering. */
const LIGHT_SCENE = sceneNames.RoundSpectrum;

/** Init script: make the animation window start on `scene` unless a test stored a selection already.
 *  Runs in every frame; the sandboxed iframe has no localStorage, so only the top page acts. */
function startOnScene(scene: string) {
    if (!location.pathname.endsWith('/animationWindow.html')) return;
    const key = 'audio-visualizer-settings-selectedScene';
    if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(scene));
}

/** Open animationWindow.html and wait until the sandbox has built its settings UI and initial scene.
 *  animationWindow/main.js posts animation-ready itself on load, as in production.
 *  Starts on LIGHT_SCENE unless `startScene` is null (the app's own default) or a selection is stored. */
async function openAnimationPage(
    ctx: BrowserContext = context,
    id: string = extensionId,
    startScene: string | null = LIGHT_SCENE,
): Promise<AnimationPage> {
    const page = await ctx.newPage();
    const errors = collectErrors(page);
    if (startScene !== null) await page.addInitScript(startOnScene, startScene);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${id}/animationWindow.html`);
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    await frame.locator('canvas').first().waitFor({ state: 'attached' });
    return { page, frame, errors };
}

/** Switch scene and wait until the new scene's canvas exists. Every canvas present before the
 *  switch is tagged, so a leaked one stays recognisable.
 *  Without `sceneSettings` the scene is picked in the settings UI's "Select Scene" dropdown, as a
 *  user does: the UI then sends the scene's full default settings (sceneRegistry). A bare set-scene
 *  message with `{}` settings is not what production sends, and leaves WebGL scenes that set their
 *  uniforms in updateSettings() drawing black. */
async function switchScene(page: Page, frame: FrameLocator, sceneName: string, sceneSettings?: object) {
    await frame.locator('body').evaluate((body) => {
        for (const c of Array.from(body.querySelectorAll('canvas'))) c.dataset.previousScene = '1';
    });
    if (sceneSettings === undefined) {
        const picked = await frame.locator('body').evaluate((body, name) => {
            const row = Array.from(body.querySelectorAll('.dg li.cr')).find(
                (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Select Scene',
            );
            const select = row?.querySelector('select');
            if (!select) return false;
            select.value = name;
            select.dispatchEvent(new Event('change'));
            return select.value === name;
        }, sceneName);
        if (!picked) throw new Error(`${sceneName} is not in the settings UI's scene dropdown`);
    } else {
        await postToSandbox(page, { target: 'animation', action: 'set-scene', sceneName, sceneSettings });
    }
    await frame.locator('canvas:not([data-previous-scene])').first().waitFor({ state: 'attached' });
}

/** The sandbox iframe's Frame, for evaluating code in the document that hosts the render loop. */
function getSandboxFrame(page: Page): Frame {
    const sandbox = page.frames().find((f) => f.url().endsWith('/sandbox.html'));
    if (!sandbox) throw new Error('sandbox frame not found');
    return sandbox;
}

/** Init script, runs in every frame of the context, including the sandboxed iframe (checked):
 *  - forces preserveDrawingBuffer on every WebGL context, so a test can read back what a WebGL scene
 *    drew after the frame was composited (otherwise readPixels returns a cleared buffer). A scene
 *    that never clears its buffer would look smeared with this, which no test asserts on.
 *  - records which context type each canvas got, so readCanvas can read it without creating one. */
function instrumentGetContext() {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, attrs?: unknown) {
        if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
            attrs = { ...((attrs as object) ?? {}), preserveDrawingBuffer: true };
        }
        const ctx = (original as (t: string, a?: unknown) => RenderingContext | null).call(this, type, attrs);
        if (ctx && !this.dataset.contextType) this.dataset.contextType = type === 'experimental-webgl' ? 'webgl' : type;
        return ctx;
    } as typeof original;
}

type CanvasReadout = {
    canvases: number;
    type: 'none' | '2d' | 'webgl' | 'webgl2';
    nonBlack: number;
    samples: number;
    /** Mean of R+G+B over the samples (0-765) */
    brightness: number;
    /** R+G+B per sample, to compare two reads */
    pixels: number[];
    contextLost: boolean;
    glError: number;
    preserveDrawingBuffer: boolean | null;
};

/** Read back the scene canvas (the fixed, full-window one) and sample it on a ~200x200 grid.
 *  2D via getImageData, WebGL via readPixels (needs instrumentGetContext). A canvas the scene never
 *  got a context for reads as type 'none'; no context is created for it. */
async function readCanvas(frame: FrameLocator): Promise<CanvasReadout> {
    return frame.locator('body').evaluate((body: HTMLElement): CanvasReadout => {
        const canvases = Array.from(body.querySelectorAll('canvas'));
        const canvas =
            canvases.find((c) => c.style.position === 'fixed' && c.width > 100 && c.height > 100) || canvases[0];
        const result: CanvasReadout = {
            canvases: canvases.length,
            type: 'none',
            nonBlack: 0,
            samples: 0,
            brightness: 0,
            pixels: [],
            contextLost: false,
            glError: 0,
            preserveDrawingBuffer: null,
        };
        if (!canvas) return result;

        const count = (pixels: Uint8ClampedArray | Uint8Array, width: number, height: number) => {
            const stepX = Math.max(1, Math.floor(width / 200));
            const stepY = Math.max(1, Math.floor(height / 200));
            for (let y = 0; y < height; y += stepY) {
                for (let x = 0; x < width; x += stepX) {
                    const o = (y * width + x) * 4;
                    const sum = pixels[o] + pixels[o + 1] + pixels[o + 2];
                    result.samples++;
                    result.brightness += sum;
                    result.pixels.push(sum);
                    if (sum > 10) result.nonBlack++;
                }
            }
            result.brightness /= result.samples;
        };

        const type = canvas.dataset.contextType;
        if (type === '2d') {
            const ctx2d = canvas.getContext('2d') as CanvasRenderingContext2D;
            result.type = '2d';
            count(ctx2d.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
            return result;
        }
        if (type !== 'webgl' && type !== 'webgl2') return result;
        const gl = canvas.getContext(type) as WebGLRenderingContext;
        result.type = type;
        result.contextLost = gl.isContextLost();
        result.glError = gl.getError();
        result.preserveDrawingBuffer = gl.getContextAttributes()?.preserveDrawingBuffer ?? null;
        const width = gl.drawingBufferWidth;
        const height = gl.drawingBufferHeight;
        const pixels = new Uint8Array(width * height * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        count(pixels, width, height);
        return result;
    });
}

/** Share of samples that differ by more than `tolerance` (of 765) between two reads of a canvas. */
function changedFraction(a: CanvasReadout, b: CanvasReadout, tolerance = 0): number {
    if (a.pixels.length === 0 || a.pixels.length !== b.pixels.length)
        return a.pixels.length === b.pixels.length ? 0 : 1;
    let changed = 0;
    for (let i = 0; i < a.pixels.length; i++) if (Math.abs(a.pixels[i] - b.pixels[i]) > tolerance) changed++;
    return changed / a.pixels.length;
}

/** Pump audio a second at a time (sine signal) and read the canvas, until it has drawn
 *  MIN_NON_BLACK_FRACTION or `maxSeconds` are up. Returns the last read. */
async function pumpUntilDrawn(page: Page, frame: FrameLocator, shape: AudioShape, maxSeconds: number) {
    let r: CanvasReadout | undefined;
    for (let second = 0; second < maxSeconds; second++) {
        await pumpAudioFrames(page, 60, shape, second * 60);
        r = await readCanvas(frame);
        if (r.nonBlack >= r.samples * MIN_NON_BLACK_FRACTION) break;
    }
    return r as CanvasReadout;
}

/** Hold the sandbox's performance.now() at its current value (true), or let it run again (false).
 *  Scenes that animate from performance.now() then change only with audio. The render loop's FPS
 *  measurement skips the zero-length frames meanwhile. */
async function holdSandboxClock(page: Page, hold: boolean) {
    await getSandboxFrame(page).evaluate((h) => {
        const w = window as unknown as { __realNow?: () => number };
        w.__realNow ??= performance.now.bind(performance);
        const realNow = w.__realNow;
        if (h) {
            const t = realNow();
            performance.now = () => t;
        } else {
            performance.now = realNow;
        }
    }, hold);
}

/** Tag the current scene canvas, so a later check can tell whether the scene was replaced. */
async function markCurrentCanvas(frame: FrameLocator) {
    await frame
        .locator('canvas')
        .first()
        .evaluate((c: HTMLCanvasElement) => {
            c.dataset.testMarker = '1';
        });
}

/** The preset Butterchurn's settings UI shows (it picks a random one on every build). */
async function butterchurnPreset(frame: FrameLocator): Promise<string | null> {
    return frame.locator('body').evaluate(() => {
        const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
            (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Preset',
        );
        return (row?.querySelector('select') as HTMLSelectElement | null)?.value ?? null;
    });
}

async function selectedSceneInUi(frame: FrameLocator): Promise<string | null> {
    return frame.locator('body').evaluate(() => {
        const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
            (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Select Scene',
        );
        return (row?.querySelector('select') as HTMLSelectElement | null)?.value ?? null;
    });
}

let context: BrowserContext;
let extensionId: string;
/** Pages a context starts with; afterEach closes every other page. */
const initialPages = new WeakMap<BrowserContext, Set<Page>>();

async function closeExtraPages(ctx: BrowserContext | undefined) {
    if (!ctx) return;
    const keep = initialPages.get(ctx) ?? new Set<Page>();
    await Promise.all(
        ctx
            .pages()
            .filter((p) => !keep.has(p))
            .map((p) => p.close().catch(() => {})),
    );
}

async function getServiceWorker(ctx: BrowserContext = context): Promise<Worker> {
    return ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
}

test.beforeAll(async () => {
    context = await chromium.launchPersistentContext('', {
        headless: false,
        args: [
            `--disable-extensions-except=${EXTENSION_PATH}`,
            `--load-extension=${EXTENSION_PATH}`,
            '--no-first-run',
            '--disable-default-apps',
        ],
    });
    await context.addInitScript(instrumentGetContext);
    initialPages.set(context, new Set(context.pages()));

    const serviceWorker = await getServiceWorker();
    extensionId = serviceWorker.url().split('/')[2];
    // No offscreen document runs in this context (only the extension action creates one, which the
    // capture-source tests use), so this watches the service worker
    await watchBackgroundErrors(context, extensionId);
});

test.afterAll(async () => {
    await context?.close();
});

test.beforeEach(() => {
    errorsThisTest = [];
});

// Runs whether the test passed or failed, so one test's state never leaks into the next.
test.afterEach(async () => {
    const testInfo = test.info();
    if (testInfo.status !== testInfo.expectedStatus && errorsThisTest.length > 0) {
        const report = errorsThisTest.join('\n');
        // biome-ignore lint/suspicious/noConsole: show the failed test's page errors in the CI log
        console.log(`Page/console errors during "${testInfo.title}":\n${report}`);
        // Written to a file: the list reporter keeps body-only attachments in memory
        const file = testInfo.outputPath('page-errors.txt');
        fs.writeFileSync(file, report);
        await testInfo.attach('page-errors.txt', { path: file, contentType: 'text/plain' });
    }
    await closeExtraPages(context);
    // Picking a scene in the settings UI persists selectedScene; start every test from defaults.
    await clearExtensionStorage();
    // Last, so errors caused by closing the test's windows count for this test
    await expectNoBackgroundErrors();
});

/** Remove every extension setting from localStorage (shared by all extension pages). */
async function clearExtensionStorage() {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/options.html`);
    await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
            if (key.startsWith('audio-visualizer-settings-')) localStorage.removeItem(key);
        }
    });
    await page.close();
}

/** Write extension settings before an animation window opens. Uses the options page (same origin,
 *  shares localStorage) because an animation window would start reading and rewriting settings. */
async function seedLocalStorage(entries: Record<string, string>) {
    const seed = await context.newPage();
    await seed.goto(`chrome-extension://${extensionId}/options.html`);
    await seed.evaluate((e) => {
        for (const [key, value] of Object.entries(e)) localStorage.setItem(`audio-visualizer-settings-${key}`, value);
    }, entries);
    await seed.close();
}

test('extension loads and service worker is active', async () => {
    expect(extensionId).toBeTruthy();
    expect(extensionId).toMatch(/^[a-z]{32}$/);
});

test('animation window opens with sandbox iframe and dat.gui', async () => {
    // First run: nothing stored, so the app's own default scene
    const { page, frame, errors } = await openAnimationPage(context, extensionId, null);
    expect(await selectedSceneInUi(frame)).toBe(Object.values(sceneNames)[0]);

    await expect(page.locator('#theFrame')).toBeVisible();
    expect(await frame.locator('.dg.main').count()).toBe(1);
    expect(await frame.locator('canvas').count()).toBe(1);
    expectNoUnexpectedErrors(errors);

    await page.close();
});

// Smallest share of non-black samples a scene must draw after a second of audio. The sparsest
// scene (WormScene) draws ~2%; a blank or crashed scene draws 0.
const MIN_NON_BLACK_FRACTION = 0.005;
// Smallest share of samples that must change between two reads a second of audio apart. A scene that
// stopped drawing changes 0; the stillest live one (DancingCubes3DSinus) ~0.5% locally.
const MIN_MOVING_FRACTION = 0.0002;
// Margin by which loud audio must change the picture more than silence does (on top of twice as much).
const MIN_CHANGED_FRACTION = 0.001;
// Scenes whose picture changes about as much with time alone as with audio: DancingHorizon's
// day/night cycle changed 21-29% of the picture over a silent stretch on CI, and silent-to-loud
// anywhere from 23% to 55% depending on the phase. Their clock (performance.now, which drives that
// cycle) is held still during the audio check, so only audio can change the picture.
const HOLD_CLOCK_FOR_AUDIO_CHECK: string[] = [sceneNames.DancingHorizon];
// Per-sample change (R+G+B, of 765) that counts when comparing silence with loud audio, so dithering
// and noise in animated backgrounds do not count as change.
const PIXEL_TOLERANCE = 30;
// Scenes that must get clearly brighter (20%+) with loud audio than with silence; the smallest
// margin measured locally is ChromaWave's ~50%, most are 3x+. The rest only have to change more with
// audio than without (SeventiesScene: loud audio also makes its circles fade faster, so it can end
// up darker; DancingHorizon, Dancing3DCubes, DancingCubes3DSinus, AudioTerrain, WormScene: small or
// no brightness change).
const BRIGHTER_WHEN_LOUD: string[] = [
    sceneNames.RoundSpectrum,
    sceneNames.ParticleCircle,
    sceneNames.OrbitalRing,
    sceneNames.SynthBars,
    sceneNames.CircleBurst,
    sceneNames.ChromaWave,
    sceneNames.SunFlower,
    sceneNames.FrostFire,
    sceneNames.PsychedelicCube,
    sceneNames.PaintSplash,
    sceneNames.HexagonPulse,
    sceneNames.NeuralWeb,
    sceneNames.FloatingCubes,
    sceneNames.CosmicAurora,
];

const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

test('every scene builds one canvas, draws, and logs no errors', async () => {
    const testInfo = test.info();
    // Room for every scene to hit its own timeout, so a hung scene is named in the report rather
    // than the whole test dying on the global timeout.
    test.setTimeout(SCENES.reduce((total, scene) => total + sceneTimeout(scene), 0) + 60_000);
    let { page, frame, errors } = await openAnimationPage();

    const failures: string[] = [];

    for (const sceneName of SCENES) {
        const shape = audioShapeFor(sceneName);
        const stepStart = Date.now();
        let errorsBefore = errors.length;
        const problems: string[] = [];
        let detail = '';
        let stepMs = 0;
        try {
            await withTimeout(async () => {
                await switchScene(page, frame, sceneName);
                // Butterchurn blends its first preset in from black over blendLength (5 s), so a
                // dark preset can still read blank after a second: give it up to 5 s.
                const r = await pumpUntilDrawn(page, frame, shape, sceneName === sceneNames.Butterchurn ? 5 : 1);
                if (r.canvases !== 1) problems.push(`${r.canvases} canvases (expected 1)`);
                if (r.type === 'none') problems.push('canvas has no rendering context');
                if (r.contextLost) problems.push('WebGL context lost');
                if (r.glError !== 0) problems.push(`gl.getError() = ${r.glError}`);
                if (r.type.startsWith('webgl') && r.preserveDrawingBuffer !== true) {
                    problems.push('test setup: preserveDrawingBuffer was not forced, WebGL readback is blind');
                }
                if (r.nonBlack < r.samples * MIN_NON_BLACK_FRACTION)
                    problems.push(`blank (${r.nonBlack}/${r.samples} non-black)`);

                // Old pixels persist (2D canvases, and WebGL with preserveDrawingBuffer forced), so
                // "draws" alone passes for a scene that drew once and stopped: it must keep changing.
                await pumpAudioFrames(page, 60, shape, 60);
                const moving = changedFraction(r, await readCanvas(frame));
                if (moving < MIN_MOVING_FRACTION) problems.push(`frozen (${pct(moving)} changed while audio played)`);
                detail = `${r.type} ${r.nonBlack}/${r.samples}, ${pct(moving)} moving`;

                if (sceneName !== sceneNames.Butterchurn) {
                    // Audio must change the picture more than time alone does: compare how much it
                    // changes over two silent stretches, then over a silent-to-loud one. The first
                    // second of silence lets what the sine audio drew fade out.
                    const holdClock = HOLD_CLOCK_FOR_AUDIO_CHECK.includes(sceneName);
                    await pumpSilence(page, 60, shape);
                    if (holdClock) await holdSandboxClock(page, true);
                    const silent1 = await readCanvas(frame);
                    await pumpSilence(page, 40, shape);
                    const silent2 = await readCanvas(frame);
                    await pumpLoud(page, 40, shape);
                    const loud = await readCanvas(frame);
                    if (holdClock) await holdSandboxClock(page, false);
                    const byTime = changedFraction(silent1, silent2, PIXEL_TOLERANCE);
                    const byAudio = changedFraction(silent2, loud, PIXEL_TOLERANCE);
                    const brightness = `brightness ${silent2.brightness.toFixed(1)} -> ${loud.brightness.toFixed(1)}`;
                    const clock = holdClock ? ' (clock held)' : '';
                    detail += `, changed by time ${pct(byTime)} vs by audio ${pct(byAudio)}${clock}, ${brightness}`;
                    const changedMore = byAudio > 2 * byTime + MIN_CHANGED_FRACTION;
                    const brightnessMoved =
                        Math.abs(loud.brightness - silent2.brightness) > silent2.brightness * 0.2 + 1;
                    if (!changedMore && !brightnessMoved) problems.push(`ignores audio (${detail})`);
                    if (BRIGHTER_WHEN_LOUD.includes(sceneName) && !(loud.brightness > silent2.brightness * 1.2 + 1))
                        problems.push(`not brighter with loud audio (${brightness})`);
                }

                // Butterchurn picks a random preset per build: name it, so a failure can be reproduced
                const preset =
                    sceneName === sceneNames.Butterchurn ? ` (preset "${await butterchurnPreset(frame)}")` : '';
                if (preset && problems.length > 0) problems.push(preset.trim());
                detail += preset;
                stepMs = Date.now() - stepStart;
                if (problems.length > 0) {
                    const file = testInfo.outputPath(`${sceneName}.png`);
                    await page.screenshot({ path: file });
                    await testInfo.attach(`${sceneName}.png`, { path: file, contentType: 'image/png' });
                }
            }, sceneTimeout(sceneName));
        } catch (err) {
            stepMs = Date.now() - stepStart;
            problems.push((err as Error).message);
            const brokenPageErrors = unexpectedErrors(errors.slice(errorsBefore));
            if (brokenPageErrors.length > 0) problems.push(`errors: ${summarizeErrors(brokenPageErrors)}`);
            // Recover: close the broken page and open a fresh one. The dropdown saved the broken
            // scene as selectedScene, so clear it first or the new page would start on it again.
            await page.close().catch(() => {});
            try {
                ({ page, frame, errors } = await withTimeout(async () => {
                    await clearExtensionStorage();
                    return openAnimationPage();
                }, PER_SCENE_TIMEOUT));
            } catch (recoveryErr) {
                failures.push(`${sceneName}: ${problems.join('; ')}`);
                failures.push(`(sweep stopped: no fresh page after ${sceneName}: ${(recoveryErr as Error).message})`);
                break;
            }
            errorsBefore = 0; // the fresh page's own startup errors count against this scene
        }
        const sceneErrors = unexpectedErrors(errors.slice(errorsBefore));
        if (sceneErrors.length > 0) problems.push(`errors: ${summarizeErrors(sceneErrors)}`);
        // biome-ignore lint/suspicious/noConsole: per-scene numbers and step time (vs its timeout) as they happen, for tuning on CI
        console.log(`${sceneName}: ${stepMs} ms of ${sceneTimeout(sceneName)}; ${detail}`);
        if (problems.length > 0) {
            failures.push(`${sceneName}: ${problems.join('; ')}`);
            // biome-ignore lint/suspicious/noConsole: name each failing scene as it happens, in case the test dies later
            console.log(`Scene failed: ${failures[failures.length - 1]}`);
        }
    }

    // The last scene's clean() runs only on the next switch: switch once more to check it too
    const lastScene = SCENES[SCENES.length - 1];
    const errorsBeforeLastClean = errors.length;
    try {
        await withTimeout(() => switchScene(page, frame, SCENES[0]), sceneTimeout(SCENES[0]));
        const canvasesAfterLast = await frame.locator('canvas').count();
        if (canvasesAfterLast !== 1)
            failures.push(`${lastScene}: ${canvasesAfterLast} canvases after switching away (leak)`);
    } catch (err) {
        failures.push(`${lastScene}: switching away failed: ${(err as Error).message}`);
    }
    const cleanErrors = unexpectedErrors(errors.slice(errorsBeforeLastClean));
    if (cleanErrors.length > 0) failures.push(`${lastScene}: errors switching away: ${summarizeErrors(cleanErrors)}`);

    expect(failures, `Scenes that failed:\n  ${failures.join('\n  ')}`).toEqual([]);
    await page.close();
});

test('a slider in the embedded settings UI changes the running scene', async () => {
    // The in-window settings UI applies changes through a CustomEvent (settingsManager.setSceneSettings,
    // isExternalUi false), not postMessage: drive a real dat.gui slider as a user does.
    const { page, frame, errors } = await openAnimationPage();
    await switchScene(page, frame, sceneNames.ChromaWave);
    await pumpAudioFrames(page, 30);

    const intensityRow = frame.locator('.dg li.cr').filter({
        has: frame.locator('.property-name', { hasText: /^Intensity$/ }),
    });
    const slider = intensityRow.locator('.slider');
    // Clicking a dat.gui slider sets the value under the pointer: left edge = min, right edge = max
    async function clickSlider(edge: 'left' | 'right') {
        const box = await slider.boundingBox();
        if (!box) throw new Error('Intensity slider is not visible');
        await slider.click({ position: { x: edge === 'left' ? 1 : box.width - 1, y: box.height / 2 } });
    }

    await clickSlider('left');
    expect(Number(await intensityRow.locator('input').inputValue())).toBeLessThan(0.4);
    await pumpAudioFrames(page, 30, 'normal', 30);
    const dim = await readCanvas(frame);

    await clickSlider('right');
    expect(Number(await intensityRow.locator('input').inputValue())).toBeGreaterThan(1.9);
    await pumpAudioFrames(page, 30, 'normal', 60);
    const bright = await readCanvas(frame);

    // ChromaWave multiplies its colour by intensity (0.3 vs 2); measured ~360 vs ~610, while an
    // ignored change leaves both equal
    expect(dim.type).toBe('webgl');
    expect(
        bright.brightness,
        `brightness at intensity min ${dim.brightness.toFixed(1)}, max ${bright.brightness.toFixed(1)}`,
    ).toBeGreaterThan(dim.brightness * 1.3 + 1);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** Count some 2D-context calls in the sandbox per rendered frame (median over `frames` frames). A scene
 *  draws each star, cube, splash, hexagon or ribbon with a fixed set of calls, so this counts what it
 *  draws. Keys: arc, closePath, moveTo, strokeRect, drawImage per source width (`drawImage:64`, to
 *  tell sprites apart), and moveToRadius: the frame's farthest moveTo point from the origin. */
async function drawCallsPerFrame(sandbox: Frame, frames = 15): Promise<Record<string, number>> {
    return sandbox.evaluate(async (frameCount) => {
        const w = window as unknown as { __drawCalls?: Record<string, number> };
        if (!w.__drawCalls) {
            const calls: Record<string, number> = {};
            w.__drawCalls = calls;
            const proto = CanvasRenderingContext2D.prototype as unknown as Record<
                string,
                (...args: unknown[]) => unknown
            >;
            for (const name of ['arc', 'closePath', 'drawImage', 'moveTo', 'strokeRect']) {
                const original = proto[name];
                proto[name] = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
                    const key = name === 'drawImage' ? `drawImage:${(args[0] as { width: number }).width}` : name;
                    calls[key] = (calls[key] ?? 0) + 1;
                    if (name === 'moveTo') {
                        const radius = Math.hypot(args[0] as number, args[1] as number);
                        calls.moveToRadius = Math.max(calls.moveToRadius ?? 0, radius);
                    }
                    return original.apply(this, args);
                };
            }
        }
        const calls = w.__drawCalls;
        // The render loop and this callback each run once per frame, so between two callbacks the scene
        // rendered exactly once. The first callback only starts the count.
        const perFrame: Record<string, number>[] = [];
        await new Promise<void>((resolve) => {
            let started = false;
            const tick = () => {
                if (started) perFrame.push({ ...calls });
                started = true;
                for (const key of Object.keys(calls)) calls[key] = 0;
                if (perFrame.length >= frameCount) resolve();
                else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        });
        const median: Record<string, number> = {};
        for (const key of new Set(perFrame.flatMap((f) => Object.keys(f)))) {
            const values = perFrame.map((f) => f[key] ?? 0).sort((a, b) => a - b);
            median[key] = values[Math.floor(values.length / 2)];
        }
        return median;
    }, frames);
}

/** Open the animation window on `scene` with one steady audio frame (every bin 128, kept until the next
 *  one): the count scenes below all draw with it, and draw the same calls every frame. */
async function openWithSteadyAudio(scene: string) {
    const opened = await openAnimationPage(context, extensionId, scene);
    await postAudioFrames(opened.page, [audioFrame('normal', () => 128)]);
    return { ...opened, sandbox: getSandboxFrame(opened.page) };
}

/** Type `value` into a slider's number box in `ui` (the embedded panel or the pop-out), as a user does,
 *  then count the scene's draw calls per frame. */
async function drawCallsAfterSetting(ui: Page | Frame, sandbox: Frame, label: string, value: number) {
    await setGuiValue(ui, label, value);
    expect(await guiValue(ui, label), label).toBe(String(value));
    return drawCallsPerFrame(sandbox);
}

// Sliders that set how many objects a scene builds. The embedded panel changes the settings object the
// scene holds in place and then sends that same object, so a scene that compared the new count with
// its stored settings saw no change and never rebuilt; the pop-out sends a copy over chrome.runtime.
// `drawn` reads the count from the calls each object makes per frame.
const COUNT_SLIDERS: {
    scene: string;
    sliders: { label: string; value: number; drawn: (calls: Record<string, number>) => number; counts: number[] }[];
    /** A slider that must not re-create the scene's random objects (PaintSplash's are not random) */
    unrelated?: { label: string; value: number };
}[] = [
    {
        scene: sceneNames.FloatingCubes,
        // One border (strokeRect) per cube
        sliders: [{ label: 'Cube Count', value: 20, drawn: (c) => c.strokeRect, counts: [100, 20] }],
        unrelated: { label: 'Cube Size', value: 30 },
    },
    {
        scene: sceneNames.PaintSplash,
        // A glow and a splash (two arcs) per splash
        sliders: [{ label: 'Number of Splashes', value: 6, drawn: (c) => c.arc / 2, counts: [24, 6] }],
    },
    {
        scene: sceneNames.HexagonPulse,
        sliders: [
            // One closed path per hexagon: 1 + 3n(n+1) for n layers
            { label: 'Number of Layers', value: 3, drawn: (c) => c.closePath, counts: [127, 37] },
            // A hexagon starts one path (moveTo + closePath), a star one open line (moveTo)
            { label: 'Star Count', value: 20, drawn: (c) => c.moveTo - c.closePath, counts: [100, 20] },
        ],
        unrelated: { label: 'Star Speed', value: 2 },
    },
    {
        scene: sceneNames.CosmicAurora,
        sliders: [
            // One 64 px star sprite per star (aurora particles use the 32 px one)
            { label: 'Star Count', value: 50, drawn: (c) => c['drawImage:64'], counts: [150, 50] },
            // One closed (filled) path per aurora ribbon
            { label: 'Wave Count', value: 2, drawn: (c) => c.closePath, counts: [5, 2] },
        ],
        unrelated: { label: 'Twinkle Speed', value: 2 },
    },
];

/** Math.random calls while the sandbox handles a change in a number box. The change is handled
 *  synchronously (dat.gui → CustomEvent → scene.updateSettings), so this tells whether the scene
 *  re-created its randomly placed stars or cubes for it. */
async function randomCallsWhileSetting(sandbox: Frame, label: string, value: number): Promise<number> {
    return datGuiRow(sandbox, label).evaluate((row, v) => {
        const random = Math.random;
        let calls = 0;
        Math.random = () => {
            calls++;
            return random();
        };
        try {
            const input = row.querySelector('input') as HTMLInputElement;
            input.value = String(v);
            input.dispatchEvent(new Event('change'));
        } finally {
            Math.random = random;
        }
        return calls;
    }, value);
}

for (const { scene, sliders, unrelated } of COUNT_SLIDERS) {
    test(`embedded panel: ${sliders.map((s) => s.label).join(', ')} rebuild ${scene}`, async () => {
        const { page, sandbox, errors } = await openWithSteadyAudio(scene);
        for (const { label, value, drawn, counts } of sliders) {
            const before = drawn(await drawCallsPerFrame(sandbox));
            const after = drawn(await drawCallsAfterSetting(sandbox, sandbox, label, value));
            expect.soft([before, after], `${label}: drawn before and after setting ${value}`).toEqual(counts);
        }
        if (unrelated) {
            // Other sliders keep the stars/cubes where they are; a count change does re-create them
            const { label, value } = unrelated;
            expect.soft(await randomCallsWhileSetting(sandbox, label, value), `${label} re-created objects`).toBe(0);
            const { label: countLabel, counts } = sliders[0];
            expect
                .soft(await randomCallsWhileSetting(sandbox, countLabel, counts[0]), `${countLabel} back did not`)
                .toBeGreaterThan(0);
        }
        expectNoUnexpectedErrors(errors);
        await page.close();
    });
}

test('embedded panel: Tile Size rebuilds HexagonPulse', async () => {
    const { page, sandbox, errors } = await openWithSteadyAudio(sceneNames.HexagonPulse);
    // Stars off, so every moveTo is a hexagon corner: the farthest is the grid's radius
    await setGuiValue(sandbox, 'Show Stars', false);
    const before = (await drawCallsPerFrame(sandbox)).moveToRadius;
    const after = (await drawCallsAfterSetting(sandbox, sandbox, 'Tile Size', 80)).moveToRadius;
    // Tile size 40 -> 80 doubles the grid (measured radius ~450 -> ~900)
    expect(
        after,
        `grid radius at tile size 40: ${before.toFixed(0)} px, at 80: ${after.toFixed(0)} px`,
    ).toBeGreaterThan(before * 1.6);
    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('pop-out: a count slider rebuilds the scene, and so does the embedded panel rebuilt when it closes', async () => {
    const { page, sandbox, errors } = await openWithSteadyAudio(sceneNames.FloatingCubes);
    expect((await drawCallsPerFrame(sandbox)).strokeRect, 'cubes at start').toBe(100);

    const opened = context.waitForEvent('page', (p) => p.url().includes('/settingsWindow.html'));
    await clickGuiButton(sandbox, 'Open settings in Window');
    const popup = await opened;
    const popupErrors = collectErrors(popup);
    await expect(datGuiRow(popup, 'Cube Count')).toHaveCount(1);
    const fromPopup = await drawCallsAfterSetting(popup, sandbox, 'Cube Count', 20);
    expect.soft(fromPopup.strokeRect, 'cubes after Cube Count 20 in the pop-out').toBe(20);

    // Closing it rebuilds the embedded panel on the settings object the scene runs with
    await popup.close();
    await expect(datGuiRow(sandbox, 'Cube Count')).toHaveCount(1);
    expect(await guiValue(sandbox, 'Cube Count')).toBe('20');
    const fromEmbedded = await drawCallsAfterSetting(sandbox, sandbox, 'Cube Count', 50);
    expect.soft(fromEmbedded.strokeRect, 'cubes after Cube Count 50 in the embedded panel').toBe(50);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

test('scene settings from the external settings window reach the running scene', async () => {
    // The pop-out settings window sends set-scene-settings over chrome.runtime with the scene's full
    // settings object; animationWindow/main.js relays it into the sandbox. Sent from the service
    // worker here, so it takes the same chrome.runtime → relay → postMessage route.
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const sendSettings = (sceneSettings: object) =>
        sw.evaluate(
            (settings) =>
                chrome.runtime.sendMessage({
                    target: 'animation',
                    action: 'set-scene-settings',
                    sceneSettings: settings,
                }),
            sceneSettings,
        );

    await switchScene(page, frame, sceneNames.ChromaWave);
    await pumpAudioFrames(page, 30);
    expect((await readCanvas(frame)).nonBlack).toBeGreaterThan(0);

    // ChromaWave multiplies its colour by `intensity`: 0 must turn the canvas black
    await sendSettings({ ...new ChromaWaveSetting(), intensity: 0 });
    await pumpAudioFrames(page, 30, 'normal', 30);
    const dark = await readCanvas(frame);
    expect(dark.type).toBe('webgl');
    expect(dark.nonBlack).toBe(0);

    // ...and a different full settings object brings it back
    await sendSettings({ ...new ChromaWaveSetting(), patternStyle: 2, distortionAmount: 3.0 });
    await pumpAudioFrames(page, 30, 'normal', 60);
    const lit = await readCanvas(frame);
    expect(lit.nonBlack).toBeGreaterThan(0);
    expect(lit.contextLost).toBe(false);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** The dat.gui row whose label is exactly `label`, in the embedded UI (sandbox frame) or the pop-out page. */
function guiRow(target: Page | FrameLocator, label: string) {
    return target
        .locator('.dg li.cr')
        .filter({ has: target.locator('.property-name', { hasText: new RegExp(`^${label}$`) }) });
}

test('pop-out settings round trip: the settings window drives the scene, closing it restores the embedded UI', async () => {
    // Open settings in Window: sandbox → animation window relay → background windows.create, and
    // background tells the sandbox to destroy its embedded UI. A scene picked in the pop-out goes
    // over chrome.runtime → relay → sandbox. Closing the pop-out: background windows.onRemoved →
    // close-settings-window → the sandbox rebuilds its UI from the settings the pop-out stored.
    const { page, frame, errors } = await openAnimationPage();
    expect((await readCanvas(frame)).type).toBe('2d'); // LIGHT_SCENE (RoundSpectrum)

    let popupErrors: string[] = [];
    const popupOpened = context.waitForEvent('page', {
        predicate: (p) => {
            if (!p.url().includes('/settingsWindow.html')) return false;
            popupErrors = collectErrors(p);
            return true;
        },
        timeout: 10_000,
    });
    await guiRow(frame, 'Open settings in Window').locator('.property-name').click();
    const popup = await popupOpened;
    expect(new URL(popup.url()).searchParams.get('source')).toBe('tab');

    // The embedded UI is gone while the pop-out is open; the pop-out shows the running scene
    await expect(frame.locator('.dg.main')).toHaveCount(0);
    await expect(guiRow(popup, 'Select Scene').locator('select')).toHaveValue(LIGHT_SCENE);
    await expect(guiRow(popup, 'Capture source').locator('select')).toHaveValue('tab');

    // Pick a WebGL scene in the pop-out: the animation window builds it
    await frame.locator('body').evaluate((body) => {
        for (const c of Array.from(body.querySelectorAll('canvas'))) c.dataset.previousScene = '1';
    });
    await guiRow(popup, 'Select Scene').locator('select').selectOption(sceneNames.ChromaWave);
    await frame.locator('canvas:not([data-previous-scene])').first().waitFor({ state: 'attached' });
    await pumpAudioFrames(page, 30);
    const fromPopup = await readCanvas(frame);
    expect(fromPopup.type).toBe('webgl');
    expect(fromPopup.canvases).toBe(1);
    expect(fromPopup.nonBlack).toBeGreaterThan(0);

    // Close the pop-out: the embedded UI comes back, once, showing the scene picked in the pop-out
    await popup.close();
    await expect(frame.locator('.dg.main')).toHaveCount(1);
    await expect.poll(() => selectedSceneInUi(frame)).toBe(sceneNames.ChromaWave);
    await expect(guiRow(frame, 'Capture source').locator('select')).toHaveValue('tab');
    // ...and the running scene is still that scene, drawing
    await pumpAudioFrames(page, 30, 'normal', 30);
    const afterClose = await readCanvas(frame);
    expect(afterClose.type).toBe('webgl');
    expect(afterClose.canvases).toBe(1);
    expect(afterClose.nonBlack).toBeGreaterThan(0);
    expect(afterClose.contextLost).toBe(false);
    // Still exactly one embedded UI after the frames above: catches a delayed duplicate rebuild
    await expect(frame.locator('.dg.main')).toHaveCount(1);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

test('a double click on "Open settings in Window" opens one pop-out; another open request focuses it', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    // The visualizer is a tab in this context, so every popup window is a settings pop-out
    const popups = () =>
        sw.evaluate(async () =>
            (await chrome.windows.getAll({ windowTypes: ['popup'] })).map((w) => ({
                id: w.id as number,
                focused: w.focused,
            })),
        );
    const popupOpened = context.waitForEvent('page', {
        predicate: (p) => p.url().includes('/settingsWindow.html'),
        timeout: 10_000,
    });

    // Both clicks reach background before its reply removes the embedded panel
    await guiRow(frame, 'Open settings in Window').locator('.property-name').dblclick();
    const popup = await popupOpened;
    const popupErrors = collectErrors(popup);
    await expect(frame.locator('.dg.main')).toHaveCount(0);
    // A second window would come up within this time; none may
    await page.waitForTimeout(1500);
    expect(await popups()).toHaveLength(1);

    // Another request while the pop-out is open (a click that lands before the panel goes) focuses it
    await sw.evaluate(async () => {
        const [normal] = await chrome.windows.getAll({ windowTypes: ['normal'] });
        await chrome.windows.update(normal.id as number, { focused: true });
    });
    await expect.poll(async () => (await popups()).map((w) => w.focused)).toEqual([false]);
    await page.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'open-settings-window' }));
    await expect.poll(async () => (await popups()).map((w) => w.focused)).toEqual([true]);
    await page.waitForTimeout(1500);
    expect(await popups()).toHaveLength(1);

    // Background still tracks that window: closing it brings the embedded panel back, once
    await popup.close();
    await expect(frame.locator('.dg.main')).toHaveCount(1);
    await page.waitForTimeout(500);
    await expect(frame.locator('.dg.main')).toHaveCount(1);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

test('a visualizer reload while the pop-out is open leaves one embedded panel after the pop-out closes', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const popups = () => sw.evaluate(async () => (await chrome.windows.getAll({ windowTypes: ['popup'] })).length);
    const openPopOut = async () => {
        const opened = context.waitForEvent('page', {
            predicate: (p) => p.url().includes('/settingsWindow.html'),
            timeout: 10_000,
        });
        await guiRow(frame, 'Open settings in Window').locator('.property-name').click();
        const popup = await opened;
        await expect(frame.locator('.dg.main')).toHaveCount(0);
        return popup;
    };
    // The reloaded visualizer builds its embedded panel again, next to the open pop-out
    const reload = async () => {
        await page.reload();
        await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
        await expect(frame.locator('.dg.main')).toHaveCount(1);
    };

    // Closing the pop-out rebuilds the panel in place of the one the reload built
    let popup = await openPopOut();
    await reload();
    await popup.close();
    await page.waitForTimeout(1000);
    await expect(frame.locator('.dg.main')).toHaveCount(1);

    // "Open settings in Window" on the reloaded panel focuses the pop-out and removes the panel
    popup = await openPopOut();
    await reload();
    await guiRow(frame, 'Open settings in Window').locator('.property-name').click();
    await expect(frame.locator('.dg.main')).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect(await popups()).toBe(1);
    await popup.close();
    await page.waitForTimeout(1000);
    await expect(frame.locator('.dg.main')).toHaveCount(1);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('an open request restores a minimized pop-out, keeps a maximized one, and opens a new one if focusing fails', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const opened = context.waitForEvent('page', {
        predicate: (p) => p.url().includes('/settingsWindow.html'),
        timeout: 10_000,
    });
    await guiRow(frame, 'Open settings in Window').locator('.property-name').click();
    const popup = await opened;
    await expect(frame.locator('.dg.main')).toHaveCount(0);
    // As a click on a panel still showing (e.g. after a visualizer reload)
    const request = () =>
        page.evaluate(() =>
            chrome.runtime.sendMessage({ target: 'background', action: 'open-settings-window' }).catch(() => {}),
        );
    const popupWindows = () => sw.evaluate(() => chrome.windows.getAll({ windowTypes: ['popup'] }));
    type Stubs = { __restore: () => void; __updates: unknown[]; __state: string | null; __failUpdate: boolean };
    // A bare X server has no window manager to minimize windows: stub the state background reads, and
    // record the updates it makes (optionally failing the next one)
    await sw.evaluate(() => {
        const g = globalThis as unknown as Stubs;
        const w = chrome.windows as unknown as {
            get: (...a: unknown[]) => Promise<chrome.windows.Window>;
            update: (...a: unknown[]) => Promise<unknown>;
        };
        const { get, update } = w;
        g.__updates = [];
        g.__state = null;
        g.__failUpdate = false;
        w.get = async (...a) => {
            const win = await get.apply(chrome.windows, a);
            return g.__state ? { ...win, state: g.__state as chrome.windows.WindowState } : win;
        };
        w.update = async (...a) => {
            g.__updates.push(a[1]);
            if (g.__failUpdate) {
                g.__failUpdate = false;
                throw new Error('No window with id');
            }
            return update.apply(chrome.windows, a);
        };
        g.__restore = () => {
            w.get = get;
            w.update = update;
        };
    });
    try {
        const updates = () => sw.evaluate(() => (globalThis as unknown as Stubs).__updates);
        await sw.evaluate(() => {
            (globalThis as unknown as Stubs).__state = 'minimized';
        });
        await request();
        await expect.poll(updates).toEqual([{ state: 'normal', focused: true }]);
        await sw.evaluate(() => {
            (globalThis as unknown as Stubs).__state = 'maximized';
        });
        await request();
        await expect.poll(updates).toEqual([{ state: 'normal', focused: true }, { focused: true }]);

        // Focusing fails, as for a pop-out gone without background noticing: a new one opens
        await sw.evaluate(() => {
            const g = globalThis as unknown as Stubs;
            g.__state = null;
            g.__failUpdate = true;
        });
        const reopened = context.waitForEvent('page', {
            predicate: (p) => p !== popup && p.url().includes('/settingsWindow.html'),
            timeout: 10_000,
        });
        await request();
        const newPopup = await reopened;
        // The old window, if still there, is closed (untracked, it would outlive the visualizer), without
        // bringing the embedded panel back; background tracks the new one
        await expect.poll(() => popup.isClosed()).toBe(true);
        await expect.poll(async () => (await popupWindows()).length).toBe(1);
        await page.waitForTimeout(500);
        await expect(frame.locator('.dg.main')).toHaveCount(0);
        await newPopup.close();
        await expect(frame.locator('.dg.main')).toHaveCount(1);
    } finally {
        await sw.evaluate(() => (globalThis as unknown as Stubs).__restore());
    }

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('the Show FPS checkbox shows and hides the FPS overlay, and the choice persists', async () => {
    // The checkbox (embedded UI) dispatches a show-fps-overlay CustomEvent in the sandbox and stores
    // showFps; the sandbox reads it back when the window opens.
    const { page, frame, errors } = await openAnimationPage();
    const checkbox = guiRow(frame, 'Show FPS').locator('input[type="checkbox"]');
    const overlay = frame.locator('#fps-overlay');
    await expect(checkbox).not.toBeChecked();
    await expect(overlay).toHaveCount(0);

    await checkbox.click();
    await expect(checkbox).toBeChecked();
    // A measured rate (updated every 2 s), not the initial 0
    await expect(overlay).toHaveText(/^[1-9]\d* FPS$/);

    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
    await expect(overlay).toHaveCount(0);

    // On again, then reopen the window: it starts with the overlay
    await checkbox.click();
    await expect(overlay).toBeVisible();
    await page.reload();
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    await expect(checkbox).toBeChecked();
    await expect(overlay).toHaveText(/^\d+ FPS$/);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('audio data flows through chrome.runtime relay to sandbox', async () => {
    // The real relay in animationWindow/main.js: chrome.runtime.onMessage → iframe.postMessage.
    // Messages come from the service worker, as the offscreen document sends them.
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();

    async function sendFramesViaRuntime(frames: AudioData[]) {
        await sw.evaluate(async (batch: AudioData[]) => {
            for (const audioData of batch) {
                await chrome.runtime.sendMessage({
                    target: 'animation',
                    action: 'update-audio-data',
                    audioData: { ...audioData, timestamp: Date.now() },
                });
                await new Promise((resolve) => setTimeout(resolve, 16));
            }
        }, frames);
    }

    // A scene other than the start scene, so the new canvas proves the set-scene came through
    await frame.locator('body').evaluate((body) => {
        for (const c of Array.from(body.querySelectorAll('canvas'))) c.dataset.previousScene = '1';
    });
    await sw.evaluate(() =>
        chrome.runtime.sendMessage({
            target: 'animation',
            action: 'set-scene',
            sceneName: 'SeventiesScene',
            sceneSettings: {},
        }),
    );
    await frame.locator('canvas:not([data-previous-scene])').first().waitFor({ state: 'attached' });

    await sendFramesViaRuntime(Array.from({ length: 30 }, () => audioFrame('normal', silenceSignal('normal'))));
    const afterSilence = await readCanvas(frame);
    await sendFramesViaRuntime(Array.from({ length: 30 }, (_, f) => audioFrame('normal', loudSignal(f))));
    const afterLoud = await readCanvas(frame);

    // The scene received audio through the relay: it draws more with loud audio than silence
    expect(afterLoud.nonBlack).toBeGreaterThan(afterSilence.nonBlack);

    // Reverse relay: sandbox → window.postMessage → animationWindow/main.js → chrome.runtime.
    // Setting a scene makes the sandbox send start-stream to the offscreen document.
    const reverseRelayPromise = sw.evaluate(() => {
        return new Promise<boolean>((resolve) => {
            const timeout = setTimeout(() => resolve(false), 5000);
            chrome.runtime.onMessage.addListener(function listener(msg: { target?: string; action?: string }) {
                if (msg.target === 'offscreen' && msg.action === 'start-stream') {
                    clearTimeout(timeout);
                    chrome.runtime.onMessage.removeListener(listener);
                    resolve(true);
                }
            });
        });
    });
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'ParticleCircle',
        sceneSettings: {},
    });
    expect(await reverseRelayPromise).toBe(true);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('no no-audio notice while audio flows normally', async () => {
    const { page, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    // ~6 s of quiet but non-silent audio through the real relay, as offscreen sends it
    await sw.evaluate(async () => {
        const quiet = Array.from({ length: 256 }, (_, i) => (i < 40 ? 3 : 0));
        const end = Date.now() + 6000;
        while (Date.now() < end) {
            await chrome.runtime.sendMessage({
                target: 'animation',
                action: 'update-audio-data',
                audioData: { timeByteArray: quiet, timestamp: Date.now() },
            });
            await new Promise((resolve) => setTimeout(resolve, 16));
        }
    });
    await expect(page.locator('#no-audio-notice')).toHaveCount(0);
    expectNoUnexpectedErrors(errors);
    await page.close();
});

type RuntimeFrame = { timeByteArray: number[]; timeByteArrayLeft?: number[]; timeByteArrayRight?: number[] };

/** Send the same frame through the real relay (service worker → animation window) for `ms`, at ~60 fps,
 *  as offscreen does; `ms` 0 sends one frame. */
async function sendFrameViaRuntime(sw: Worker, frame: RuntimeFrame, ms: number) {
    await sw.evaluate(
        async ({ frame, ms }) => {
            const end = Date.now() + ms;
            do {
                await chrome.runtime.sendMessage({
                    target: 'animation',
                    action: 'update-audio-data',
                    audioData: { ...frame, timestamp: Date.now() },
                });
                await new Promise((resolve) => setTimeout(resolve, 16));
            } while (Date.now() < end);
        },
        { frame, ms },
    );
}

test('a "no sound yet" hint shows after 5 s of silent frames, goes on the first sound, and never returns', async () => {
    const { page, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    const silence = { timeByteArray: new Array(256).fill(0) };
    const quiet = { timeByteArray: Array.from({ length: 256 }, (_, i) => (i === 10 ? 1 : 0)) };

    // No frames yet (a slow scene build delays start-stream): no hint
    await page.waitForTimeout(5500);
    await expect(notice).toHaveCount(0);

    // Decided when a frame arrives, not by a timer: >5 s after the first silent frame but no frame since
    await sendFrameViaRuntime(sw, silence, 1000);
    await page.waitForTimeout(4500);
    await expect(notice).toHaveCount(0);

    // The next silent frame is >5 s after the first: a silent tab
    await sendFrameViaRuntime(sw, silence, 0);
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('data-problem', 'no-sound-yet');
    await expect(notice).toContainText(
        'No sound yet. Play something in this tab, or click the extension icon on the tab that plays sound.',
    );

    // The quietest possible sound removes it
    await sendFrameViaRuntime(sw, quiet, 0);
    await expect(notice).toHaveCount(0);

    // A later pause does not bring it back
    await sendFrameViaRuntime(sw, silence, 6000);
    await expect(notice).toHaveCount(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('the "no sound yet" hint reads Butterchurn frames: 128 is silence, one sample off it is sound', async () => {
    // Butterchurn (the default scene) gets time-domain frames, where silence is the 128 midline
    const { page, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    const midline = new Array(1024).fill(128);
    const silence = { timeByteArray: midline, timeByteArrayLeft: midline, timeByteArrayRight: midline };
    const wiggle = midline.map((v, i) => (i === 500 ? 129 : v));
    const quiet = { timeByteArray: wiggle, timeByteArrayLeft: wiggle, timeByteArrayRight: wiggle };

    await sendFrameViaRuntime(sw, silence, 5500);
    await expect(notice).toHaveAttribute('data-problem', 'no-sound-yet');
    await sendFrameViaRuntime(sw, quiet, 0);
    await expect(notice).toHaveCount(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** What background sends after each capture-source dropdown change; the animation window mirrors
 *  `activeSource` from it. The nonce matches no pending restart, so the settings UI ignores it. */
async function sendRestartAck(sw: Worker, activeSource: 'tab' | 'microphone') {
    await sw.evaluate(
        (activeSource) =>
            chrome.runtime.sendMessage({
                target: 'settings',
                action: 'restart-capture-ack',
                nonce: 'test-ack',
                success: true,
                activeSource,
            }),
        activeSource,
    );
}

test('the "no sound yet" hint names the capture source; switching source hides it and checks again', async () => {
    const { page, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    const silence = { timeByteArray: new Array(256).fill(0) };

    // Microphone source (e.g. a "Monitor of" input with nothing playing): the mic text, not the tab one
    const beforeSwitch = await sw.evaluate(() => Date.now());
    await sendRestartAck(sw, 'microphone');
    // A frame with sound captured before the switch (still in flight from the old source) doesn't count
    await sw.evaluate(
        (timestamp) =>
            chrome.runtime.sendMessage({
                target: 'animation',
                action: 'update-audio-data',
                audioData: { timeByteArray: new Array(256).fill(200), timestamp },
            }),
        beforeSwitch - 50,
    );
    await sendFrameViaRuntime(sw, silence, 5500);
    await expect(notice).toHaveAttribute('data-problem', 'no-sound-yet');
    await expect(notice).toHaveText(
        'No sound yet from Microphone / system audio. Play something, or check which input is selected.×',
    );

    // Back to Tab: the mic hint goes at once, and the new source gets its own 5 s check
    await sendRestartAck(sw, 'tab');
    await expect(notice).toHaveCount(0);
    await sendFrameViaRuntime(sw, silence, 5500);
    await expect(notice).toHaveText(
        'No sound yet. Play something in this tab, or click the extension icon on the tab that plays sound.×',
    );

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('a new capture checks for sound again: capture moved to a silent tab gets the "no sound yet" hint', async () => {
    const { page, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    const silence = { timeByteArray: new Array(256).fill(0) };
    const loud = { timeByteArray: new Array(256).fill(200) };

    // The first tab plays sound: the check stops
    await sendFrameViaRuntime(sw, loud, 0);
    // Capture moves to another tab (icon click, Ctrl+Q) or restarts: offscreen says audio started
    const beforeStart = await sw.evaluate(() => Date.now());
    await sw.evaluate(() => chrome.runtime.sendMessage({ target: 'animation', action: 'audio-started' }));
    // A frame with sound from the old capture (still in flight) doesn't count
    await sw.evaluate(
        (timestamp) =>
            chrome.runtime.sendMessage({
                target: 'animation',
                action: 'update-audio-data',
                audioData: { timeByteArray: new Array(256).fill(200), timestamp },
            }),
        beforeStart - 50,
    );
    // The 5 s count starts at the first frame captured after the window got audio-started: 2 s margin
    await sendFrameViaRuntime(sw, silence, 7000);
    await expect(notice).toHaveAttribute('data-problem', 'no-sound-yet');
    await expect(notice).toHaveText(
        'No sound yet. Play something in this tab, or click the extension icon on the tab that plays sound.×',
    );
    // Sound from the new tab removes it
    await sendFrameViaRuntime(sw, loud, 0);
    await expect(notice).toHaveCount(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('clicking the audio notice, or dismissing it by mouse or keyboard, leaves the keyboard shortcuts working', async () => {
    // The notice lives in the animation window, the shortcuts in the sandbox iframe: keyboard focus must
    // end up back in the iframe.
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    const order = Object.values(sceneNames);
    const start = order.indexOf(LIGHT_SCENE);
    const stepRight = async (expected: string) => {
        await frame.locator('body').evaluate((body) => {
            for (const c of Array.from(body.querySelectorAll('canvas'))) c.dataset.previousScene = '1';
        });
        await page.keyboard.press('ArrowRight');
        await expect.soft.poll(() => selectedSceneInUi(frame)).toBe(expected);
        // Soft, so the later cases are checked too when an earlier one fails
        if ((await selectedSceneInUi(frame)) !== expected) return;
        await frame.locator('canvas:not([data-previous-scene])').first().waitFor({ state: 'attached' });
    };
    await sw.evaluate(() =>
        chrome.runtime.sendMessage({ target: 'animation', action: 'audio-problem', problem: 'recovery-failed' }),
    );
    await expect(notice).toBeVisible();

    // A click on the notice's text
    await notice.locator('span').click();
    await stepRight(order[start + 1]);

    // Dismissing it with ×
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    await expect(notice).toHaveCount(0);
    await stepRight(order[start + 2]);

    // Dismissing it from the keyboard: Tab to × (focus moves to the top page), then Enter
    await sw.evaluate(() =>
        chrome.runtime.sendMessage({ target: 'animation', action: 'audio-problem', problem: 'recovery-failed' }),
    );
    await notice.getByRole('button', { name: 'Dismiss' }).focus();
    await page.keyboard.press('Enter');
    await expect(notice).toHaveCount(0);
    await stepRight(order[start + 3]);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('the audio notice does not cover the settings panel, also in narrow windows', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    // The longest notice text
    await sw.evaluate(() =>
        chrome.runtime.sendMessage({ target: 'animation', action: 'audio-problem', problem: 'tab-capture-failed' }),
    );
    await expect(notice).toBeVisible();
    for (const width of [1600, 1100, 800, 600]) {
        await page.setViewportSize({ width, height: 700 });
        // The panel is in the iframe, which fills the window, so both boxes are in window coordinates
        await expect.soft
            .poll(
                async () => {
                    const n = await notice.boundingBox();
                    const p = await frame.locator('.dg.main').first().boundingBox();
                    return n && p ? { clearOfPanel: n.x + n.width <= p.x, readable: n.width >= 200 } : null;
                },
                { message: `${width} px wide window` },
            )
            .toEqual({ clearOfPanel: true, readable: true });
    }

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('in a tiny window (or at high zoom) the audio notice stays on screen and its × dismisses it', async () => {
    const { page, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const notice = page.locator('#no-audio-notice');
    const close = notice.getByRole('button', { name: 'Dismiss' });
    await sw.evaluate(() =>
        chrome.runtime.sendMessage({ target: 'animation', action: 'audio-problem', problem: 'tab-capture-failed' }),
    );
    await expect(notice).toBeVisible();
    // 220 CSS px: a small window, or a 1100 px one at 500 % zoom
    const width = 220;
    await page.setViewportSize({ width, height: 700 });
    const onScreen = (box: { x: number; width: number } | null) => !!box && box.x >= 0 && box.x + box.width <= width;
    await expect
        .poll(async () => ({
            notice: onScreen(await notice.boundingBox()),
            close: onScreen(await close.boundingBox()),
        }))
        .toEqual({ notice: true, close: true });
    await close.click();
    await expect(notice).toHaveCount(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn stereo audio path builds, draws and logs no errors', async () => {
    const { page, frame, errors } = await openAnimationPage();

    await withTimeout(async () => {
        await switchScene(page, frame, sceneNames.Butterchurn);
        expect(await frame.locator('canvas').count()).toBe(1);

        // Production-shaped stereo DTOs (1024 bins, distinct L/R)
        // Blends in from black over 5 s (blendLength), so a dark preset may need that long
        const first = await pumpUntilDrawn(page, frame, 'butterchurn', 5);
        expect(first.type).toBe('webgl2');
        expect(first.contextLost).toBe(false);
        expect(first.glError).toBe(0);
        expect(first.preserveDrawingBuffer).toBe(true);
        expect(first.nonBlack, `preset "${await butterchurnPreset(frame)}"`).toBeGreaterThan(0);

        // Sustained stereo audio
        await pumpAudioFrames(page, 30, 'butterchurn', 30);
        const second = await readCanvas(frame);
        expect(second.canvases).toBe(1);
        expect(second.contextLost).toBe(false);
        expect(second.nonBlack).toBeGreaterThan(0);
    }, BUTTERCHURN_TIMEOUT);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** Count requestAnimationFrame calls in the sandbox. The render loop re-arms itself via rAF every
 *  frame (nothing else there calls the global rAF), so a counter that stops advancing means the
 *  render loop is dead. */
async function installRafCounter(sandbox: Frame) {
    await sandbox.evaluate(() => {
        const w = window as unknown as { __rafCalls?: number };
        if (w.__rafCalls !== undefined) return;
        w.__rafCalls = 0;
        const original = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (cb: FrameRequestCallback) => {
            w.__rafCalls = (w.__rafCalls ?? 0) + 1;
            return original(cb);
        };
    });
}

/** Number of render-loop frames that ran while pumping loud audio for ~numFrames frames.
 *  Assert > 0, not a frame rate: a dead loop gives exactly 0, while Butterchurn on GPU-less CI
 *  (SwiftShader) can manage as few as 5 frames in a 20-frame pump window. */
async function renderFramesWhilePumping(
    page: Page,
    sandbox: Frame,
    numFrames: number,
    shape: AudioShape = 'normal',
): Promise<number> {
    const getCount = () => sandbox.evaluate(() => (window as unknown as { __rafCalls: number }).__rafCalls);
    const before = await getCount();
    await pumpLoud(page, numFrames, shape);
    return (await getCount()) - before;
}

test('butterchurn survives normal-format (mono) audio data and later scenes still render', async () => {
    // Regression test for issue #15: after a switch to Butterchurn, normal-format audio DTOs
    // (timeByteArray only, no Left/Right) still in flight reached Butterchurn, its render() threw
    // inside Uint8Array.set, and the uncaught throw killed the sandbox render loop for good.
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await installRafCounter(sandbox);

    await switchScene(page, frame, sceneNames.Butterchurn);

    // Butterchurn really built: its canvas holds a WebGL context (getContext('2d') is then null).
    // Otherwise SceneManager drops the scene and the mono data below would never reach it.
    expect((await readCanvas(frame)).type).toBe('webgl2');

    // Baseline: the loop runs on Butterchurn with stereo data
    expect(await renderFramesWhilePumping(page, sandbox, 20, 'butterchurn')).toBeGreaterThan(0);

    // Normal-format DTOs, exactly as the offscreen document sends them for non-Butterchurn scenes
    await pumpAudioFrames(page, 30, 'normal');

    // The render loop must still be running on Butterchurn
    expect(await renderFramesWhilePumping(page, sandbox, 30, 'butterchurn')).toBeGreaterThan(0);

    // Switching to a 2D scene afterwards must render (the issue's "blank screen")
    await switchScene(page, frame, sceneNames.RoundSpectrum);
    expect(await renderFramesWhilePumping(page, sandbox, 30)).toBeGreaterThan(0);
    const pixels = await readCanvas(frame);
    expect(pixels.type).toBe('2d');
    expect(pixels.nonBlack).toBeGreaterThan(0);

    // Butterchurn must ignore the mono DTOs rather than throw on them
    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('a scene that throws in render() does not kill the render loop', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await installRafCounter(sandbox);
    const injected = /injected render failure/;

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    expect(await renderFramesWhilePumping(page, sandbox, 20)).toBeGreaterThan(0);

    // Make RoundSpectrum.render() throw on every frame (it calls fillRect each frame)
    const throwingSince = Date.now();
    await sandbox.evaluate(() => {
        const proto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
        proto.__originalFillRect = proto.fillRect;
        proto.fillRect = () => {
            throw new Error('injected render failure');
        };
    });

    // The loop keeps running while the scene throws...
    const framesWhileThrowing = await renderFramesWhilePumping(page, sandbox, 60);
    expect(framesWhileThrowing).toBeGreaterThan(0);

    await sandbox.evaluate(() => {
        const proto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
        proto.fillRect = proto.__originalFillRect;
        delete proto.__originalFillRect;
    });
    const throwingMs = Date.now() - throwingSince;

    // ...and the repeated error is reported at most once per 5 s (sandbox/main.ts throttle), not
    // every frame. Bounded by how long the scene really threw, so a slow run cannot fail it.
    const reports = errors.filter((e) => injected.test(e));
    expect(reports.length).toBeGreaterThanOrEqual(1);
    expect(reports.length).toBeLessThanOrEqual(Math.floor(throwingMs / 5000) + 1);

    // A subsequent scene renders normally
    await switchScene(page, frame, sceneNames.OrbitalRing);
    expect(await renderFramesWhilePumping(page, sandbox, 30)).toBeGreaterThan(0);
    const pixels = await readCanvas(frame);
    expect(pixels.type).toBe('2d');
    expect(pixels.nonBlack).toBeGreaterThan(0);

    expectNoUnexpectedErrors(errors, [injected]);
    await page.close();
});

type FpsReport = { fps: number; target: string; action: string; receivedAt: number };

/** Collect `count` set-fps messages on the runtime bus (sandbox → animation window → runtime),
 *  or whatever arrived when `timeoutMs` runs out. */
function collectFpsReports(sw: Worker, count: number, timeoutMs: number): Promise<FpsReport[]> {
    return sw.evaluate(
        ({ count, timeoutMs }) =>
            new Promise<FpsReport[]>((resolve) => {
                const collected: FpsReport[] = [];
                const finish = () => {
                    chrome.runtime.onMessage.removeListener(listener);
                    resolve(collected);
                };
                const timeout = setTimeout(finish, timeoutMs);
                function listener(msg: { fps?: unknown; target: string; action: string }) {
                    if (msg.action !== 'set-fps' || typeof msg.fps !== 'number') return;
                    collected.push({ fps: msg.fps, target: msg.target, action: msg.action, receivedAt: Date.now() });
                    if (collected.length >= count) {
                        clearTimeout(timeout);
                        finish();
                    }
                }
                chrome.runtime.onMessage.addListener(listener);
            }),
        { count, timeoutMs },
    );
}

/** Record the wall-clock time of every render-loop frame in the sandbox (the loop calls rAF once
 *  per frame), optionally burning `busyMs` of CPU in each frame to simulate a heavy scene. */
async function recordFrameTimes(sandbox: Frame, busyMs = 0) {
    await sandbox.evaluate((busy) => {
        const w = window as unknown as { __frameTimes: number[]; __originalRaf?: typeof requestAnimationFrame };
        w.__frameTimes = [];
        w.__originalRaf ??= window.requestAnimationFrame.bind(window);
        const original = w.__originalRaf;
        window.requestAnimationFrame = (cb: FrameRequestCallback) =>
            original((t) => {
                w.__frameTimes.push(Date.now());
                const start = performance.now();
                while (performance.now() - start < busy) {
                    // burn CPU
                }
                cb(t);
            });
    }, busyMs);
}

/** Frame rate the sandbox really rendered at between two times (Date.now() on the same machine).
 *  Like the sandbox, leave out frame intervals of 100 ms or more, so a CI stall does not count. */
async function measuredFps(sandbox: Frame, from: number, to: number): Promise<number> {
    const times = await sandbox.evaluate(
        ({ from, to }) =>
            (window as unknown as { __frameTimes: number[] }).__frameTimes.filter((t) => t > from && t <= to),
        { from, to },
    );
    const intervals = times
        .slice(1)
        .map((t, i) => t - times[i])
        .filter((d) => d > 0 && d < 100);
    if (intervals.length === 0) return 0;
    return 1000 / (intervals.reduce((a, b) => a + b, 0) / intervals.length);
}

/** The sandbox clamps what it reports to 30-120 fps (sandbox/main.ts). */
function expectReportedFpsToMatch(reported: number, measured: number) {
    const expected = Math.max(30, Math.min(120, measured));
    expect(
        Math.abs(reported - expected),
        `reported ${reported} fps, measured ${measured.toFixed(1)} fps (expected ~${expected.toFixed(1)})`,
    ).toBeLessThanOrEqual(Math.max(5, expected * 0.2));
}

test('dynamic FPS matching - sandbox measures and reports frame rate', async () => {
    // The sandbox measures its real rAF frame interval (rolling 120 frames), and every 2 s posts
    // set-fps via animationWindow → chrome.runtime to the offscreen document, which matches its
    // audio capture rate to it.
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const sandbox = getSandboxFrame(page);

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    await recordFrameTimes(sandbox);
    const reports = await collectFpsReports(sw, 3, 12_000);
    expect(reports).toHaveLength(3);

    for (const report of reports) {
        expect(report.target).toBe('offscreen');
        expect(Number.isInteger(report.fps)).toBe(true);
    }

    // Reports arrive every ~2 s (FPS_UPDATE_INTERVAL), not every frame
    for (let i = 1; i < reports.length; i++) {
        const interval = reports[i].receivedAt - reports[i - 1].receivedAt;
        expect(interval).toBeGreaterThan(1000);
        expect(interval).toBeLessThan(5000);
    }

    // The reported rate is the rate the loop really ran at over the last interval
    const last = reports[reports.length - 1];
    const measured = await measuredFps(sandbox, reports[reports.length - 2].receivedAt, last.receivedAt);
    expectReportedFpsToMatch(last.fps, measured);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('FPS reporting survives scene transitions', async () => {
    // Switching scenes destroys and recreates canvases via clean() → build(); the render loop and
    // its FPS reports must keep going.
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();

    for (const sceneName of [
        sceneNames.RoundSpectrum,
        sceneNames.ChromaWave,
        sceneNames.ParticleCircle,
        sceneNames.SynthBars,
        sceneNames.SeventiesScene,
    ]) {
        await switchScene(page, frame, sceneName);
        await pumpAudioFrames(page, 5);
    }

    // Two fresh reports after the last transition: emission is ongoing, not a leftover
    const reports = await collectFpsReports(sw, 2, 8000);
    expect(reports).toHaveLength(2);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('FPS reports resume when any message re-sets the message source', async () => {
    // The sandbox replies through the source of the last message it received
    // (sandboxEventMessageHolder). Null it at runtime: any message must re-set it so FPS reports
    // flow again. (Not asserted: that nothing is emitted while it is null. That would hold even
    // without the render loop's null guard, because its try/catch swallows the TypeError.)
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();

    // Starts on the light 2D scene: the default (Butterchurn) can render slower than the 100 ms
    // frame-time cutoff on GPU-less CI (SwiftShader), so no FPS would be emitted.
    expect(await collectFpsReports(sw, 1, 6000)).toHaveLength(1);

    await frame.locator('body').evaluate(() => {
        (window as unknown as { sandboxEventMessageHolder: unknown }).sandboxEventMessageHolder = null;
    });
    // Two reports (2 s apart): one sent just before nulling can still be in flight, the second
    // can only come from the re-set source.
    const resumed = collectFpsReports(sw, 2, 8000);
    await postToSandbox(page, { target: 'animation', action: 'show-fps-overlay', value: false });
    expect(await resumed).toHaveLength(2);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('FPS measurement reflects rendering load', async () => {
    // Burn 20 ms of CPU in every frame: the loop cannot exceed 50 fps, and the reported rate must
    // follow the real one down (a sandbox that reported a constant, or measured render time
    // instead of the frame interval, fails here).
    const { page, frame, errors } = await openAnimationPage();
    const sw = await getServiceWorker();
    const sandbox = getSandboxFrame(page);

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    await recordFrameTimes(sandbox, 20);

    // The rolling window holds 120 frames (~3-4 s at this load); the third report covers only
    // loaded frames.
    const reports = await collectFpsReports(sw, 3, 15_000);
    expect(reports).toHaveLength(3);
    const last = reports[2];
    const measured = await measuredFps(sandbox, reports[1].receivedAt, last.receivedAt);

    expect(measured).toBeLessThanOrEqual(52);
    expect(last.fps).toBeLessThanOrEqual(52);
    expectReportedFpsToMatch(last.fps, measured);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('switching scenes does not leak canvas elements', async () => {
    const { page, frame, errors } = await openAnimationPage();

    const leakTestScenes = [
        sceneNames.RoundSpectrum,
        sceneNames.SynthBars,
        sceneNames.ParticleCircle,
        sceneNames.ChromaWave,
        sceneNames.NeuralWeb,
        sceneNames.CosmicAurora,
        // and one more switch, so the previous scene's clean() is checked too
        sceneNames.RoundSpectrum,
    ];
    for (const sceneName of leakTestScenes) {
        await withTimeout(async () => {
            await switchScene(page, frame, sceneName);
            await pumpAudioFrames(page, 10);
            expect(await frame.locator('canvas').count(), `canvases after switching to ${sceneName}`).toBe(1);
        }, PER_SCENE_TIMEOUT).catch((err: Error) => {
            throw new Error(`${sceneName}: ${err.message}`);
        });
    }

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('scenes handle malformed audio data without crashing', async () => {
    const { page, frame, errors } = await openAnimationPage();

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    await pumpAudioFrames(page, 10);
    expect((await readCanvas(frame)).nonBlack).toBeGreaterThan(0);

    // Odd but well-typed arrays: must not raise any error
    const longArray = Array.from({ length: 1024 }, (_, i) => Math.round(128 + 127 * Math.sin(i / 50)));
    await postAudioFrames(page, [
        { timeByteArray: [] },
        { timeByteArray: [128, 200, 50] },
        { timeByteArray: longArray },
        { timeByteArray: [-10, 0, 128, 255, 300, 999, -100, 1.5, 254.9, Number.NaN] },
    ]);
    // Missing timestamp
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: audioFrame('normal', sineSignal(0)),
    });
    await pumpAudioFrames(page, 5);
    expectNoUnexpectedErrors(errors);

    // Wrongly typed DTOs (production never sends these): errors are acceptable here...
    const errorsBeforeGarbage = errors.length;
    for (const audioData of [null, { timeByteArray: null, timestamp: Date.now() }, { timestamp: Date.now() }]) {
        await postToSandbox(page, { target: 'animation', action: 'update-audio-data', audioData });
    }
    await pumpSilence(page, 1);

    // ...but valid audio afterwards must bring the scene back, with no new errors. A canvas keeps
    // its last pixels, so prove it renders again: loud audio must draw brighter than silence.
    await pumpAudioFrames(page, 20);
    const errorsAfterRecovery = errors.length;
    await pumpSilence(page, 30);
    const quiet = await readCanvas(frame);
    await pumpLoud(page, 30);
    const loud = await readCanvas(frame);
    expect(loud.brightness, `brightness silence ${quiet.brightness}, loud ${loud.brightness}`).toBeGreaterThan(
        quiet.brightness * 1.2 + 1,
    );
    expect(errors.slice(errorsAfterRecovery), 'errors after valid audio resumed').toEqual([]);
    expectNoUnexpectedErrors(errors.slice(0, errorsBeforeGarbage));

    await page.close();
});

test('non-existent scene name does not crash or change current scene', async () => {
    const { page, frame, errors } = await openAnimationPage();

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    await pumpAudioFrames(page, 10);
    expect((await readCanvas(frame)).nonBlack).toBeGreaterThan(0);
    await markCurrentCanvas(frame);

    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'TotallyFakeScene_DoesNotExist',
        sceneSettings: {},
    });
    await pumpAudioFrames(page, 20);

    // The same canvas (same scene instance) is still there, and still draws
    await expect(frame.locator('canvas')).toHaveCount(1);
    expect(await frame.locator('canvas[data-test-marker]').count()).toBe(1);
    expect((await readCanvas(frame)).nonBlack).toBeGreaterThan(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('non-animation target messages do not trigger scene changes', async () => {
    const { page, frame, errors } = await openAnimationPage();

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    await pumpAudioFrames(page, 10);
    await markCurrentCanvas(frame);

    // sandbox/main.ts ignores messages whose target is not 'animation'
    const nonAnimationMessages = [
        { target: 'settings', action: 'set-scene', sceneName: 'SynthBars', sceneSettings: {} },
        { target: 'offscreen', action: 'set-scene', sceneName: 'ChromaWave', sceneSettings: {} },
        { target: 'background', action: 'set-scene', sceneName: 'ParticleCircle', sceneSettings: {} },
        { target: '', action: 'set-scene', sceneName: 'SynthBars', sceneSettings: {} },
        { target: 'settings', action: 'update-audio-data', audioData: audioFrame('normal', () => 255) },
        { target: 'offscreen', action: 'set-scene-settings', sceneSettings: { audioSensitivity: 99 } },
    ];
    for (const msg of nonAnimationMessages) {
        await postToSandbox(page, msg);
    }
    await pumpAudioFrames(page, 10);

    // Still the original scene instance
    await expect(frame.locator('canvas')).toHaveCount(1);
    expect(await frame.locator('canvas[data-test-marker]').count()).toBe(1);
    expect((await readCanvas(frame)).type).toBe('2d');

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** Count the scenes the sandbox builds from now on: each handled set-scene makes it post
 *  start-stream to the animation window. */
async function countSceneBuilds(page: Page) {
    await page.evaluate(() => {
        const w = window as unknown as { __scenesBuilt: number };
        w.__scenesBuilt = 0;
        window.addEventListener('message', (e: MessageEvent) => {
            if (e.data?.action === 'start-stream') w.__scenesBuilt++;
        });
    });
}

async function scenesBuilt(page: Page): Promise<number> {
    return page.evaluate(() => (window as unknown as { __scenesBuilt: number }).__scenesBuilt);
}

test('rapid scene switching does not leak canvases or crash', async () => {
    const { page, frame, errors } = await openAnimationPage();

    await switchScene(page, frame, sceneNames.RoundSpectrum);
    await pumpAudioFrames(page, 10);

    // 12 switches 50 ms apart, alternating 2D and WebGL
    const rapidScenes = [
        'SynthBars',
        'ParticleCircle',
        'ChromaWave',
        'SeventiesScene',
        'CircleBurst',
        'NeuralWeb',
        'CosmicAurora',
        'SynthBars',
        'RoundSpectrum',
        'ChromaWave',
        'ParticleCircle',
        'HexagonPulse',
    ];
    await countSceneBuilds(page);
    for (const sceneName of rapidScenes) {
        await postToSandbox(page, { target: 'animation', action: 'set-scene', sceneName, sceneSettings: {} });
        await page.waitForTimeout(50);
    }
    await expect.poll(() => scenesBuilt(page)).toBe(rapidScenes.length);
    await expect(frame.locator('canvas')).toHaveCount(1);

    // The final scene (HexagonPulse, 2D) takes audio and draws
    await pumpAudioFrames(page, 20);
    const final = await readCanvas(frame);
    expect(final.type).toBe('2d');
    expect(final.nonBlack).toBeGreaterThan(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('scene selection persists across page reload', async () => {
    const first = await openAnimationPage();

    // Pick ChromaWave in the dropdown: the sandbox saves it through the animation window's proxy
    await switchScene(first.page, first.frame, sceneNames.ChromaWave);
    await expect
        .poll(() => first.page.evaluate(() => localStorage.getItem('audio-visualizer-settings-selectedScene')))
        .toBe(JSON.stringify('ChromaWave'));
    await first.page.close();

    // A new animation window opens on ChromaWave: the selector shows it and a WebGL1 canvas draws
    // (if the selection were lost it would open on the 2D start scene)
    const { page, frame, errors } = await openAnimationPage();
    expect(await selectedSceneInUi(frame)).toBe('ChromaWave');
    await pumpAudioFrames(page, 10);
    const r = await readCanvas(frame);
    expect(r.type).toBe('webgl');
    expect(r.nonBlack).toBeGreaterThan(0);

    expectNoUnexpectedErrors([...first.errors, ...errors]);
    await page.close();
});

test('custom preset round-trip: save, switch, restore', async () => {
    // A stored custom preset (as the settings UI saves it) shows up in the scene dropdown, and
    // picking it builds its base scene with the preset's settings, also after switching away.
    const customSettings = {
        ...new RoundSpectrumSetting(),
        colorStrength: 2.5,
        heightMultiplier: 1.5,
        maxBars: 80,
        enableGlow: true,
        glowIntensity: 30,
    };
    await seedLocalStorage({
        customPresets: JSON.stringify({ MyPreset: { baseScene: 'RoundSpectrum', settings: customSettings } }),
    });
    const { page, frame, errors } = await openAnimationPage();

    // Same audio for each: the preset draws clearly more than the default RoundSpectrum
    const drawWith = async (scene: string) => {
        await switchScene(page, frame, scene);
        await pumpAudioFrames(page, 30);
        return readCanvas(frame);
    };
    const defaults = await drawWith(sceneNames.RoundSpectrum);
    const preset = await drawWith('custom:MyPreset');
    await drawWith(sceneNames.SynthBars);
    const restored = await drawWith('custom:MyPreset');

    const report = `non-black: default ${defaults.nonBlack}, preset ${preset.nonBlack}, restored ${restored.nonBlack}`;
    expect(preset.type).toBe('2d');
    expect(defaults.nonBlack, report).toBeGreaterThan(0);
    expect(preset.nonBlack, report).toBeGreaterThan(defaults.nonBlack * 1.3);
    expect(restored.type).toBe('2d');
    expect(restored.nonBlack, report).toBeGreaterThan(defaults.nonBlack * 1.3);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('stale custom preset falls back to default scene', async () => {
    await seedLocalStorage({
        selectedScene: JSON.stringify('custom:DeletedPreset'),
        customPresets: JSON.stringify({}),
    });

    const { page, frame, errors } = await openAnimationPage();

    // The default scene (first in sceneNames: Butterchurn) is selected, built and saved
    const defaultScene = Object.values(sceneNames)[0];
    expect(await selectedSceneInUi(frame)).toBe(defaultScene);
    await expect
        .poll(() => page.evaluate(() => localStorage.getItem('audio-visualizer-settings-selectedScene')))
        .toBe(JSON.stringify(defaultScene));
    await pumpAudioFrames(page, 15, audioShapeFor(defaultScene));
    expect((await readCanvas(frame)).type).toBe('webgl2');

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** Record the sceneSettings of every set-scene-settings CustomEvent the embedded settings UI
 *  dispatches in the sandbox (the route its controls use to reach the running scene). */
async function recordSettingsEvents(frame: FrameLocator) {
    await frame.locator('body').evaluate(() => {
        const w = window as unknown as { __settingsSent: Record<string, unknown>[] };
        w.__settingsSent = [];
        window.addEventListener('set-scene-settings', (e) => {
            const detail = (e as CustomEvent<{ event: { sceneSettings: Record<string, unknown> } }>).detail;
            w.__settingsSent.push(JSON.parse(JSON.stringify(detail.event.sceneSettings)));
        });
    });
}

const settingsEventsSent = (frame: FrameLocator) =>
    frame
        .locator('body')
        .evaluate(() => (window as unknown as { __settingsSent: Record<string, unknown>[] }).__settingsSent);

test('switching scene in the settings UI does not send the next scene settings to the old scene', async () => {
    // set-scene carries the new scene's settings; a set-scene-settings sent first reaches the scene
    // that is about to be replaced. OrbitalRing throws on another scene's settings (its glow sprites
    // are built from them), so leave from there.
    const { page, frame, errors } = await openAnimationPage();
    for (const target of [sceneNames.SunFlower, sceneNames.RoundSpectrum]) {
        await switchScene(page, frame, sceneNames.OrbitalRing);
        await recordSettingsEvents(frame);
        await switchScene(page, frame, target);
        await pumpAudioFrames(page, 10);
        expect(await settingsEventsSent(frame), `OrbitalRing -> ${target}`).toEqual([]);
    }
    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('Reset Settings on a custom scene leaves the scene on the settings the panel shows', async () => {
    await seedLocalStorage({
        customPresets: JSON.stringify({
            ResetCheck: { baseScene: 'RoundSpectrum', settings: { ...new RoundSpectrumSetting(), maxBars: 200 } },
        }),
        selectedScene: JSON.stringify('custom:ResetCheck'),
    });
    const { page, frame, errors } = await openAnimationPage();
    const maxBarsInput = frame.locator('.dg li.cr').filter({ hasText: 'Max Bars' }).locator('input');
    await expect(maxBarsInput).toHaveValue('200');

    await recordSettingsEvents(frame);
    // dat.gui listens on the <li>; dispatch directly because the tall panel can overlap its rows
    await frame.locator('.dg li.cr.function').filter({ hasText: 'Reset Settings' }).dispatchEvent('click');

    const sent = await settingsEventsSent(frame);
    expect(sent.length).toBeGreaterThan(0);
    const shown = Number(await maxBarsInput.inputValue());
    expect(shown).toBe(200); // Reset on a custom scene reverts to its saved values
    expect(sent[sent.length - 1].maxBars).toBe(shown);
    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('sandbox settings writes reach localStorage via proxy', async () => {
    const { page, frame, errors } = await openAnimationPage();

    // From within the sandbox iframe, post a save-settings message to the parent
    await frame.locator('body').evaluate(() => {
        window.parent.postMessage(
            { action: 'save-settings', key: 'testProxyKey', value: JSON.stringify({ test: true }) },
            '*',
        );
    });

    await expect
        .poll(() => page.evaluate(() => localStorage.getItem('audio-visualizer-settings-testProxyKey')))
        .toBe(JSON.stringify({ test: true }));

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn preset cycling resumes after it is turned off and on again', async () => {
    const { page, frame, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    // The scene announces each automatic preset change on the sandbox window.
    await sandbox.evaluate(() => {
        const w = window as unknown as { __cycled: string[] };
        w.__cycled = [];
        window.addEventListener('butterchurn-preset-cycled', (e) => w.__cycled.push((e as CustomEvent<string>).detail));
    });
    const cycleCount = () => sandbox.evaluate(() => (window as unknown as { __cycled: string[] }).__cycled.length);
    const preset = await butterchurnPreset(frame);
    expect(preset, 'Butterchurn settings UI shows a preset').toBeTruthy();
    // The external settings window's path: each change arrives as a fresh settings object.
    const sendSettings = (cyclePresets: boolean) =>
        postToSandbox(page, {
            target: 'animation',
            action: 'set-scene-settings',
            sceneSettings: { preset, blendLength: 0, cycleSeconds: 1, cyclePresets },
        });

    await sendSettings(true);
    await expect.poll(cycleCount, { timeout: 10000, message: 'cycling starts' }).toBeGreaterThan(0);

    // A tick may already be due when the off message lands: take the baseline once no preset change
    // has happened for 2 s, which a still-running 1 s interval never allows.
    await sendSettings(false);
    const offSince = Date.now();
    let afterOff = await cycleCount();
    let quietSince = Date.now();
    while (Date.now() - quietSince < 2000) {
        expect(Date.now() - offSince, 'no cycling while turned off').toBeLessThan(8000);
        await page.waitForTimeout(100);
        const count = await cycleCount();
        if (count !== afterOff) {
            afterOff = count;
            quietSince = Date.now();
        }
    }

    await sendSettings(true);
    await expect
        .poll(cycleCount, { timeout: 10000, message: 'cycling resumes after turning it back on' })
        .toBeGreaterThan(afterOff);
    // One interval, not two: about one preset change per second.
    const resumed = await cycleCount();
    await page.waitForTimeout(3000);
    expect((await cycleCount()) - resumed, 'preset changes in 3 s at cycleSeconds 1').toBeLessThanOrEqual(4);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn clamps cycleSeconds 0 instead of strobing presets', async () => {
    const { page, frame, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    await sandbox.evaluate(() => {
        const w = window as unknown as { __cycled: number };
        w.__cycled = 0;
        window.addEventListener('butterchurn-preset-cycled', () => w.__cycled++);
    });
    const cycleCount = () => sandbox.evaluate(() => (window as unknown as { __cycled: number }).__cycled);
    const preset = await butterchurnPreset(frame);
    expect(preset, 'Butterchurn settings UI shows a preset').toBeTruthy();
    // A saved custom scene or the external settings window can still send 0 (and a negative blend).
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: { preset, blendLength: -3, cycleSeconds: 0, cyclePresets: true },
    });
    await page.waitForTimeout(500);
    const start = await cycleCount();
    await page.waitForTimeout(3000);
    const changes = (await cycleCount()) - start;
    // Clamped to 1 s: about 3 in 3 s. Unclamped it fires on every timer tick (8 in 3 s on SwiftShader).
    expect(changes, 'preset changes in 3 s at cycleSeconds 0').toBeLessThanOrEqual(4);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn preset cycle updates settings state', async () => {
    const { page, frame, errors } = await openAnimationPage();

    // Install the listener on the animation window page and wait until it is in place, so the
    // event cannot arrive first. The sandbox forwards butterchurn-preset-cycled to the parent.
    await page.evaluate(() => {
        const w = window as unknown as { __presetCycled: unknown };
        w.__presetCycled = null;
        window.addEventListener('message', (e: MessageEvent) => {
            if (e.data?.action === 'butterchurn-preset-cycled' && e.data?.target === 'settings') {
                w.__presetCycled = { target: e.data.target, action: e.data.action, preset: e.data.preset };
            }
        });
    });

    await frame.locator('body').evaluate(() => {
        window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: 'SomeNewPreset' }));
    });

    // 15 s because one test read of a page can take ~1-1.5 s on GPU-less CI.
    const readReceived = () =>
        page.evaluate(
            () =>
                (window as unknown as { __presetCycled: { target: string; action: string; preset: string } | null })
                    .__presetCycled,
        );
    await expect.poll(readReceived, { timeout: 15000 }).not.toBeNull();
    expect(await readReceived()).toEqual({
        target: 'settings',
        action: 'butterchurn-preset-cycled',
        preset: 'SomeNewPreset',
    });

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** Init script, every frame: the browser gives no WebGL, as Chrome without GPU acceleration on
 *  macOS/Linux (no software fallback any more). 2D canvases still work. */
function disableWebGl() {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, attrs?: unknown) {
        if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') return null;
        return (original as (t: string, a?: unknown) => RenderingContext | null).call(this, type, attrs);
    } as typeof original;
}

test('without WebGL, WebGL scenes say so instead of showing a blank window; 2D scenes still draw', async () => {
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.addInitScript(disableWebGl);
    await page.setViewportSize({ width: 1600, height: 900 });
    // First run: the app's default scene, Butterchurn (WebGL2)
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    const notice = frame.locator('#webgl-unavailable-notice');
    await expect(notice, 'default scene (Butterchurn)').toBeVisible();
    await expect(notice).toContainText("WebGL isn't available");
    await expect(frame.locator('canvas'), 'no empty canvas left behind').toHaveCount(0);

    const noticeShownFor: string[] = [];
    for (const scene of SCENES) {
        // Pick it in the "Select Scene" dropdown; the embedded UI switches the scene synchronously.
        const canvases = await frame.locator('body').evaluate((body, name) => {
            const row = Array.from(body.querySelectorAll('.dg li.cr')).find(
                (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Select Scene',
            );
            const select = row?.querySelector('select');
            if (!select) throw new Error('no scene dropdown');
            select.value = name;
            select.dispatchEvent(new Event('change'));
            return Array.from(body.querySelectorAll('canvas')).map((c) => c.dataset.contextType ?? 'none');
        }, scene);
        await pumpAudioFrames(page, 10, audioShapeFor(scene));
        if (canvases.length > 0) {
            expect(canvases, `${scene}: one 2D canvas, none left over`).toEqual(['2d']);
            await expect(notice, `${scene} is 2D: no notice`).toHaveCount(0);
            expect((await readCanvas(frame)).nonBlack, `${scene} draws`).toBeGreaterThan(0);
        } else {
            await expect(notice, `${scene} needs WebGL: notice`).toBeVisible();
            noticeShownFor.push(scene);
        }
    }
    // Exactly the WebGL scenes went without a canvas and showed the notice; every other scene drew in 2D
    expect(noticeShownFor.sort()).toEqual(
        [
            sceneNames.Butterchurn,
            sceneNames.ChromaWave,
            sceneNames.CircleBurst,
            sceneNames.Dancing3DCubes,
            sceneNames.DancingCubes3DSinus,
            sceneNames.DancingHorizon,
            sceneNames.FrostFire,
            sceneNames.PsychedelicCube,
            sceneNames.SunFlower,
            sceneNames.SynthBars,
        ].sort(),
    );

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('keys: ←/→ step through the scene dropdown and persist, N picks another Butterchurn preset', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const stored = () => page.evaluate(() => localStorage.getItem('audio-visualizer-settings-selectedScene'));
    const order = Object.values(sceneNames);
    const next = order[order.indexOf(LIGHT_SCENE) + 1];

    // → picks the next scene in dropdown order, as a pick in the dropdown does: stored, and built
    await frame.locator('body').evaluate((body) => {
        for (const c of Array.from(body.querySelectorAll('canvas'))) c.dataset.previousScene = '1';
    });
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => selectedSceneInUi(frame)).toBe(next);
    await expect.poll(stored).toBe(JSON.stringify(next));
    await frame.locator('canvas:not([data-previous-scene])').first().waitFor({ state: 'attached' });
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => selectedSceneInUi(frame)).toBe(LIGHT_SCENE);
    await expect.poll(stored).toBe(JSON.stringify(LIGHT_SCENE));

    // Ignored while a text field has focus, and with modifier keys
    await frame.locator('body').evaluate(() => {
        const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
            (r) => r.querySelector('.property-name')?.textContent?.trim() === 'New Scene Name',
        );
        const input = row?.querySelector('input');
        if (!input) throw new Error('New Scene Name input not found');
        input.focus();
    });
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('f');
    await frame.locator('body').evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.press('Control+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForTimeout(500);
    expect(await selectedSceneInUi(frame)).toBe(LIGHT_SCENE);
    expect(await stored()).toBe(JSON.stringify(LIGHT_SCENE));
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
    expectNoUnexpectedErrors(errors);
    await page.close();

    // N on Butterchurn: another preset
    await clearExtensionStorage();
    const bc = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const before = await butterchurnPreset(bc.frame);
    expect(before, 'Butterchurn settings UI shows a preset').toBeTruthy();
    await bc.page.keyboard.press('n');
    await expect.poll(() => butterchurnPreset(bc.frame)).not.toBe(before);
    expectNoUnexpectedErrors(bc.errors);
    await bc.page.close();
});

/** Helpers for the tests on which panel clicks keep ←/→ from switching scene. */
function panelKeys({ page, frame }: AnimationPage) {
    const order = Object.values(sceneNames);
    const next = order[order.indexOf(LIGHT_SCENE) + 1];
    return {
        next,
        // Open a folder without a pointer event on the panel
        openFolder: (title: string) =>
            frame.locator('.dg li.title', { hasText: title }).evaluate((el: HTMLElement) => el.click()),
        control: (label: string) => frame.locator('.dg li.cr', { hasText: label }),
        clickVisuals: () => page.mouse.click(400, 600),
        keysIgnored: async () => {
            await page.keyboard.press('ArrowRight');
            await page.keyboard.press('ArrowLeft');
            await page.keyboard.press('ArrowRight');
            await page.waitForTimeout(500);
            expect(await selectedSceneInUi(frame)).toBe(LIGHT_SCENE);
        },
        arrowsSwitchScene: async () => {
            await page.keyboard.press('ArrowRight');
            await expect.poll(() => selectedSceneInUi(frame)).toBe(next);
            await page.keyboard.press('ArrowLeft');
            await expect.poll(() => selectedSceneInUi(frame)).toBe(LIGHT_SCENE);
        },
    };
}

test('keys: after a click on a panel slider or checkbox, ←/→ leave the scene alone until a click on the visuals', async () => {
    // Such a click leaves focus on <body>. A user who drags a slider, then presses → to fine-tune it,
    // must not get the next scene (and lose the tweak).
    const animation = await openAnimationPage();
    const { page, frame, errors } = animation;
    const { openFolder, control, clickVisuals, keysIgnored, arrowsSwitchScene } = panelKeys(animation);

    await openFolder('Color Settings');
    await control('Color Intensity').locator('.slider').click();
    expect(await frame.locator('body').evaluate(() => document.activeElement?.tagName)).toBe('BODY');
    await keysIgnored();
    await clickVisuals();
    await arrowsSwitchScene();

    // The switch back rebuilt the scene's folders
    await openFolder('Visual Effects');
    await control('Enable Rotation').locator('input[type=checkbox]').click();
    await keysIgnored();
    await clickVisuals();
    await arrowsSwitchScene();

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('keys: ←/→ work right after a click on a panel button or the Close Controls bar, and once the clicked slider is gone', async () => {
    const animation = await openAnimationPage();
    const { page, frame, errors } = animation;
    const { next, openFolder, control, keysIgnored, arrowsSwitchScene } = panelKeys(animation);
    const closeBar = frame.locator('.dg.main > .close-button').first();

    // Close Controls, then Open Controls: the user is done with the panel
    await openFolder('Color Settings');
    await control('Color Intensity').locator('.slider').click();
    await keysIgnored();
    await closeBar.click();
    await arrowsSwitchScene();
    await closeBar.click();
    await arrowsSwitchScene();

    // A button (with no name typed it does nothing, and stays in the panel)
    await openFolder('Color Settings');
    await openFolder('Custom Scenes');
    await control('Color Intensity').locator('.slider').click();
    await keysIgnored();
    await control('Save as New Scene').click();
    await arrowsSwitchScene();

    // A scene switch without a click (as the scene-cycle timer does) removes the clicked slider
    await openFolder('Color Settings');
    await control('Color Intensity').locator('.slider').click();
    await keysIgnored();
    await switchScene(page, frame, next);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => selectedSceneInUi(frame)).toBe(LIGHT_SCENE);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('malformed settings in localStorage does not crash', async () => {
    await seedLocalStorage({ selectedScene: '{not valid json', customPresets: 'null' });

    // Falls back to the default scene, which builds and draws
    const { page, frame, errors } = await openAnimationPage();
    const defaultScene = Object.values(sceneNames)[0];
    expect(await selectedSceneInUi(frame)).toBe(defaultScene);
    await pumpAudioFrames(page, 15, audioShapeFor(defaultScene));
    // Butterchurn built (its random preset's output is not asserted on here)
    const r = await readCanvas(frame);
    expect(r.canvases).toBe(1);
    expect(r.type).toBe('webgl2');
    expect(r.contextLost).toBe(false);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('auto-hide controls: off by default; when on, panel and cursor hide when idle and come back on mouse movement', async () => {
    // Off by default: a first window never hides
    const fresh = await openAnimationPage();
    await fresh.page.mouse.move(800, 450);
    await fresh.page.waitForTimeout(4500);
    expect(
        await getSandboxFrame(fresh.page).evaluate(
            () => getComputedStyle(document.querySelector('.dg.ac') as Element).visibility,
        ),
    ).toBe('visible');
    expectNoUnexpectedErrors(fresh.errors);
    await fresh.page.close();

    await seedLocalStorage({ autoHideControls: 'true' });
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    const state = () =>
        sandbox.evaluate(() => ({
            panel: getComputedStyle(document.querySelector('.dg.ac') as Element).visibility,
            cursor: getComputedStyle(document.body).cursor,
        }));
    const hidden = { panel: 'hidden', cursor: 'none' };
    const shown = { panel: 'visible', cursor: 'auto' };
    const guiControl = (label: string, control: string) =>
        frame
            .locator('.dg li.cr')
            .filter({ has: frame.locator('.property-name', { hasText: new RegExp(`^${label}$`) }) })
            .locator(control);

    // Pointer resting on the visuals: hidden after ~3 s (plus the fade), not before
    await page.mouse.move(800, 450);
    await page.waitForTimeout(2000);
    expect(await state()).toEqual(shown);
    await expect.poll(state, { timeout: 5000 }).toEqual(hidden);

    // Any mouse movement brings both back at once
    await page.mouse.move(700, 400);
    expect(await state()).toEqual(shown);

    // A focused dropdown (an open native <select> fires no mousemove) keeps the panel...
    await guiControl('Select Scene', 'select').focus();
    await page.waitForTimeout(4500);
    expect(await state()).toEqual(shown);
    // ...until the mouse moves over the visuals
    await page.mouse.move(800, 450);
    await expect.poll(state, { timeout: 8000 }).toEqual(hidden);

    // The pointer over the panel keeps it (the first move only wakes the hidden panel)
    const panelBox = await frame.locator('.dg.main').first().boundingBox();
    if (!panelBox) throw new Error('settings panel has no box');
    await page.mouse.move(panelBox.x - 50, panelBox.y + 20);
    await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + 20, { steps: 5 });
    await page.waitForTimeout(4500);
    expect(await state()).toEqual(shown);

    // Turned off: stored, and never hides
    await guiControl('Auto-hide controls', 'input[type=checkbox]').uncheck();
    await expect
        .poll(() => page.evaluate(() => localStorage.getItem('audio-visualizer-settings-autoHideControls')))
        .toBe('false');
    await sandbox.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.mouse.move(800, 450);
    await page.waitForTimeout(4500);
    expect(await state()).toEqual(shown);
    expectNoUnexpectedErrors(errors);
    await page.close();

    // A new window keeps it off
    const reopened = await openAnimationPage();
    await reopened.page.mouse.move(800, 450);
    await reopened.page.waitForTimeout(4500);
    expect(
        await reopened.frame
            .locator('.dg li.cr')
            .filter({ has: reopened.frame.locator('.property-name', { hasText: /^Auto-hide controls$/ }) })
            .locator('input[type=checkbox]')
            .isChecked(),
    ).toBe(false);
    expect(
        await getSandboxFrame(reopened.page).evaluate(
            () => getComputedStyle(document.querySelector('.dg.ac') as Element).visibility,
        ),
    ).toBe('visible');
    expectNoUnexpectedErrors(reopened.errors);
    await reopened.page.close();
});

/** Record every <select> whose value is written while detached from the DOM. dat.gui's listen()
 *  loop writes the listened dropdown's value every frame; a detached dropdown still being written
 *  is a leaked loop. */
async function trackDetachedSelectWrites(target: Page | Frame) {
    await target.evaluate(() => {
        const w = window as unknown as { __detachedSelects: Set<HTMLSelectElement> };
        w.__detachedSelects = new Set();
        const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value') as PropertyDescriptor;
        Object.defineProperty(HTMLSelectElement.prototype, 'value', {
            ...desc,
            set(this: HTMLSelectElement, value: string) {
                if (!this.isConnected) w.__detachedSelects.add(this);
                desc.set?.call(this, value);
            },
        });
    });
}

/** How many detached <select>s get written during `ms`. */
async function detachedSelectsWrittenDuring(target: Page | Frame, ms = 1000): Promise<number> {
    await target.evaluate(() => (window as unknown as { __detachedSelects: Set<unknown> }).__detachedSelects.clear());
    await new Promise((resolve) => setTimeout(resolve, ms));
    return target.evaluate(() => (window as unknown as { __detachedSelects: Set<unknown> }).__detachedSelects.size);
}

/** Click a dat.gui button (function controller) by its label, as a user does. */
async function clickGuiButton(target: Page | Frame, label: string) {
    await target.locator('.dg li.cr.function').filter({ hasText: label }).dispatchEvent('click');
}

/** Pretend Butterchurn auto-cycled to `preset`, and wait until the dropdown in `target` shows it. */
async function expectDropdownFollowsCycle(target: Page | Frame, preset: string) {
    await target.evaluate((p) => {
        window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: p }));
    }, preset);
    await expect(
        target
            .locator('.dg li.cr')
            .filter({ hasText: /^Preset/ })
            .locator('select'),
    ).toHaveValue(preset);
}

test('settings rebuilds do not leak dat.gui listen loops; preset dropdowns still follow cycling', async () => {
    const REBUILDS = 5;
    const presetNames = (target: Page | Frame) =>
        target
            .locator('.dg li.cr')
            .filter({ hasText: /^Preset/ })
            .locator('select option')
            .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));

    // Embedded settings UI (sandbox iframe). Reset Settings rebuilds the Scene Settings panel, as a
    // scene switch or the settings window closing does.
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    await trackDetachedSelectWrites(sandbox);
    for (let i = 0; i < REBUILDS; i++) {
        await clickGuiButton(sandbox, 'Reset Settings');
        await page.waitForTimeout(200);
    }
    expect(await detachedSelectsWrittenDuring(sandbox), `embedded UI after ${REBUILDS} rebuilds`).toBe(0);
    const [firstPreset, secondPreset] = await presetNames(sandbox);
    await expectDropdownFollowsCycle(sandbox, secondPreset);

    // The pop-out settings window builds the same panel.
    const popup = await context.newPage();
    const popupErrors = collectErrors(popup);
    await popup.goto(`chrome-extension://${extensionId}/settingsWindow.html`);
    await expect(popup.locator('.dg li.cr').filter({ hasText: /^Preset/ })).toHaveCount(1);
    await trackDetachedSelectWrites(popup);
    for (let i = 0; i < REBUILDS; i++) {
        await clickGuiButton(popup, 'Reset Settings');
        await popup.waitForTimeout(200);
    }
    expect(await detachedSelectsWrittenDuring(popup), `settings window after ${REBUILDS} rebuilds`).toBe(0);
    await expectDropdownFollowsCycle(popup, firstPreset);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await popup.close();
    await page.close();
});

/** A dat.gui row in `target`, by its label. */
function datGuiRow(target: Page | Frame, label: string) {
    return target
        .locator('.dg li.cr')
        .filter({ has: target.locator('.property-name', { hasText: new RegExp(`^${label}$`) }) });
}

/** What a dat.gui row shows: a checkbox's state, else its input's or dropdown's value. */
async function guiValue(target: Page | Frame, label: string): Promise<string | boolean | null> {
    return datGuiRow(target, label).evaluate((row) => {
        const checkbox = row.querySelector('input[type=checkbox]') as HTMLInputElement | null;
        if (checkbox) return checkbox.checked;
        return (row.querySelector('input, select') as HTMLInputElement | HTMLSelectElement | null)?.value ?? null;
    });
}

/** Change a dat.gui number field or checkbox as a user does. */
async function setGuiValue(target: Page | Frame, label: string, value: number | boolean) {
    await datGuiRow(target, label).evaluate((row, v) => {
        const checkbox = row.querySelector('input[type=checkbox]') as HTMLInputElement | null;
        if (checkbox) {
            if (checkbox.checked !== v) checkbox.click();
            return;
        }
        const input = row.querySelector('input') as HTMLInputElement;
        input.value = String(v);
        input.dispatchEvent(new Event('change'));
    }, value);
}

/** Click "Open settings in Window" in the embedded UI and return the pop-out once it shows its panel. */
async function openSettingsPopOut(sandbox: Frame): Promise<Page> {
    const opened = context.waitForEvent('page', (p) => p.url().includes('/settingsWindow.html'));
    await clickGuiButton(sandbox, 'Open settings in Window');
    const popup = await opened;
    await expect(datGuiRow(popup, 'Preset')).toHaveCount(1);
    return popup;
}

test('opening and closing the settings pop-out keeps the running scene and its settings', async () => {
    const { page, frame, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    // A fresh browser on GPU-less CI loses its first WebGL context ~0.6 s in, and the scene is rebuilt
    // 1 s later: let that happen before counting rebuilds.
    await page.waitForTimeout(2500);
    // User tweaks; cycling off so the preset holds still
    await setGuiValue(sandbox, 'Blend Seconds', 2);
    await setGuiValue(sandbox, 'Cycle Presets', false);
    const preset = await butterchurnPreset(frame);
    expect(preset).toBeTruthy();
    await markCurrentCanvas(frame);
    await countSceneBuilds(page);
    const sceneKept = async () => ({
        builds: await scenesBuilt(page),
        canvases: await frame.locator('canvas').count(),
        marked: await frame.locator('canvas[data-test-marker]').count(),
    });

    const popup = await openSettingsPopOut(sandbox);
    const popupErrors = collectErrors(popup);
    expect.soft(await guiValue(popup, 'Preset'), 'pop-out preset').toBe(preset);
    expect.soft(await guiValue(popup, 'Blend Seconds'), 'pop-out blendLength').toBe('2');
    expect.soft(await guiValue(popup, 'Cycle Presets'), 'pop-out cyclePresets').toBe(false);
    // A change in the pop-out reaches the scene (checked after closing: the embedded UI shows it)
    await setGuiValue(popup, 'Blend Seconds', 3);
    await page.waitForTimeout(1000);
    expect.soft(await sceneKept(), 'after opening the pop-out').toEqual({ builds: 0, canvases: 1, marked: 1 });

    await popup.close();
    await expect(datGuiRow(sandbox, 'Preset')).toHaveCount(1);
    expect.soft(await guiValue(sandbox, 'Preset'), 'embedded preset after closing').toBe(preset);
    expect.soft(await guiValue(sandbox, 'Blend Seconds'), 'embedded blendLength after closing').toBe('3');
    expect.soft(await guiValue(sandbox, 'Cycle Presets'), 'embedded cyclePresets after closing').toBe(false);
    await page.waitForTimeout(1000);
    expect(await sceneKept(), 'after closing the pop-out').toEqual({ builds: 0, canvases: 1, marked: 1 });

    // Picking a different scene in the rebuilt embedded UI still switches
    await switchScene(page, frame, sceneNames.ChromaWave);
    expect(await scenesBuilt(page)).toBe(1);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

test('closing the settings pop-out shows the preset Butterchurn cycled to while it was open', async () => {
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    // Run preset cycling by hand: keep the interval callback Butterchurn arms for cycleSeconds 600
    await sandbox.evaluate(() => {
        const w = window as unknown as { __cycleTick: (() => void) | null };
        w.__cycleTick = null;
        const original = window.setInterval;
        window.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
            if (ms === 600_000) w.__cycleTick = fn;
            return original(fn, ms, ...args);
        }) as typeof window.setInterval;
    });
    await setGuiValue(sandbox, 'Seconds per Preset', 600);
    expect(await sandbox.evaluate(() => typeof (window as unknown as { __cycleTick: unknown }).__cycleTick)).toBe(
        'function',
    );

    const popup = await openSettingsPopOut(sandbox);
    const popupErrors = collectErrors(popup);
    // A change in the pop-out hands the scene a copy of the settings
    await setGuiValue(popup, 'Blend Seconds', 1);
    await page.waitForTimeout(500);
    const cycled = await sandbox.evaluate(() => {
        let preset = '';
        const record = (e: Event) => {
            preset = (e as CustomEvent<string>).detail;
        };
        window.addEventListener('butterchurn-preset-cycled', record);
        (window as unknown as { __cycleTick: () => void }).__cycleTick();
        window.removeEventListener('butterchurn-preset-cycled', record);
        return preset;
    });
    expect(cycled).toBeTruthy();
    await expect(datGuiRow(popup, 'Preset').locator('select'), 'pop-out follows the cycle').toHaveValue(cycled);
    await popup.close();
    await expect(datGuiRow(sandbox, 'Preset')).toHaveCount(1);
    expect(await guiValue(sandbox, 'Preset'), 'embedded preset after closing').toBe(cycled);
    expect(await guiValue(sandbox, 'Blend Seconds')).toBe('1');

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

/** Run Butterchurn's preset cycling by hand (in the embedded UI): Seconds per Preset 600, and keep the
 *  interval callback that arms, for cycleButterchurnOnce. */
async function cycleButterchurnByHand(sandbox: Frame) {
    await sandbox.evaluate(() => {
        const w = window as unknown as { __cycleTick: (() => void) | null };
        w.__cycleTick = null;
        const original = window.setInterval;
        window.setInterval = ((fn: () => void, ms?: number, ...args: unknown[]) => {
            if (ms === 600_000) w.__cycleTick = fn;
            return original(fn, ms, ...args);
        }) as typeof window.setInterval;
    });
    await setGuiValue(sandbox, 'Seconds per Preset', 600);
    expect(await sandbox.evaluate(() => typeof (window as unknown as { __cycleTick: unknown }).__cycleTick)).toBe(
        'function',
    );
}

/** Cycle to another preset now, as Butterchurn's timer does. Returns the preset it cycled to. */
async function cycleButterchurnOnce(sandbox: Frame): Promise<string> {
    const cycled = await sandbox.evaluate(() => {
        let preset = '';
        const record = (e: Event) => {
            preset = (e as CustomEvent<string>).detail;
        };
        window.addEventListener('butterchurn-preset-cycled', record);
        (window as unknown as { __cycleTick: () => void }).__cycleTick();
        window.removeEventListener('butterchurn-preset-cycled', record);
        return preset;
    });
    expect(cycled).toBeTruthy();
    return cycled;
}

test('a preset Butterchurn cycles to while the pop-out loads shows there, and a change in the pop-out keeps it', async () => {
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    await cycleButterchurnByHand(sandbox);
    const before = await guiValue(sandbox, 'Preset');
    // Pin the order a slow pop-out load gives: background opens the window (URL built at the click) only
    // after the cycle notice went out, so nothing listened for it. Here the notice is otherwise late: the
    // cycle's preset load holds the thread the animation window forwards it on. One-shot, 5 s at most.
    const sw = await getServiceWorker();
    await sw.evaluate(() => {
        const windows = chrome.windows as unknown as { create: (o: chrome.windows.CreateData) => unknown };
        const original = windows.create;
        const noticeSent = new Promise<void>((resolve) => {
            const onMessage = (m: { action?: string }) => {
                if (m?.action !== 'butterchurn-preset-cycled') return;
                chrome.runtime.onMessage.removeListener(onMessage);
                resolve();
            };
            chrome.runtime.onMessage.addListener(onMessage);
            setTimeout(resolve, 5000);
        });
        windows.create = async (o) => {
            windows.create = original;
            await noticeSent;
            return original.call(chrome.windows, o);
        };
    });

    const opened = context.waitForEvent('page', (p) => p.url().includes('/settingsWindow.html'));
    await clickGuiButton(sandbox, 'Open settings in Window');
    // Cycle right after the click: the pop-out's URL has the old preset
    const cycled = await cycleButterchurnOnce(sandbox);
    expect(cycled).not.toBe(before);
    const popup = await opened;
    const popupErrors = collectErrors(popup);
    await expect
        .soft(datGuiRow(popup, 'Preset').locator('select'), 'pop-out shows the playing preset')
        .toHaveValue(cycled);

    // A change in the pop-out sends its settings to the scene: the scene stays on that preset
    await setGuiValue(popup, 'Blend Seconds', 1);
    await page.waitForTimeout(500);
    await popup.close();
    await expect(datGuiRow(sandbox, 'Preset')).toHaveCount(1);
    expect(await guiValue(sandbox, 'Preset'), 'embedded preset after closing').toBe(cycled);
    expect(await guiValue(sandbox, 'Blend Seconds')).toBe('1');

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

test('a late answer with the playing preset does not undo a preset picked in the pop-out; cycles still show there', async () => {
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    await cycleButterchurnByHand(sandbox);
    const before = await guiValue(sandbox, 'Preset');
    // Hold the sandbox's preset messages in the visualizer page, as a busy visualizer delays them.
    // Capture phase: runs before the page's own listener, which forwards them to the pop-out.
    await page.evaluate(() => {
        const w = window as unknown as { __held: unknown[]; __hold: boolean };
        w.__held = [];
        w.__hold = true;
        window.addEventListener(
            'message',
            (e) => {
                const action = (e.data as { action?: string } | null)?.action;
                if (!w.__hold || !['butterchurn-preset-playing', 'butterchurn-preset-cycled'].includes(action ?? ''))
                    return;
                e.stopImmediatePropagation();
                w.__held.push(e.data);
            },
            true,
        );
    });

    const opened = context.waitForEvent('page', (p) => p.url().includes('/settingsWindow.html'));
    await clickGuiButton(sandbox, 'Open settings in Window');
    const popup = await opened;
    const popupErrors = collectErrors(popup);
    const presetSelect = datGuiRow(popup, 'Preset').locator('select');
    await expect(presetSelect).toHaveValue(before as string);
    // The sandbox has answered the pop-out's question with the preset playing now
    await expect.poll(() => page.evaluate(() => (window as unknown as { __held: unknown[] }).__held.length)).toBe(1);

    // The user picks another preset with the keyboard, then leaves the dropdown
    await presetSelect.focus();
    await popup.keyboard.press('ArrowDown');
    const picked = await presetSelect.inputValue();
    expect(picked).not.toBe(before);
    await presetSelect.evaluate((select) => (select as HTMLSelectElement).blur());
    await page.waitForTimeout(500);

    // Only now the answer arrives: the pop-out keeps the pick
    await page.evaluate(() => {
        const w = window as unknown as { __held: unknown[]; __hold: boolean };
        w.__hold = false;
        for (const data of w.__held) window.dispatchEvent(new MessageEvent('message', { data }));
    });
    await page.waitForTimeout(1000);
    await expect(presetSelect, 'pop-out keeps the pick').toHaveValue(picked);

    // A real cycle still shows in the pop-out, and a change there keeps the scene on it
    const cycled = await cycleButterchurnOnce(sandbox);
    expect(cycled).not.toBe(picked);
    await expect(presetSelect, 'pop-out follows a cycle').toHaveValue(cycled);
    await setGuiValue(popup, 'Blend Seconds', 1);
    await page.waitForTimeout(500);
    await popup.close();
    await expect(datGuiRow(sandbox, 'Preset')).toHaveCount(1);
    expect(await guiValue(sandbox, 'Preset'), 'embedded preset after closing').toBe(cycled);
    expect(await guiValue(sandbox, 'Blend Seconds')).toBe('1');

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

test('rapid scene switching does not exhaust WebGL context limit', async () => {
    const { page, frame, errors } = await openAnimationPage();

    // 42 builds, ~22 of them WebGL; Chrome keeps at most 16 live WebGL contexts per page and
    // drops the oldest. Scenes never call loseContext(), so whether the "too many contexts"
    // warning appears depends on garbage collection: not asserted.
    // One build at a time: wait for each, so no queued set-scene can land after the final switch
    const sandbox = getSandboxFrame(page);
    await countSceneBuilds(page);
    let builds = 0;
    for (let pass = 0; pass < 2; pass++) {
        for (const sceneName of SCENES) {
            await postToSandbox(page, { target: 'animation', action: 'set-scene', sceneName, sceneSettings: {} });
            builds++;
            await expect.poll(() => scenesBuilt(page), { timeout: sceneTimeout(sceneName) }).toBe(builds);
            // ...and render it twice, as the old fixed waits did
            await sandbox.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
            );
        }
    }

    // A WebGL scene built after all that still gets a live context and draws
    await switchScene(page, frame, sceneNames.ChromaWave);
    await pumpAudioFrames(page, 20);
    const r = await readCanvas(frame);
    expect(r.type).toBe('webgl');
    expect(r.contextLost).toBe(false);
    expect(r.nonBlack).toBeGreaterThan(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

// ---------------------------------------------------------------------------------------------
// Scene cycling (General Settings > Cycle scenes). The UI's minimum is 15 s; tests store a shorter
// interval directly, which the settings UI accepts (down to 1 s) but its number box can't set.
// ---------------------------------------------------------------------------------------------
const CYCLE_TEST_SECONDS = 2;
const CYCLE_TEST_MS = CYCLE_TEST_SECONDS * 1000;

type SceneSwitch = { name: string; t: number };

/** Record every set-scene the sandbox receives from now on: CustomEvent from the embedded settings
 *  UI, or postMessage relayed from the pop-out settings window. Capture phase, so the time is taken
 *  before the sandbox's own listener builds the scene. */
async function recordSceneSwitches(sandbox: Frame) {
    await sandbox.evaluate(() => {
        const w = window as unknown as { __switches: { name: string; t: number }[] };
        w.__switches = [];
        window.addEventListener(
            'set-scene',
            (e) => {
                const name = (e as CustomEvent<{ event: { sceneName: string } }>).detail.event.sceneName;
                w.__switches.push({ name, t: Date.now() });
            },
            true,
        );
        window.addEventListener(
            'message',
            (e: MessageEvent) => {
                if (e.data?.action === 'set-scene') w.__switches.push({ name: e.data.sceneName, t: Date.now() });
            },
            true,
        );
    });
}

async function sceneSwitches(sandbox: Frame): Promise<SceneSwitch[]> {
    return sandbox.evaluate(() => (window as unknown as { __switches: SceneSwitch[] }).__switches);
}

function nextScene(name: string): string {
    return SCENES[(SCENES.indexOf(name as sceneNames) + 1) % SCENES.length];
}

function cycleSetting(frame: FrameLocator | Page, label: string) {
    return frame
        .locator('.dg li.cr')
        .filter({ has: frame.locator('.property-name', { hasText: new RegExp(`^${label}$`) }) })
        .locator('input');
}

const storedSetting = (page: Page, key: string) =>
    page.evaluate((k) => localStorage.getItem(`audio-visualizer-settings-${k}`), key);

test('cycle scenes: moves to the next built-in scene on a timer, a manual pick restarts the countdown', async () => {
    await seedLocalStorage({
        selectedScene: JSON.stringify(sceneNames.SeventiesScene),
        cycleScenes: 'true',
        cycleScenesSeconds: String(CYCLE_TEST_SECONDS),
    });
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await recordSceneSwitches(sandbox);
    await expect(cycleSetting(frame, 'Cycle scenes')).toBeChecked();

    // Three automatic switches, each to the next scene in sceneNames order
    await expect.poll(async () => (await sceneSwitches(sandbox)).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);

    // Pick SynthBars in the dropdown 3/4 into a countdown: the next automatic switch comes a full
    // interval after the pick (without the restart it would come 1/4 interval later)
    const manual = await sandbox.evaluate(
        async ({ intervalMs, pick }) => {
            const w = window as unknown as { __switches: { name: string; t: number }[] };
            const waitForSwitch = (index: number) =>
                new Promise<void>((resolve) => {
                    const check = () => (w.__switches.length > index ? resolve() : setTimeout(check, 10));
                    check();
                });
            await waitForSwitch(w.__switches.length);
            await new Promise((resolve) => setTimeout(resolve, intervalMs * 0.75));
            const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
                (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Select Scene',
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            const pickIndex = w.__switches.length;
            // A user's pick leaves the <select> focused, where dat.gui skips display updates
            select.focus();
            select.value = pick;
            select.dispatchEvent(new Event('change'));
            await waitForSwitch(pickIndex + 1);
            return { pickIndex, gapMs: w.__switches[pickIndex + 1].t - w.__switches[pickIndex].t };
        },
        { intervalMs: CYCLE_TEST_MS, pick: sceneNames.SynthBars },
    );

    // Turning the checkbox off stops cycling. A DOM click (dat.gui's own change handler runs): a
    // pointer click was lost once in a full-suite run on a loaded machine
    await cycleSetting(frame, 'Cycle scenes').evaluate((input) => (input as HTMLInputElement).click());
    await expect(cycleSetting(frame, 'Cycle scenes')).not.toBeChecked();
    await expect.poll(() => storedSetting(page, 'cycleScenes')).toBe('false');
    const switches = await sceneSwitches(sandbox);
    await page.waitForTimeout(CYCLE_TEST_MS * 2);
    expect((await sceneSwitches(sandbox)).length, 'switches after Cycle scenes was turned off').toBe(switches.length);

    const report = switches.map((s, i) => `${s.name}${i ? ` +${s.t - switches[i - 1].t}ms` : ''}`).join(', ');
    expect(switches[manual.pickIndex].name, report).toBe(sceneNames.SynthBars);
    expect(manual.gapMs, `next switch after the manual pick; ${report}`).toBeGreaterThanOrEqual(CYCLE_TEST_MS * 0.9);
    // The first recorded switch follows SeventiesScene (one may land before recording starts)
    const afterStart = [1, 2].map((n) => SCENES[(SCENES.indexOf(sceneNames.SeventiesScene) + n) % SCENES.length]);
    expect(afterStart, report).toContain(switches[0].name);
    for (let i = 1; i < switches.length; i++) {
        if (i === manual.pickIndex) continue;
        expect(switches[i].name, report).toBe(nextScene(switches[i - 1].name));
        // One timer: switches never come closer together than the interval
        expect(switches[i].t - switches[i - 1].t, report).toBeGreaterThanOrEqual(CYCLE_TEST_MS * 0.9);
    }

    // Each automatic switch persists like a manual pick; the dropdown shows it (still focused)
    expect(await frame.locator('body').evaluate(() => document.activeElement?.tagName)).toBe('SELECT');
    const last = switches[switches.length - 1].name;
    expect(await storedSetting(page, 'selectedScene')).toBe(JSON.stringify(last));
    expect(await selectedSceneInUi(frame)).toBe(last);

    // No leftover canvases, and the last scene (WebGL) draws on a live context
    await expect(frame.locator('canvas')).toHaveCount(1);
    const r = await pumpUntilDrawn(page, frame, 'normal', 5);
    expect(r.contextLost, report).toBe(false);
    expect(r.nonBlack, report).toBeGreaterThan(0);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('cycle scenes is off by default: the scene stays put; the seconds box enforces 15-3600 s', async () => {
    // Short interval stored, but Cycle scenes never turned on
    await seedLocalStorage({ cycleScenesSeconds: String(CYCLE_TEST_SECONDS) });
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await recordSceneSwitches(sandbox);
    await markCurrentCanvas(frame);
    await expect(cycleSetting(frame, 'Cycle scenes')).not.toBeChecked();

    await page.waitForTimeout(CYCLE_TEST_MS * 3);
    expect(await sceneSwitches(sandbox)).toEqual([]);
    expect(await selectedSceneInUi(frame)).toBe(LIGHT_SCENE);
    await expect(frame.locator('canvas[data-test-marker]')).toHaveCount(1);

    // Typing a shorter interval in the UI stores the 15 s minimum
    const seconds = cycleSetting(frame, 'Seconds per scene');
    await seconds.fill('3');
    await seconds.press('Enter');
    await expect.poll(() => storedSetting(page, 'cycleScenesSeconds')).toBe('15');
    // ...and a longer one than an hour stores 3600 (setTimeout overflows past ~24.8 days)
    await seconds.fill('3000000');
    await seconds.press('Enter');
    await expect.poll(() => storedSetting(page, 'cycleScenesSeconds')).toBe('3600');

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('cycle scenes: a stored interval past the setTimeout limit does not switch nonstop', async () => {
    // 3,000,000 s overflows setTimeout's 32-bit delay, which then fires at once, every time
    await seedLocalStorage({ cycleScenes: 'true', cycleScenesSeconds: '3000000' });
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await recordSceneSwitches(sandbox);
    await page.waitForTimeout(3000);
    expect(await sceneSwitches(sandbox)).toEqual([]);
    expect(await cycleSetting(frame, 'Seconds per scene').inputValue()).toBe('3600');
    await expect(frame.locator('canvas')).toHaveCount(1);
    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('cycle scenes waits for a half-typed scene name and a hidden page, not for a focused number box', async () => {
    await seedLocalStorage({ cycleScenes: 'true', cycleScenesSeconds: String(CYCLE_TEST_SECONDS) });
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await recordSceneSwitches(sandbox);
    const switchCount = async () => (await sceneSwitches(sandbox)).length;

    // A number box stays focused after a tweak (so does a colour field): cycling goes on
    const seconds = cycleSetting(frame, 'Seconds per scene');
    await seconds.evaluate((input) => (input as HTMLInputElement).focus());
    const beforeFocus = await switchCount();
    await expect.poll(switchCount, { timeout: CYCLE_TEST_MS * 3 }).toBeGreaterThan(beforeFocus);
    expect(await seconds.evaluate((input) => document.activeElement === input)).toBe(true);

    // Half-type a name for a custom scene: no switch rebuilds the panel under the user
    await frame
        .locator('.dg li.title')
        .filter({ hasText: /^Custom Scenes$/ })
        .click();
    const name = cycleSetting(frame, 'New Scene Name');
    await name.pressSequentially('party', { delay: 50 });
    const beforeTyping = await switchCount();
    await page.waitForTimeout(CYCLE_TEST_MS * 2.5);
    expect(await switchCount(), 'switches while typing').toBe(beforeTyping);
    await expect(name).toHaveValue('party');

    // Leaving the field lets cycling go on
    await name.evaluate((input) => (input as HTMLInputElement).blur());
    await expect.poll(switchCount, { timeout: 15_000 }).toBeGreaterThan(beforeTyping);

    // A hidden page (minimized window) builds no scenes; visible again, cycling goes on
    await sandbox.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
    const beforeHidden = await switchCount();
    await page.waitForTimeout(CYCLE_TEST_MS * 2.5);
    expect(await switchCount(), 'switches while hidden').toBe(beforeHidden);
    await sandbox.evaluate(() => delete (document as unknown as { hidden?: boolean }).hidden);
    await expect.poll(switchCount, { timeout: 15_000 }).toBeGreaterThan(beforeHidden);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('cycle scenes: a close-settings-window without a pop-out replaces the embedded UI and does not double the rate', async () => {
    await seedLocalStorage({
        selectedScene: JSON.stringify(sceneNames.SeventiesScene),
        cycleScenes: 'true',
        cycleScenesSeconds: String(CYCLE_TEST_SECONDS),
    });
    const { page, frame, errors } = await openAnimationPage();
    await countSceneBuilds(page);
    // close-settings-window without a pop-out (as after a visualizer reload) rebuilds the embedded UI in place.
    // The one-countdown-per-page guard in settingsUserInterface.ts (cycleTimerOwner) is now untested
    // defence-in-depth: no path builds a second settings UI in one page any more, and the class is bundled
    // into the sandbox chunk, out of a test's reach.
    await postToSandbox(page, { target: 'animation', action: 'close-settings-window' });
    await page.waitForTimeout(500);
    await expect(frame.locator('.dg.main')).toHaveCount(1);

    const windowMs = CYCLE_TEST_MS * 4;
    const before = await scenesBuilt(page);
    await page.waitForTimeout(windowMs);
    const builds = (await scenesBuilt(page)) - before;
    // One countdown: at most one build per interval (+1 in flight); two would build about twice as many
    expect(builds, 'scene builds after the rebuild').toBeGreaterThanOrEqual(2);
    expect(builds, 'scene builds after the rebuild').toBeLessThanOrEqual(windowMs / CYCLE_TEST_MS + 1);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('cycle scenes keeps a scene whose WebGL context was lost once and rebuilt', async () => {
    // Longer interval: the context-loss rebuild waits 1 s, and a switch in between would cancel it
    const intervalMs = 5000;
    await seedLocalStorage({
        selectedScene: JSON.stringify(sceneNames.ParticleCircle),
        cycleScenes: 'true',
        cycleScenesSeconds: String(intervalMs / 1000),
    });
    const { page, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await recordSceneSwitches(sandbox);

    await pickScene(sandbox, sceneNames.PsychedelicCube);
    await markAllCanvases(sandbox);
    expect(await loseSceneWebGLContext(sandbox)).toBe(true);
    expect(await waitForFreshWebGLCanvas(sandbox, 4000), 'rebuilt after the context loss').toBe(true);

    await pickScene(sandbox, sceneNames.ParticleCircle);
    const afterPick = (await sceneSwitches(sandbox)).length;
    await expect
        .poll(async () => (await sceneSwitches(sandbox)).length, { timeout: intervalMs * 3 })
        .toBeGreaterThan(afterPick);
    // Next after ParticleCircle: PsychedelicCube is still in the cycle
    expect((await sceneSwitches(sandbox))[afterPick].name).toBe(sceneNames.PsychedelicCube);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

/** Pick a scene in the "Select Scene" dropdown of the embedded UI (sandbox) or the pop-out. */
async function pickScene(target: Page | Frame, sceneName: string) {
    await target.evaluate((name) => {
        const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
            (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Select Scene',
        );
        const select = row?.querySelector('select') as HTMLSelectElement;
        select.value = name;
        select.dispatchEvent(new Event('change'));
    }, sceneName);
}

test('cycle scenes skips scenes that failed in this session, also from the pop-out window', async () => {
    // Without WebGL, PsychedelicCube (WebGL) shows the notice: cycling skips it once seen
    await seedLocalStorage({
        selectedScene: JSON.stringify(sceneNames.ParticleCircle),
        cycleScenes: 'true',
        cycleScenesSeconds: String(CYCLE_TEST_SECONDS),
    });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.addInitScript(disableWebGl);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    const sandbox = getSandboxFrame(page);
    await recordSceneSwitches(sandbox);

    await pickScene(sandbox, sceneNames.PsychedelicCube);
    await expect(frame.locator('#webgl-unavailable-notice')).toBeVisible();
    await pickScene(sandbox, sceneNames.ParticleCircle);
    const afterPick = (await sceneSwitches(sandbox)).length;
    await expect
        .poll(async () => (await sceneSwitches(sandbox)).length, { timeout: 15_000 })
        .toBeGreaterThan(afterPick);
    // Next after ParticleCircle is PsychedelicCube; it was skipped
    expect((await sceneSwitches(sandbox))[afterPick].name).toBe(sceneNames.AudioTerrain);

    // The pop-out learns the list from the sandbox when it sends its first set-scene
    const popupPromise = context.waitForEvent('page', {
        predicate: (p) => p.url().includes('/settingsWindow.html'),
        timeout: 10_000,
    });
    await clickGuiButton(sandbox, 'Open settings in Window');
    const popup = await popupPromise;
    const popupErrors = collectErrors(popup);
    await expect(cycleSetting(popup, 'Cycle scenes')).toBeChecked();
    await expect(frame.locator('.dg.main')).toHaveCount(0);
    // The list arrives in reply to the pop-out's first set-scene
    await page.waitForTimeout(1000);
    const beforePopupPick = (await sceneSwitches(sandbox)).length;
    await pickScene(popup, sceneNames.ParticleCircle);
    const popupPickIndex = async () =>
        (await sceneSwitches(sandbox)).findIndex(
            (sw, k) => k >= beforePopupPick && sw.name === sceneNames.ParticleCircle,
        );
    await expect.poll(popupPickIndex).toBeGreaterThanOrEqual(0);
    const pickIndex = await popupPickIndex();
    await expect
        .poll(async () => (await sceneSwitches(sandbox)).length, { timeout: 15_000 })
        .toBeGreaterThan(pickIndex + 1);
    const names = (await sceneSwitches(sandbox)).map((sw) => sw.name);
    expect(names[pickIndex + 1], names.join(', ')).toBe(sceneNames.AudioTerrain);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await popup.close();
    await page.close();
});

// With #54 the pop-out sends no set-scene when it opens on the running scene, so it cannot learn the
// failed scenes in reply to one: it gets them with the running scene instead
test('cycle scenes: a pop-out opened next to a failed scene skips it on its first switch', async () => {
    await seedLocalStorage({
        selectedScene: JSON.stringify(sceneNames.ParticleCircle),
        cycleScenes: 'true',
        cycleScenesSeconds: String(CYCLE_TEST_SECONDS),
    });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.addInitScript(disableWebGl);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    const sandbox = getSandboxFrame(page);

    // PsychedelicCube (WebGL) fails without WebGL; then run ParticleCircle, the scene before it
    await pickScene(sandbox, sceneNames.PsychedelicCube);
    await expect(frame.locator('#webgl-unavailable-notice')).toBeVisible();
    await pickScene(sandbox, sceneNames.ParticleCircle);
    await recordSceneSwitches(sandbox);

    // Open the pop-out right away, before the embedded countdown runs out; only its timer runs now
    const popupPromise = context.waitForEvent('page', {
        predicate: (p) => p.url().includes('/settingsWindow.html'),
        timeout: 10_000,
    });
    await clickGuiButton(sandbox, 'Open settings in Window');
    const popup = await popupPromise;
    const popupErrors = collectErrors(popup);
    await expect(frame.locator('.dg.main')).toHaveCount(0);
    await expect.poll(async () => (await sceneSwitches(sandbox)).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const names = (await sceneSwitches(sandbox)).map((sw) => sw.name);
    expect(names[0], names.join(', ')).toBe(sceneNames.AudioTerrain);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await popup.close();
    await page.close();
});

test('cycle scenes runs in one settings UI only: the pop-out window while open, else the embedded one', async () => {
    await seedLocalStorage({
        selectedScene: JSON.stringify(sceneNames.SeventiesScene),
        cycleScenes: 'true',
        cycleScenesSeconds: String(CYCLE_TEST_SECONDS),
    });
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await countSceneBuilds(page);
    const windowMs = CYCLE_TEST_MS * 4;
    // One timer builds at most window/interval scenes in the window (+1 for a build in flight, +1
    // for the pop-out's own initial set-scene); two timers would build about twice as many
    const buildsDuringWindow = async () => {
        const before = await scenesBuilt(page);
        await page.waitForTimeout(windowMs);
        return (await scenesBuilt(page)) - before;
    };

    const popupPromise = context.waitForEvent('page', {
        predicate: (p) => p.url().includes('/settingsWindow.html'),
        timeout: 10_000,
    });
    await clickGuiButton(sandbox, 'Open settings in Window');
    const popup = await popupPromise;
    const popupErrors = collectErrors(popup);
    await expect(cycleSetting(popup, 'Cycle scenes')).toBeChecked();
    await expect(frame.locator('.dg.main')).toHaveCount(0);

    // A hidden pop-out (minimized, or behind the visualizer) still cycles: the visualizer is on screen
    await popup.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
    const withPopup = await buildsDuringWindow();
    expect(withPopup, 'scene builds while the pop-out is open').toBeGreaterThanOrEqual(2);
    expect(withPopup, 'scene builds while the pop-out is open').toBeLessThanOrEqual(windowMs / CYCLE_TEST_MS + 2);
    const shownInPopup = await popup
        .locator('.dg li.cr')
        .filter({ hasText: 'Select Scene' })
        .locator('select')
        .inputValue();
    expect(await storedSetting(page, 'selectedScene')).toBe(JSON.stringify(shownInPopup));

    // Closing the pop-out brings the embedded UI back, which takes over cycling alone
    await popup.close();
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    const embeddedAgain = await buildsDuringWindow();
    expect(embeddedAgain, 'scene builds after the pop-out closed').toBeGreaterThanOrEqual(2);
    expect(embeddedAgain, 'scene builds after the pop-out closed').toBeLessThanOrEqual(windowMs / CYCLE_TEST_MS + 1);
    await expect(frame.locator('canvas')).toHaveCount(1);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await page.close();
});

/** Lose the scene canvas's WebGL context, as a GPU reset would. Returns false if it has none. */
async function loseSceneWebGLContext(sandbox: Frame, type: 'webgl' | 'webgl2' = 'webgl'): Promise<boolean> {
    return sandbox.evaluate((t) => {
        const gl = document.querySelector('canvas')?.getContext(t) as WebGLRenderingContext | null | undefined;
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
        return !!gl;
    }, type);
}

/** Wait until every canvas tagged by switchScene/markCurrentCanvas is gone and the new scene canvas
 *  has a live (not lost) WebGL context. */
async function waitForFreshWebGLCanvas(
    sandbox: Frame,
    timeout: number,
    type: 'webgl' | 'webgl2' = 'webgl',
): Promise<boolean> {
    return sandbox
        .waitForFunction(
            (t) => {
                const all = [...document.querySelectorAll('canvas')];
                const gl = all[0]?.getContext(t) as WebGLRenderingContext | null | undefined;
                return (
                    all.length > 0 &&
                    all.every((c) => !c.dataset.previousScene && !c.dataset.testMarker) &&
                    !!gl &&
                    !gl.isContextLost()
                );
            },
            type,
            { timeout },
        )
        .then(() => true)
        .catch(() => false);
}

/** Tag every canvas in the sandbox, so a later check can tell whether the scene was rebuilt. */
async function markAllCanvases(sandbox: Frame) {
    await sandbox.evaluate(() => {
        for (const c of document.querySelectorAll('canvas')) c.dataset.testMarker = '1';
    });
}

test('a WebGL scene recovers from a lost context with its custom scene settings', async () => {
    await seedLocalStorage({
        selectedScene: JSON.stringify('custom:LostContextWave'),
        customPresets: JSON.stringify({
            LostContextWave: {
                baseScene: 'ChromaWave',
                settings: { ...new ChromaWaveSetting(), audioSensitivity: 4.25 },
            },
        }),
    });
    const page = await context.newPage();
    const errors = collectErrors(page);
    // Record every value the scene writes to its audioSensitivity uniform (runs in the sandbox too)
    await page.addInitScript(() => {
        const w = window as unknown as { __audioSensitivity: number[] };
        w.__audioSensitivity = [];
        const proto = WebGLRenderingContext.prototype;
        const names = new WeakMap<WebGLUniformLocation, string>();
        const getUniformLocation = proto.getUniformLocation;
        proto.getUniformLocation = function (program, name) {
            const location = getUniformLocation.call(this, program, name);
            if (location) names.set(location, name);
            return location;
        };
        const uniform1f = proto.uniform1f;
        proto.uniform1f = function (location, value) {
            if (location && names.get(location) === 'audioSensitivity') w.__audioSensitivity.push(value);
            return uniform1f.call(this, location, value);
        };
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    await frame.locator('canvas').first().waitFor({ state: 'attached' });
    const sandbox = getSandboxFrame(page);
    await installRafCounter(sandbox);
    const sensitivityValues = () =>
        sandbox.evaluate(() => (window as unknown as { __audioSensitivity: number[] }).__audioSensitivity);

    // Change a setting in the embedded UI after the scene was built: the rebuild must keep it
    const sensitivityInput = frame
        .locator('.dg li.cr.number')
        .filter({ hasText: 'Audio Sensitivity' })
        .locator('input');
    await sensitivityInput.fill('3.75');
    await sensitivityInput.press('Enter');
    await expect.poll(async () => (await sensitivityValues()).at(-1)).toBe(3.75);
    expect(await renderFramesWhilePumping(page, sandbox, 20)).toBeGreaterThan(0);

    await markAllCanvases(sandbox);
    await sandbox.evaluate(() => {
        (window as unknown as { __audioSensitivity: number[] }).__audioSensitivity = [];
    });
    expect(await loseSceneWebGLContext(sandbox)).toBe(true);

    // A fresh ChromaWave with a live context replaces the dead one...
    expect(await waitForFreshWebGLCanvas(sandbox, 8000)).toBe(true);
    expect(await frame.locator('canvas').count()).toBe(1);
    // ...built with the current settings (not the preset's 4.25 or ChromaWave's default 2.0)...
    expect(await sensitivityValues()).toEqual([3.75]);
    // ...it draws, and the settings UI was left alone
    expect(await renderFramesWhilePumping(page, sandbox, 30)).toBeGreaterThan(0);
    expect((await readCanvas(frame)).nonBlack).toBeGreaterThan(0);
    expect(await selectedSceneInUi(frame)).toBe('custom:LostContextWave');
    await expect(sensitivityInput).toHaveValue('3.75');

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn recovers from a lost WebGL context with the same preset', async () => {
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.addInitScript(startOnScene, LIGHT_SCENE);
    // Record every preset butterchurn loads, by its equation and shader source (unique for each of
    // the 100 bundled presets, and the same in butterchurn's copies of it): loadPreset() starts with
    // Object.assign({}, presetMap).
    await page.addInitScript(() => {
        type Eqs = { init_eqs_str?: string; frame_eqs_str?: string; point_eqs_str?: string };
        type PresetMap = Eqs & { pixel_eqs_str?: string; warp?: string; comp?: string; shapes: Eqs[]; waves: Eqs[] };
        const w = window as unknown as { __loadedPresets: string[] };
        w.__loadedPresets = [];
        const assign = Object.assign;
        Object.assign = ((target: object, ...sources: object[]) => {
            const p = sources[0] as Partial<PresetMap> | undefined;
            if (p && typeof p.frame_eqs_str === 'string' && Array.isArray(p.shapes) && Array.isArray(p.waves)) {
                const eqs = (e: Eqs) => `${e.init_eqs_str ?? ''}${e.frame_eqs_str ?? ''}${e.point_eqs_str ?? ''}`;
                w.__loadedPresets.push(
                    [
                        p.init_eqs_str,
                        p.frame_eqs_str,
                        p.pixel_eqs_str,
                        p.warp,
                        p.comp,
                        ...p.shapes.map(eqs),
                        ...p.waves.map(eqs),
                    ].join('|'),
                );
            }
            return assign(target, ...sources);
        }) as typeof Object.assign;
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    await frame.locator('canvas').first().waitFor({ state: 'attached' });
    const sandbox = getSandboxFrame(page);
    await installRafCounter(sandbox);
    // Warm up WebGL first: on GPU-less CI a fresh browser loses its first WebGL context about 0.6 s
    // after creating it, and that loss would take this window's one rebuild. The switch to
    // Butterchurn afterwards is a user scene switch, which starts a new loss episode.
    await switchScene(page, frame, sceneNames.ChromaWave);
    await page.waitForTimeout(2500);
    expect(await waitForFreshWebGLCanvas(sandbox, 10000), 'ChromaWave has a live context').toBe(true);
    await switchScene(page, frame, sceneNames.Butterchurn);

    // Settings as the pop-out settings window sends them (a copy, not the embedded UI's object), with
    // automatic cycling off, so only the rebuild could change the preset
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: {
            preset: await butterchurnPreset(frame),
            blendLength: 0,
            cycleSeconds: 3600,
            cyclePresets: false,
        },
    });
    await pumpLoud(page, 30, 'butterchurn');
    const before = await readCanvas(frame);
    expect(before.type).toBe('webgl2');
    expect(before.contextLost, 'no loss before the one under test').toBe(false);

    await markAllCanvases(sandbox);
    // The preset running at the loss: the last one loaded
    const loads = () => sandbox.evaluate(() => (window as unknown as { __loadedPresets: string[] }).__loadedPresets);
    const loadedBefore = await loads();
    const presetSourceAtLoss = loadedBefore.at(-1);
    expect(presetSourceAtLoss, 'a preset was loaded').toBeTruthy();
    const presetAtLoss = await butterchurnPreset(frame);
    expect(await loseSceneWebGLContext(sandbox, 'webgl2')).toBe(true);

    // A fresh Butterchurn (new canvas, live WebGL2 context) replaces the dead one and renders...
    expect(await waitForFreshWebGLCanvas(sandbox, 30000, 'webgl2')).toBe(true);
    expect(await frame.locator('canvas').count()).toBe(1);
    expect(await renderFramesWhilePumping(page, sandbox, 30, 'butterchurn')).toBeGreaterThan(0);
    expect((await readCanvas(frame)).contextLost).toBe(false);
    // ...and loaded the preset that was running at the loss, not another one
    const reloads = (await loads()).slice(loadedBefore.length).map((p) => p === presetSourceAtLoss);
    expect(reloads.length, 'the rebuilt scene loaded a preset').toBeGreaterThan(0);
    expect(reloads, 'presets loaded after the loss: same as at the loss?').not.toContain(false);
    // The settings UI still shows it
    expect(await butterchurnPreset(frame)).toBe(presetAtLoss);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('repeated WebGL context loss rebuilds once, and again only after a scene switch', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await installRafCounter(sandbox);
    const giveUpWarnings: string[] = [];
    page.on('console', (msg) => {
        if (msg.type() === 'warning' && /WebGL context lost again/.test(msg.text())) giveUpWarnings.push(msg.text());
    });
    await switchScene(page, frame, sceneNames.CircleBurst);

    // A GPU that stays unavailable: every rebuilt scene canvas loses its context at once
    await sandbox.evaluate(() => {
        const w = window as unknown as { __rebuilds: number; __gpuDown: MutationObserver };
        w.__rebuilds = 0;
        w.__gpuDown = new MutationObserver((records) => {
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (!(node instanceof HTMLCanvasElement)) continue;
                    w.__rebuilds++;
                    node.getContext('webgl')?.getExtension('WEBGL_lose_context')?.loseContext();
                }
            }
        });
        w.__gpuDown.observe(document.body, { childList: true });
    });
    expect(await loseSceneWebGLContext(sandbox)).toBe(true);

    const rebuilds = () => sandbox.evaluate(() => (window as unknown as { __rebuilds: number }).__rebuilds);
    // One rebuild (1 s later); its loss gives up instead of rebuilding again
    await expect.poll(rebuilds, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => giveUpWarnings.length, { timeout: 10_000 }).toBe(1);
    // The window isn't frozen and no further rebuilds happen
    expect(await renderFramesWhilePumping(page, sandbox, 240)).toBeGreaterThan(0);
    expect(await rebuilds()).toBe(1);
    expect(giveUpWarnings).toHaveLength(1);

    // Once the GPU is back, switching scene works again...
    await sandbox.evaluate(() => (window as unknown as { __gpuDown: MutationObserver }).__gpuDown.disconnect());
    await switchScene(page, frame, sceneNames.ChromaWave);
    expect(await waitForFreshWebGLCanvas(sandbox, 5000)).toBe(true);
    expect(await renderFramesWhilePumping(page, sandbox, 30)).toBeGreaterThan(0);

    // ...and the switch started a new episode: the next loss is rebuilt again
    await markAllCanvases(sandbox);
    expect(await loseSceneWebGLContext(sandbox)).toBe(true);
    expect(await waitForFreshWebGLCanvas(sandbox, 8000)).toBe(true);
    expect(giveUpWarnings).toHaveLength(1);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('switching scene while a context-loss rebuild is pending does not rebuild the new scene', async () => {
    const { page, frame, errors } = await openAnimationPage();
    const sandbox = getSandboxFrame(page);
    await switchScene(page, frame, sceneNames.CircleBurst);
    // Lose the context and wait until the (async) loss event has been dispatched
    await sandbox.evaluate(() => {
        document.addEventListener(
            'webglcontextlost',
            () => {
                (window as unknown as { __lost: boolean }).__lost = true;
            },
            true,
        );
    });
    expect(await loseSceneWebGLContext(sandbox)).toBe(true);
    await sandbox.waitForFunction(() => (window as unknown as { __lost?: boolean }).__lost === true);

    // The user picks another scene before the rebuild (1 s later) runs
    await switchScene(page, frame, sceneNames.ChromaWave);
    expect(await waitForFreshWebGLCanvas(sandbox, 5000)).toBe(true);

    // That healthy scene is left alone: its canvas is not replaced by a pending rebuild
    await markAllCanvases(sandbox);
    await page.waitForTimeout(2500);
    expect(
        await sandbox.evaluate(() => [...document.querySelectorAll('canvas')].map((c) => c.dataset.testMarker === '1')),
    ).toEqual([true]);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

// Capture-source dropdown coverage — fake mic via Chromium flags (no real audio hardware)
/** Background errors the action-opened window always causes in tests, so they are not app bugs. */
const CAPTURE_CONTEXT_BACKGROUND_ERRORS: KnownBackgroundError[] = [
    {
        pattern: /Failed to start visualization: Error: Extension has not been invoked for the current page/,
        why: 'onClicked dispatched by the test does not grant activeTab, so tab capture always fails here (see TESTING.md, Real tab capture)',
    },
];

test.describe('capture source live switching', () => {
    let captureContext: BrowserContext;
    let captureExtensionId: string;
    let captureWatcher: BackgroundWatcher | undefined;
    // Set by openFakeStreamsInOffscreen: the offscreen document outlives the test
    let restoreOffscreenCapture: (() => Promise<unknown>) | undefined;

    test.beforeAll(async () => {
        captureContext = await chromium.launchPersistentContext('', {
            headless: false,
            args: [
                `--disable-extensions-except=${EXTENSION_PATH}`,
                `--load-extension=${EXTENSION_PATH}`,
                '--no-first-run',
                '--disable-default-apps',
                '--use-fake-device-for-media-stream',
                '--use-fake-ui-for-media-stream',
                '--autoplay-policy=no-user-gesture-required',
            ],
        });
        // The action opens the animation window itself, so start it on the light scene context-wide
        await captureContext.addInitScript(startOnScene, LIGHT_SCENE);
        initialPages.set(captureContext, new Set(captureContext.pages()));
        const sw = await getServiceWorker(captureContext);
        captureExtensionId = sw.url().split('/')[2];
        captureWatcher = await watchBackgroundErrors(
            captureContext,
            captureExtensionId,
            CAPTURE_CONTEXT_BACKGROUND_ERRORS,
        );
    });

    test.afterAll(async () => {
        await captureWatcher?.dispose();
        await captureContext?.close();
    });

    test.afterEach(async () => {
        // The worker may have been restarted by an earlier test, which destroys its context
        await restoreTabCapture().catch(() => {});
        // Its CDP session lives on the test's seed page: if the test closed that, no answer comes
        await Promise.race([
            restoreOffscreenCapture?.().catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);
        restoreOffscreenCapture = undefined;
        await closeExtraPages(captureContext);
    });

    type Ack = { nonce: string; success: boolean; activeSource?: string };

    /** Open the animation window the way a user does: the extension action. Background's onClicked
     *  then seeds animationWindowId + tabId, the production state the restart paths need (opening
     *  animationWindow.html directly leaves both null and forces the failure branches). */
    async function openViaAction() {
        // A regular page so chrome.tabs.query has something to seed the action click with
        const seedPage = await captureContext.newPage();
        await seedPage.goto('about:blank');
        const sw = await getServiceWorker(captureContext);

        const animationPagePromise = captureContext.waitForEvent('page', {
            predicate: (p) => p.url().includes('/animationWindow.html'),
            timeout: 10_000,
        });
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (!tab) throw new Error('No active tab to seed action click');
            const clicked = chrome.action.onClicked as unknown as { dispatch?: (t: chrome.tabs.Tab) => unknown };
            if (typeof clicked.dispatch !== 'function') {
                throw new Error('chrome.action.onClicked.dispatch is unavailable in this Chromium build');
            }
            clicked.dispatch(tab);
        });

        const page = await animationPagePromise;
        const errors = collectErrors(page);
        await page.setViewportSize({ width: 1600, height: 900 });
        const frame = page.frameLocator('#theFrame');
        await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
        return { seedPage, page, frame, errors };
    }

    /** Record restart-capture acks (and audio frames) arriving at the animation window. */
    async function recordAcks(page: Page) {
        await page.evaluate(() => {
            const w = window as unknown as { __acks: Ack[]; __audioFrameCount: number };
            w.__acks = [];
            w.__audioFrameCount = 0;
            chrome.runtime.onMessage.addListener((m: Ack & { action?: string }) => {
                if (m?.action === 'restart-capture-ack') {
                    w.__acks.push({ nonce: m.nonce ?? '', success: m.success ?? false, activeSource: m.activeSource });
                } else if (m?.action === 'update-audio-data') {
                    w.__audioFrameCount++;
                }
            });
        });
    }

    const readAcks = (page: Page) => page.evaluate(() => (window as unknown as { __acks: Ack[] }).__acks);

    async function captureSelect(frame: FrameLocator) {
        return frame.locator('body').evaluate(() => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement | null;
            return select ? { value: select.value, disabled: select.disabled } : null;
        });
    }

    // In this describe because fullscreen goes through the offscreen document, which only the action creates
    test('F and double-click toggle fullscreen through the same path as the panel button', async () => {
        const { seedPage, page, errors } = await openViaAction();
        // document.fullscreenElement flips as soon as fullscreen is granted; the switch ends on the next
        // frame, where fullscreenchange fires. Mouse input sent in between can be dropped before it reaches
        // the page (a double-click there did nothing in ~4% of runs). So wait for that fullscreenchange.
        await page.evaluate(() => {
            const w = window as unknown as { __fullscreenSettled: boolean };
            w.__fullscreenSettled = false;
            document.addEventListener('fullscreenchange', () => {
                w.__fullscreenSettled = document.fullscreenElement !== null;
            });
        });
        /** true/false once the switch has finished, 'switching' before its fullscreenchange */
        const fullscreenState = () =>
            page.evaluate(() => {
                const now = document.fullscreenElement !== null;
                return (window as unknown as { __fullscreenSettled: boolean }).__fullscreenSettled === now
                    ? now
                    : 'switching';
            });
        expect(await fullscreenState()).toBe(false);

        await page.keyboard.press('f');
        await expect.poll(fullscreenState, { timeout: 10_000 }).toBe(true);
        await page.keyboard.press('f');
        await expect.poll(fullscreenState, { timeout: 10_000 }).toBe(false);

        // The first mouse input to this action-opened window can get lost in the test browser: move first
        await page.mouse.move(790, 440);
        await page.mouse.dblclick(800, 450);
        await expect.poll(fullscreenState, { timeout: 10_000 }).toBe(true);
        await page.mouse.dblclick(800, 450);
        await expect.poll(fullscreenState, { timeout: 10_000 }).toBe(false);

        expectNoUnexpectedErrors(errors);
        await page.close();
        await seedPage.close();
    });

    test('F and N on a focused dropdown: no type-ahead jump; N picks a preset, F toggles fullscreen', async () => {
        // A dropdown stays focused after a pick. Its type-ahead must not turn N into NeuralWeb, F into
        // FrostFire or an 'f…' preset.
        const key = 'audio-visualizer-settings-selectedScene';
        const seed = await captureContext.newPage();
        await seed.goto(`chrome-extension://${captureExtensionId}/options.html`);
        await seed.evaluate((k) => localStorage.setItem(k, JSON.stringify('Butterchurn')), key);
        try {
            const { seedPage, page, frame, errors } = await openViaAction();
            const isFullscreen = () => page.evaluate(() => document.fullscreenElement !== null);
            const focusSelect = (label: string) =>
                frame.locator('body').evaluate((_body, l) => {
                    const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
                        (r) => r.querySelector('.property-name')?.textContent?.trim() === l,
                    );
                    const select = row?.querySelector('select') as HTMLSelectElement;
                    select.focus();
                    return document.activeElement === select ? select.value : null;
                }, label);
            const blur = () => frame.locator('body').evaluate(() => (document.activeElement as HTMLElement).blur());
            const toggleFullscreenTwice = async () => {
                await page.keyboard.press('f');
                await expect.poll(isFullscreen, { timeout: 10_000 }).toBe(true);
                await page.keyboard.press('f');
                await expect.poll(isFullscreen, { timeout: 10_000 }).toBe(false);
            };

            // "Select Scene" focused
            expect(await focusSelect('Select Scene')).toBe('Butterchurn');
            const before = await butterchurnPreset(frame);
            await page.keyboard.press('n');
            await expect.poll(() => butterchurnPreset(frame)).not.toBe(before);
            expect(await selectedSceneInUi(frame), 'N is no type-ahead to NeuralWeb').toBe('Butterchurn');
            await toggleFullscreenTwice();
            expect(await selectedSceneInUi(frame)).toBe('Butterchurn');
            await blur();

            // Preset dropdown focused (dat.gui doesn't update a focused dropdown, so read it after blur)
            const shown = await focusSelect('Preset');
            expect(shown).toBeTruthy();
            await page.keyboard.press('n');
            await toggleFullscreenTwice();
            expect(await butterchurnPreset(frame), 'no type-ahead jump in the preset dropdown').toBe(shown);
            await blur();
            await expect.poll(() => butterchurnPreset(frame)).not.toBe(shown);
            expect(await selectedSceneInUi(frame)).toBe('Butterchurn');

            expectNoUnexpectedErrors(errors);
            await page.close();
            await seedPage.close();
        } finally {
            await seed.evaluate((k) => localStorage.removeItem(k), key);
            await seed.close();
        }
    });

    test('Tab→Mic switch through extension action: success ack and mic audio frames flow', async () => {
        const { seedPage, page: animationPage, frame, errors } = await openViaAction();
        await recordAcks(animationPage);
        const countFrames = () =>
            animationPage.evaluate(() => (window as unknown as { __audioFrameCount: number }).__audioFrameCount);
        // The initial scene is built, so the sandbox has sent start-stream (offscreen knows the
        // stream type). Tab capture itself cannot start here: dispatching onClicked does not grant
        // the activeTab invocation getMediaStreamId needs, so no tab frames are expected.
        await frame.locator('canvas').first().waitFor({ state: 'attached' });

        // Flip the dropdown from Tab to Microphone
        const flip = await frame.locator('body').evaluate(() => {
            const rows = Array.from(document.querySelectorAll('.cr'));
            const row = rows.find((r) => r.textContent?.includes('Capture source'));
            const select = (row?.querySelector('select') as HTMLSelectElement | null) ?? null;
            if (!select) return { ok: false, disabledAfter: false };
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, disabledAfter: select.disabled };
        });
        expect(flip.ok).toBe(true);
        // onChange handler synchronously disables the select before dispatching restart
        expect(flip.disabledAfter).toBe(true);

        // Ack must arrive and indicate success
        await expect.poll(async () => (await readAcks(animationPage)).length, { timeout: 15_000 }).toBeGreaterThan(0);
        const acks = await readAcks(animationPage);
        expect(acks.length).toBe(1);
        expect(acks[0].nonce.length).toBeGreaterThan(0);
        expect(acks[0].success).toBe(true);
        expect(acks[0].activeSource).toBe('microphone');

        // Dropdown re-enables once the ack is handled. The 15 s is for the test's reads, not the
        // app: on GPU-less CI one read of the frame takes ~1-1.5 s, while the app re-enables the
        // select within ~250 ms of the ack. A select that never re-enables still fails.
        await expect.poll(async () => (await captureSelect(frame))?.disabled, { timeout: 15000 }).toBe(false);

        // Audio frames must continue flowing on the mic stream after the switch. The fake mic
        // (--use-fake-device-for-media-stream) drives getUserMedia in the offscreen document,
        // and offscreen's capture loop emits update-audio-data on the runtime bus.
        const beforeCount = await countFrames();
        await expect
            .poll(async () => (await countFrames()) - beforeCount, { timeout: 15_000 })
            .toBeGreaterThanOrEqual(10);

        expectNoUnexpectedErrors(errors);
        await animationPage.close();
        await seedPage.close();
    });

    test('a failed tab capture is explained in the window; the notice goes when audio starts', async () => {
        // Fresh offscreen document, as after a browser start. An earlier test's offscreen remembers the
        // mic source and restarts it on the next start-stream, which (correctly) hides the notice.
        const sw0 = await getServiceWorker(captureContext);
        await sw0.evaluate(() => chrome.offscreen.closeDocument().catch(() => {}));
        const { seedPage, page, frame, errors } = await openViaAction();
        // Tab capture fails here (see the Tab→Mic test): what a user sees on a chrome:// page.
        const notice = page.locator('#no-audio-notice');
        await expect(notice).toBeVisible({ timeout: 10_000 });
        await expect(notice).toHaveAttribute('data-problem', 'tab-capture-failed');
        await expect(notice).toContainText("Couldn't capture this tab's audio");
        await expect(notice).toContainText('Click the extension icon on the tab that plays sound.');
        // Small and at the top, not over the middle of the visuals
        const box = await notice.boundingBox();
        expect(box?.y).toBeLessThan(100);
        expect(box?.width).toBeLessThanOrEqual(560);
        if (process.env.NO_AUDIO_NOTICE_SHOT) await page.screenshot({ path: process.env.NO_AUDIO_NOTICE_SHOT });

        // Capture starting (here: switching to the fake mic) removes the notice
        await frame.locator('body').evaluate(() => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await expect(notice).toHaveCount(0, { timeout: 15_000 });

        // A later problem shows again, and the close button dismisses it
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(() =>
            chrome.runtime.sendMessage({ target: 'animation', action: 'audio-problem', problem: 'recovery-failed' }),
        );
        await expect(notice).toHaveAttribute('data-problem', 'recovery-failed');
        await notice.getByRole('button', { name: 'Dismiss' }).click();
        await expect(notice).toHaveCount(0);

        expectNoUnexpectedErrors(errors);
        await page.close();
        await seedPage.close();
    });

    test('capture stops and the window says so when offscreen reports the captured track ended', async () => {
        const sw = await getServiceWorker(captureContext);
        // Let background believe tab capture started (it cannot here, see the Tab→Mic test)
        await sw.evaluate(() => {
            const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
            tc.__orig = tc.getMediaStreamId;
            tc.getMediaStreamId = async () => 'fake-stream-id';
        });
        try {
            const { seedPage, page, errors } = await openViaAction();
            const notice = page.locator('#no-audio-notice');
            await expect(notice).toHaveCount(0);
            // Background stopping the dead capture (streaming=false) shows as a stop-stream message
            await page.evaluate(() => {
                const w = window as unknown as { __stopStreams: number };
                w.__stopStreams = 0;
                chrome.runtime.onMessage.addListener((m: { action?: string }) => {
                    if (m?.action === 'stop-stream') w.__stopStreams++;
                });
            });
            // What offscreen sends when the track ends (tab closed or crashed); the offscreen side
            // is tested in 'offscreen tells background when the captured track ends…'
            await page.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
            await expect(notice).toBeVisible({ timeout: 10_000 });
            await expect(notice).toHaveAttribute('data-problem', 'tab-closed');
            await expect(notice).toContainText('The captured tab was closed or stopped');
            await expect
                .poll(() => page.evaluate(() => (window as unknown as { __stopStreams: number }).__stopStreams))
                .toBe(1);
            expectNoUnexpectedErrors(errors);
            await page.close();
            await seedPage.close();
        } finally {
            await sw.evaluate(() => {
                const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
                if (tc.__orig) tc.getMediaStreamId = tc.__orig;
            });
        }
    });

    test('the window says Microphone / system audio stopped when the mic track ends', async () => {
        const { seedPage, page, frame, errors } = await openViaAction();
        await recordAcks(page);
        await frame.locator('canvas').first().waitFor({ state: 'attached' });
        await frame.locator('body').evaluate(() => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await expect
            .poll(async () => (await readAcks(page)).at(-1)?.activeSource, { timeout: 15_000 })
            .toBe('microphone');
        // Fake-mic frames flow, so offscreen's audio-started (which hides notices) has arrived
        await expect
            .poll(() => page.evaluate(() => (window as unknown as { __audioFrameCount: number }).__audioFrameCount), {
                timeout: 15_000,
            })
            .toBeGreaterThan(0);

        // What offscreen sends when the mic track ends (unplugged, input removed)
        await page.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
        const notice = page.locator('#no-audio-notice');
        await expect(notice).toHaveAttribute('data-problem', 'mic-ended', { timeout: 10_000 });
        await expect(notice).toHaveText(
            "Microphone / system audio stopped. Check that it's connected, then select it again under Capture source.×",
        );
        // The dropdown shows Current tab, so picking Microphone again is a change that restarts it
        await expect.poll(async () => (await captureSelect(frame))?.value, { timeout: 15_000 }).toBe('tab');

        // Nothing is captured on its own: not the mic (offscreen's local retry) and not a tab (background's
        // recovery), even when a scene build sends start-stream, which kicks off offscreen's retries
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(() => {
            const g = globalThis as unknown as { __tabLookups: number; __origQuery?: unknown };
            g.__tabLookups = 0;
            g.__origQuery = chrome.tabs.query;
            const orig = chrome.tabs.query.bind(chrome.tabs);
            (chrome.tabs as unknown as { query: unknown }).query = (...args: Parameters<typeof orig>) => {
                g.__tabLookups++;
                return orig(...args);
            };
        });
        try {
            const framesAfterEnd = await page.evaluate(
                () => (window as unknown as { __audioFrameCount: number }).__audioFrameCount,
            );
            await page.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'offscreen',
                    action: 'start-stream',
                    streamType: 'singleChannel',
                }),
            );
            await page.waitForTimeout(2000);
            expect(await sw.evaluate(() => (globalThis as unknown as { __tabLookups: number }).__tabLookups)).toBe(0);
            const framesNow = await page.evaluate(
                () => (window as unknown as { __audioFrameCount: number }).__audioFrameCount,
            );
            expect(framesNow - framesAfterEnd).toBeLessThanOrEqual(2);
        } finally {
            await sw.evaluate(() => {
                const g = globalThis as unknown as { __origQuery?: unknown };
                if (g.__origQuery) (chrome.tabs as unknown as { query: unknown }).query = g.__origQuery;
            });
        }

        // Picking Microphone starts it again
        const acksBefore = (await readAcks(page)).length;
        await frame.locator('body').evaluate(() => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await expect.poll(async () => (await readAcks(page)).length, { timeout: 15_000 }).toBe(acksBefore + 1);
        expect((await readAcks(page)).at(-1)).toMatchObject({ success: true, activeSource: 'microphone' });
        const framesBeforeRestart = await page.evaluate(
            () => (window as unknown as { __audioFrameCount: number }).__audioFrameCount,
        );
        await expect
            .poll(
                async () =>
                    (await page.evaluate(
                        () => (window as unknown as { __audioFrameCount: number }).__audioFrameCount,
                    )) - framesBeforeRestart,
                { timeout: 15_000 },
            )
            .toBeGreaterThanOrEqual(10);
        // Capture starting removes the notice
        await expect(notice).toHaveCount(0);

        expectNoUnexpectedErrors(errors);
        await page.close();
        await seedPage.close();
    });

    test('after the captured tab closed, scene builds do not keep offscreen retrying until it gives up', async () => {
        const sw = await getServiceWorker(captureContext);
        // Let background believe tab capture started (it cannot here, see the Tab→Mic test)
        await sw.evaluate(() => {
            const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
            tc.__orig = tc.getMediaStreamId;
            tc.getMediaStreamId = async () => 'fake-stream-id';
        });
        try {
            const { seedPage, page, errors } = await openViaAction();
            await page.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
            const notice = page.locator('#no-audio-notice');
            await expect(notice).toHaveAttribute('data-problem', 'tab-closed', { timeout: 10_000 });
            // Offscreen's recovery requests (it sends them to background) from here on
            await page.evaluate(() => {
                const w = window as unknown as { __recoveryRequests: number };
                w.__recoveryRequests = 0;
                chrome.runtime.onMessage.addListener((m: { target?: string; action?: string }) => {
                    if (m?.target === 'background' && m.action === 'initiate-stream') w.__recoveryRequests++;
                });
            });
            const requests = () =>
                page.evaluate(() => (window as unknown as { __recoveryRequests: number }).__recoveryRequests);
            // What the window sends on each scene build (switching scenes)
            const sceneBuild = () =>
                page.evaluate(() =>
                    chrome.runtime.sendMessage({
                        target: 'offscreen',
                        action: 'start-stream',
                        streamType: 'singleChannel',
                    }),
                );

            // The first asks once; background answers that the capture ended on purpose
            await sceneBuild();
            await expect.poll(requests).toBe(1);
            // Later ones must not ask again: from the 6th retry on, offscreen logs "Stream recovery
            // failed" and replaces the notice with "recovery failed"
            for (let i = 0; i < 3; i++) {
                await sceneBuild();
                await page.waitForTimeout(300);
            }
            await page.waitForTimeout(2500);
            expect(await requests()).toBe(1);
            await expect(notice).toHaveAttribute('data-problem', 'tab-closed');
            expectNoUnexpectedErrors(errors);
            await page.close();
            await seedPage.close();
        } finally {
            await sw.evaluate(() => {
                const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
                if (tc.__orig) tc.getMediaStreamId = tc.__orig;
            });
        }
    });

    /** Count offscreen's recovery requests (it sends them to background) on an extension page that
     *  outlives the visualizer. */
    async function recoveryRequestCounter() {
        const probe = await captureContext.newPage();
        await probe.goto(`chrome-extension://${captureExtensionId}/options.html`);
        await probe.evaluate(() => {
            const w = window as unknown as { __recoveryRequests: number };
            w.__recoveryRequests = 0;
            chrome.runtime.onMessage.addListener((m: { target?: string; action?: string }) => {
                if (m?.target === 'background' && m.action === 'initiate-stream') w.__recoveryRequests++;
            });
        });
        return () => probe.evaluate(() => (window as unknown as { __recoveryRequests: number }).__recoveryRequests);
    }

    /** Open the visualizer (on a stubbed stream id) and end its capture. Offscreen then asks once for
     *  a new one and hears "stopped" (see the test above), so it asks no more until background starts
     *  or stops a capture. Returns the count of its asks from the capture end on. */
    async function openAndEndCapture() {
        await stubTabCapture();
        const { seedPage, page, errors } = await openViaAction();
        await page.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
        await expect(page.locator('#no-audio-notice')).toHaveAttribute('data-problem', 'tab-closed', {
            timeout: 10_000,
        });
        const requests = await recoveryRequestCounter();
        const sceneBuild = () =>
            page.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'offscreen',
                    action: 'start-stream',
                    streamType: 'singleChannel',
                }),
            );
        await sceneBuild();
        await expect.poll(requests).toBe(1);
        await sceneBuild();
        await page.waitForTimeout(1000);
        expect(await requests()).toBe(1);
        return { seedPage, page, errors, requests };
    }

    test('after a track end, a click-to-move capture that fails to start makes offscreen ask again', async () => {
        const { page, errors, requests } = await openAndEndCapture();
        const otherPage = await captureContext.newPage();
        await otherPage.goto('about:blank');
        const otherTabId = await tabIdOf(otherPage);

        await clickAction(otherTabId);

        // Offscreen cannot open the stubbed stream id, as when a real one fails: it asks for a new one
        await expect.poll(requests).toBeGreaterThan(1);
        expectNoUnexpectedErrors(errors);
        await page.close();
    });

    test('after a track end, a new window whose capture fails to start makes offscreen ask again', async () => {
        const { page, requests } = await openAndEndCapture();
        await page.close();

        const next = await openViaAction();

        await expect.poll(requests).toBeGreaterThan(1);
        expectNoUnexpectedErrors(next.errors);
    });

    test('a restart-capture arriving while another is in flight is rejected, and the first completes', async () => {
        const { seedPage, page, errors } = await openViaAction();
        await recordAcks(page);

        // A (Tab→Mic) stays in flight while the animation window primes mic permission. B arrives
        // meanwhile and must be rejected without disturbing A. Without background's in-flight guard,
        // B would take over pendingRestartNonce and A would never be acked.
        await page.evaluate(() => {
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'nonce-A',
                source: 'microphone',
            });
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'nonce-B',
                source: 'tab',
            });
        });

        await expect.poll(async () => (await readAcks(page)).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
        const acks = await readAcks(page);
        expect(acks.map((a) => a.nonce)).toEqual(['nonce-B', 'nonce-A']);
        expect(acks[0].success).toBe(false);
        // The rejection waits for A, so it carries the source that really runs
        expect(acks[0].activeSource).toBe('microphone');
        expect(acks[1]).toEqual({ nonce: 'nonce-A', success: true, activeSource: 'microphone' });

        expectNoUnexpectedErrors(errors);
        await page.close();
        await seedPage.close();
    });

    /** Evaluate in the offscreen document. Playwright does not expose it as a page, so go through
     *  CDP: it is a 'background_page' target. */
    async function offscreenEvaluator(page: Page) {
        const cdp = await captureContext.newCDPSession(page);
        const { targetInfos } = await cdp.send('Target.getTargets');
        const offscreen = targetInfos.find((t) => t.url.endsWith('/offscreenWindow.html'));
        if (!offscreen) throw new Error('offscreen document not found');
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: offscreen.targetId, flatten: false });
        let lastId = 0;
        return (expression: string) =>
            new Promise<unknown>((resolve) => {
                const id = ++lastId;
                const onMessage = (e: { sessionId?: string; message: string }) => {
                    const m = JSON.parse(e.message);
                    if (e.sessionId !== sessionId || m.id !== id) return;
                    cdp.off('Target.receivedMessageFromTarget', onMessage);
                    resolve(m.result?.result?.value);
                };
                cdp.on('Target.receivedMessageFromTarget', onMessage);
                cdp.send('Target.sendMessageToTarget', {
                    sessionId,
                    message: JSON.stringify({
                        id,
                        method: 'Runtime.evaluate',
                        params: { expression, returnByValue: true },
                    }),
                });
            });
    }

    /** Let the offscreen document open the fake stream ids, as it opens real ones, and wait until
     *  it captures. Otherwise each failed start makes offscreen ask background to recover, which
     *  captures the picked tab again in the middle of the test. Undone in afterEach. */
    async function openFakeStreamsInOffscreen(page: Page) {
        const offscreen = await offscreenEvaluator(page);
        await offscreen(`(() => {
            window.__realGetUserMedia ??= navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = () => window.__realGetUserMedia({ audio: true });
        })()`);
        restoreOffscreenCapture = () => offscreen('navigator.mediaDevices.getUserMedia = window.__realGetUserMedia');
        await expect.poll(() => offscreen('window.captureIsActive')).toBe(true);
    }

    // Microphone is opt-in per window. A new window must not reopen the mic the previous window
    // used, even when its tab capture fails (chrome:// pages, New Tab, Web Store).
    test('a new window does not inherit Microphone from the previous window', async () => {
        const first = await openViaAction();
        await recordAcks(first.page);
        await first.frame.locator('body').evaluate(() => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await expect.poll(async () => (await readAcks(first.page))[0]?.success, { timeout: 15_000 }).toBe(true);
        const firstFrames = () =>
            first.page.evaluate(() => (window as unknown as { __audioFrameCount: number }).__audioFrameCount);
        await expect.poll(firstFrames, { timeout: 15_000 }).toBeGreaterThanOrEqual(10);

        // Record the offscreen document's getUserMedia calls from here on
        const offscreen = await offscreenEvaluator(first.seedPage);
        await offscreen(`(() => {
            window.__gumCalls = [];
            const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = (c) => {
                window.__gumCalls.push(JSON.stringify(c));
                return original(c);
            };
        })()`);

        await first.page.close();
        // Keep seedPage open until the end: the CDP session above lives on it

        // Second click. Tab capture fails here (see the Tab→Mic test), as it does on chrome:// pages.
        const second = await openViaAction();
        await recordAcks(second.page);
        await second.frame.locator('canvas').first().waitFor({ state: 'attached' });
        // Long enough for offscreen's local retry and its first recovery round trip (500 ms backoff)
        await second.page.waitForTimeout(4000);

        const calls = (await offscreen('window.__gumCalls')) as string[];
        expect(calls.filter((c) => c === JSON.stringify({ audio: true }))).toEqual([]);
        expect(
            await second.page.evaluate(() => (window as unknown as { __audioFrameCount: number }).__audioFrameCount),
        ).toBe(0);
        expect((await captureSelect(second.frame))?.value).toBe('tab');

        await second.page.close();
        await second.seedPage.close();
        await first.seedPage.close();
    });

    test('a restart rejected while a Tab→Mic switch is in flight carries Tab when the mic is denied', async () => {
        const page = await captureContext.newPage();
        const errors = collectErrors(page);
        await page.addInitScript(() => {
            (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = () =>
                Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
        });
        await page.goto(`chrome-extension://${captureExtensionId}/animationWindow.html`);
        await page.frameLocator('#theFrame').locator('.dg.main').first().waitFor({ state: 'attached' });
        await recordAcks(page);

        await page.evaluate(() => {
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'nonce-A',
                source: 'microphone',
            });
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'nonce-B',
                source: 'tab',
            });
        });

        await expect.poll(async () => (await readAcks(page)).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
        // Background set Microphone early for A; B's rejection used to carry it although A fell back to Tab
        expect(await readAcks(page)).toEqual([
            { nonce: 'nonce-B', success: false, activeSource: 'tab' },
            { nonce: 'nonce-A', success: false, activeSource: 'tab' },
        ]);

        const denial = /Microphone permission denied/;
        expectNoUnexpectedErrors(errors, [denial]);
        await page.close();
    });

    test('microphone permission failure emits failure ack and re-enables the dropdown', async () => {
        const page = await captureContext.newPage();
        const errors = collectErrors(page);
        // Force the animation window's getUserMedia to reject — simulates user clicking "Block"
        await page.addInitScript(() => {
            const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            (navigator.mediaDevices as { getUserMedia: typeof navigator.mediaDevices.getUserMedia }).getUserMedia = (
                constraints: MediaStreamConstraints,
            ) => {
                if (constraints?.audio === true) {
                    return Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
                }
                return origGetUserMedia(constraints);
            };
        });
        await page.setViewportSize({ width: 1600, height: 900 });
        await page.goto(`chrome-extension://${captureExtensionId}/animationWindow.html`);
        const frame = page.frameLocator('#theFrame');
        await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
        await recordAcks(page);

        await frame.locator('body').evaluate(() => {
            const rows = Array.from(document.querySelectorAll('.cr'));
            const row = rows.find((r) => r.textContent?.includes('Capture source'));
            const select = (row?.querySelector('select') as HTMLSelectElement | null) ?? null;
            if (!select) throw new Error('capture source select not found');
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });

        await expect.poll(async () => (await readAcks(page)).length, { timeout: 15_000 }).toBeGreaterThan(0);
        expect((await readAcks(page))[0].success).toBe(false);

        // Dropdown must re-enable after the failure ack, back on Tab
        await expect.poll(async () => (await captureSelect(frame))?.disabled, { timeout: 15000 }).toBe(false);
        expect((await captureSelect(frame))?.value).toBe('tab');

        // The mic-prime failure path logs this on purpose (animationWindow/main.js), proving the
        // denial branch ran; nothing else may be logged
        const denial = /Microphone permission denied/;
        expect(errors.some((e) => denial.test(e))).toBe(true);
        expectNoUnexpectedErrors(errors, [denial]);

        await page.close();
    });

    // ---- A second action click (toolbar icon or Ctrl+Q) while the visualizer is open ----

    type StreamMessage = { action: string; streamId?: string; source?: string };

    /** The tab id of `page`, which is brought to the front of the (single) normal window. */
    async function tabIdOf(page: Page): Promise<number> {
        await page.bringToFront();
        const sw = await getServiceWorker(captureContext);
        return sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, windowType: 'normal' });
            if (tab?.id === undefined) throw new Error('no active tab in the normal window');
            return tab.id;
        });
    }

    /** Dispatch the action click for tab `id` `times` times without waiting in between, as a toolbar
     *  click or Ctrl+Q on that tab does. `audible` overrides the tab's audible flag: test pages play
     *  no sound (and CI has no audio device), so a tab "playing music" is simulated this way. */
    async function clickAction(id: number, { times = 1, audible }: { times?: number; audible?: boolean } = {}) {
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(
            async ({ id, times, audible }) => {
                const tab = await chrome.tabs.get(id);
                if (audible !== undefined) tab.audible = audible;
                const clicked = chrome.action.onClicked as unknown as { dispatch: (t: chrome.tabs.Tab) => unknown };
                for (let i = 0; i < times; i++) clicked.dispatch(tab);
            },
            { id, times, audible },
        );
    }

    async function popupWindows(): Promise<{ id: number; focused: boolean }[]> {
        const sw = await getServiceWorker(captureContext);
        return sw.evaluate(async () =>
            (await chrome.windows.getAll({ windowTypes: ['popup'] })).map((w) => ({
                id: w.id as number,
                focused: w.focused,
            })),
        );
    }

    async function focusNormalWindow() {
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(async () => {
            const [normal] = await chrome.windows.getAll({ windowTypes: ['normal'] });
            await chrome.windows.update(normal.id as number, { focused: true });
        });
    }

    /** The real getMediaStreamId always rejects here (the dispatched click has no activeTab grant).
     *  Replace it in the service worker with one that returns `fake-stream-<tabId>`, except for
     *  `realTabIds`, which still get the real call. Every requested tab id is recorded. */
    async function stubTabCapture(realTabIds: number[] = []) {
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate((real) => {
            type Opts = chrome.tabCapture.GetMediaStreamOptions;
            const g = globalThis as unknown as {
                __realGetMediaStreamId?: (o: Opts) => Promise<string>;
                __streamIdRequests: number[];
            };
            const tabCapture = chrome.tabCapture as unknown as { getMediaStreamId: (o: Opts) => Promise<string> };
            g.__realGetMediaStreamId ??= tabCapture.getMediaStreamId;
            const realCall = g.__realGetMediaStreamId;
            g.__streamIdRequests = [];
            tabCapture.getMediaStreamId = async (opts: Opts) => {
                g.__streamIdRequests.push(opts.targetTabId as number);
                if (real.includes(opts.targetTabId as number)) return realCall.call(chrome.tabCapture, opts);
                return `fake-stream-${opts.targetTabId}`;
            };
        }, realTabIds);
    }

    async function restoreTabCapture() {
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(() => {
            const g = globalThis as unknown as { __realGetMediaStreamId?: unknown };
            if (g.__realGetMediaStreamId) {
                (chrome.tabCapture as unknown as { getMediaStreamId: unknown }).getMediaStreamId =
                    g.__realGetMediaStreamId;
            }
        });
    }

    async function streamIdRequests(): Promise<number[]> {
        const sw = await getServiceWorker(captureContext);
        return sw.evaluate(() => (globalThis as unknown as { __streamIdRequests?: number[] }).__streamIdRequests ?? []);
    }

    /** Record the stream messages background sends the offscreen document (the animation window
     *  hears every runtime message). Calling it again starts a fresh record. */
    async function recordStreamMessages(page: Page) {
        await page.evaluate(() => {
            const w = window as unknown as { __streamMessages: StreamMessage[]; __recordingStreams?: boolean };
            w.__streamMessages = [];
            if (w.__recordingStreams) return;
            w.__recordingStreams = true;
            chrome.runtime.onMessage.addListener((m: StreamMessage & { target?: string }) => {
                if (m?.target === 'offscreen' && (m.action === 'initiate-stream' || m.action === 'stop-stream')) {
                    w.__streamMessages.push({ action: m.action, streamId: m.streamId, source: m.source });
                }
            });
        });
    }

    const readStreamMessages = (page: Page) =>
        page.evaluate(() => (window as unknown as { __streamMessages: StreamMessage[] }).__streamMessages);

    test('a second action click while the visualizer is open focuses it instead of opening another window', async () => {
        // The first capture fails here (no activeTab grant), as it does for a click on a chrome:// page
        const { seedPage, page, errors } = await openViaAction();
        const seedTabId = await tabIdOf(seedPage);
        await focusNormalWindow();
        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([false]);

        await clickAction(seedTabId);

        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        // A second window would come up within this time; none may
        await page.waitForTimeout(1500);
        expect(await popupWindows()).toHaveLength(1);
        expect(captureContext.pages().filter((p) => p.url().includes('/animationWindow.html'))).toHaveLength(1);
        expectNoUnexpectedErrors(errors);
    });

    test('a double action click opens one visualizer window', async () => {
        const seedPage = await captureContext.newPage();
        await seedPage.goto('about:blank');
        const seedTabId = await tabIdOf(seedPage);
        // As on any click after the first window of a session: the offscreen document already exists
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(async () => {
            const contexts = await chrome.runtime.getContexts({
                contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
            });
            if (contexts.length === 0) {
                await chrome.offscreen.createDocument({
                    url: 'offscreenWindow.html',
                    reasons: ['USER_MEDIA' as chrome.offscreen.Reason],
                    justification: 'test',
                });
            }
        });
        const animationPagePromise = captureContext.waitForEvent('page', {
            predicate: (p) => p.url().includes('/animationWindow.html'),
            timeout: 10_000,
        });

        await clickAction(seedTabId, { times: 2 });

        const page = await animationPagePromise;
        await page.waitForTimeout(2000);
        expect(await popupWindows()).toHaveLength(1);
    });

    test('when the first capture failed, an action click on another tab captures it in the open window', async () => {
        const { page, errors } = await openViaAction();
        await recordStreamMessages(page);
        await stubTabCapture();
        const otherPage = await captureContext.newPage();
        await otherPage.goto('about:blank');
        const otherTabId = await tabIdOf(otherPage);

        await clickAction(otherTabId);

        await expect
            .poll(() => readStreamMessages(page))
            .toEqual([
                { action: 'stop-stream' },
                { action: 'initiate-stream', streamId: `fake-stream-${otherTabId}`, source: 'tab' },
            ]);
        expect(await streamIdRequests()).toEqual([otherTabId]);
        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        expectNoUnexpectedErrors(errors);
    });

    test('an action click on another tab moves capture there, even if it plays no sound; a click on the captured tab only focuses', async () => {
        await stubTabCapture();
        const { seedPage, page, errors } = await openViaAction();
        await openFakeStreamsInOffscreen(seedPage);
        await recordStreamMessages(page);
        const seedTabId = await tabIdOf(seedPage);
        const silentPage = await captureContext.newPage();
        await silentPage.goto('about:blank');
        const silentTabId = await tabIdOf(silentPage);
        await stubTabCapture();
        await focusNormalWindow();

        // Capturing the seed tab: a click on a silent tab moves the capture there
        await clickAction(silentTabId, { audible: false });
        await expect
            .poll(() => readStreamMessages(page))
            .toEqual([
                { action: 'stop-stream' },
                { action: 'initiate-stream', streamId: `fake-stream-${silentTabId}`, source: 'tab' },
            ]);
        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        expect(await streamIdRequests()).toEqual([silentTabId]);

        // A click on the tab already captured asks for no new stream
        await recordStreamMessages(page);
        await focusNormalWindow();
        await clickAction(silentTabId, { audible: false });
        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        await page.waitForTimeout(1000);
        expect(await streamIdRequests()).toEqual([silentTabId]);
        expect(await readStreamMessages(page)).toEqual([]);

        // A tab playing sound is moved to the same way
        await clickAction(seedTabId, { audible: true });
        await expect
            .poll(() => readStreamMessages(page))
            .toEqual([
                { action: 'stop-stream' },
                { action: 'initiate-stream', streamId: `fake-stream-${seedTabId}`, source: 'tab' },
            ]);
        expect(await popupWindows()).toHaveLength(1);
        expectNoUnexpectedErrors(errors);
    });

    test('after offscreen gave up recovering, an action click on the captured tab captures it again', async () => {
        await stubTabCapture();
        const { seedPage, page, errors } = await openViaAction();
        await openFakeStreamsInOffscreen(seedPage);
        const seedTabId = await tabIdOf(seedPage);
        await stubTabCapture();
        // What offscreen sends when its retries ran out; the notice says to click the extension icon
        // on the tab that plays sound. Sent from another extension page so the window gets it too.
        const probe = await captureContext.newPage();
        await probe.goto(`chrome-extension://${captureExtensionId}/options.html`);
        await probe.evaluate(() =>
            chrome.runtime.sendMessage({ target: 'animation', action: 'audio-problem', problem: 'recovery-failed' }),
        );
        await expect(page.locator('#no-audio-notice')).toHaveAttribute('data-problem', 'recovery-failed');
        await focusNormalWindow();

        await clickAction(seedTabId);

        await expect.poll(() => streamIdRequests()).toEqual([seedTabId]);
        expectNoUnexpectedErrors(errors);
    });

    test('an action click on a page that cannot be captured keeps the running capture and leaves nothing stuck', async () => {
        await stubTabCapture();
        const { seedPage, page, errors } = await openViaAction();
        await openFakeStreamsInOffscreen(seedPage);
        await recordAcks(page);
        await recordStreamMessages(page);
        const seedTabId = await tabIdOf(seedPage);

        // A chrome:// tab gets the real getMediaStreamId, which rejects: nothing may be stopped
        const chromePage = await captureContext.newPage();
        await chromePage.goto('chrome://version');
        const chromeTabId = await tabIdOf(chromePage);
        await stubTabCapture([chromeTabId]);
        await focusNormalWindow();
        await clickAction(chromeTabId);
        await expect.poll(() => streamIdRequests()).toEqual([chromeTabId]);
        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        await page.waitForTimeout(1000);
        expect(await readStreamMessages(page)).toEqual([]);

        // Background still knows the seed tab is captured (tabId and `streaming` kept): clicking it
        // asks for no new stream
        await clickAction(seedTabId);
        await page.waitForTimeout(1000);
        expect(await streamIdRequests()).toEqual([chromeTabId]);
        expect(await readStreamMessages(page)).toEqual([]);

        // restartInFlight was released: a dropdown restart is accepted and re-captures the seed tab
        await page.evaluate(() =>
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'after',
                source: 'tab',
            }),
        );
        await expect.poll(() => readAcks(page)).toEqual([{ nonce: 'after', success: true, activeSource: 'tab' }]);
        await expect
            .poll(() => readStreamMessages(page))
            .toEqual([
                { action: 'stop-stream' },
                { action: 'initiate-stream', streamId: `fake-stream-${seedTabId}`, source: 'tab' },
            ]);

        // And a later click on a capturable tab still moves the capture
        const otherPage = await captureContext.newPage();
        await otherPage.goto('about:blank');
        const otherTabId = await tabIdOf(otherPage);
        await recordStreamMessages(page);
        await clickAction(otherTabId);
        await expect
            .poll(() => readStreamMessages(page))
            .toEqual([
                { action: 'stop-stream' },
                { action: 'initiate-stream', streamId: `fake-stream-${otherTabId}`, source: 'tab' },
            ]);
        expect(await popupWindows()).toHaveLength(1);
        expectNoUnexpectedErrors(errors);
    });

    test('in microphone mode an action click on another tab only focuses the window', async () => {
        const { page, errors } = await openViaAction();
        await recordAcks(page);
        await page.evaluate(() =>
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'to-mic',
                source: 'microphone',
            }),
        );
        await expect
            .poll(() => readAcks(page))
            .toEqual([{ nonce: 'to-mic', success: true, activeSource: 'microphone' }]);
        await stubTabCapture();
        await recordStreamMessages(page);
        const otherPage = await captureContext.newPage();
        await otherPage.goto('about:blank');
        const otherTabId = await tabIdOf(otherPage);
        await focusNormalWindow();

        await clickAction(otherTabId, { audible: true });

        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        await page.waitForTimeout(1000);
        expect(await streamIdRequests()).toEqual([]);
        expect(await readStreamMessages(page)).toEqual([]);
        expectNoUnexpectedErrors(errors);
    });

    test('an action click while a capture-source restart is in flight does not switch capture', async () => {
        await stubTabCapture();
        const { page, errors } = await openViaAction();
        await recordAcks(page);
        // Keep a Tab→Mic restart in flight: the mic permission prime never answers
        await page.evaluate(() => {
            (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = () => new Promise(() => {});
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'pending',
                source: 'microphone',
            });
        });
        // Let the restart's own stop-stream go by before recording
        await page.waitForTimeout(500);
        await recordStreamMessages(page);
        await stubTabCapture();
        const otherPage = await captureContext.newPage();
        await otherPage.goto('about:blank');
        const otherTabId = await tabIdOf(otherPage);

        await clickAction(otherTabId, { audible: true });

        await expect.poll(async () => (await popupWindows()).map((w) => w.focused)).toEqual([true]);
        await page.waitForTimeout(1000);
        expect(await streamIdRequests()).toEqual([]);
        expect(await readStreamMessages(page)).toEqual([]);
        expect(await readAcks(page)).toEqual([]);
        expectNoUnexpectedErrors(errors);
    });

    // In this describe because it needs the offscreen document, which only the extension action creates
    test('Toggle Fullscreen goes through the offscreen document and toggles the animation window', async () => {
        // sandbox → animation window relay → chrome.runtime → offscreen document → chrome.runtime →
        // animation window requestFullscreen(). A real click: fullscreen needs the user activation,
        // which the click in the sandbox iframe gives the animation window too.
        const { seedPage, page, frame, errors } = await openViaAction();
        const isFullscreen = () => page.evaluate(() => document.fullscreenElement !== null);
        const button = guiRow(frame, 'Toggle Fullscreen').locator('.property-name');
        expect(await isFullscreen()).toBe(false);

        await button.click();
        await expect.poll(isFullscreen, { timeout: 10_000 }).toBe(true);

        await button.click();
        await expect.poll(isFullscreen, { timeout: 10_000 }).toBe(false);

        expectNoUnexpectedErrors(errors);
        await page.close();
        await seedPage.close();
    });

    test('a restart sent while a click-to-move capture is in flight gets an ack', async () => {
        const { seedPage, page, errors } = await openViaAction();
        await recordAcks(page);
        const otherPage = await captureContext.newPage();
        await otherPage.goto('about:blank');
        const otherTabId = await tabIdOf(otherPage);
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(() => {
            const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
            tc.__orig = tc.getMediaStreamId;
            tc.getMediaStreamId = async (o: { targetTabId: number }) => {
                await new Promise((r) => setTimeout(r, 1500));
                return `fake-stream-${o.targetTabId}`;
            };
        });
        try {
            await clickAction(otherTabId);
            await page.waitForTimeout(300);
            await page.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'background',
                    action: 'restart-capture',
                    nonce: 'nonce-X',
                    source: 'microphone',
                }),
            );
            await expect
                .poll(async () => (await readAcks(page)).map((a) => a.nonce), { timeout: 10_000 })
                .toContain('nonce-X');
        } finally {
            await sw.evaluate(() => {
                const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
                if (tc.__orig) tc.getMediaStreamId = tc.__orig;
            });
            expectNoUnexpectedErrors(errors, [/./]);
            await otherPage.close();
            await page.close();
            await seedPage.close();
        }
    });

    test('after a track end, a click-to-move capture re-enables offscreen recovery', async () => {
        const sw = await getServiceWorker(captureContext);
        await sw.evaluate(() => {
            const g = globalThis as unknown as { __streamIdRequests: number[] };
            g.__streamIdRequests = [];
            const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
            tc.__orig = tc.getMediaStreamId;
            tc.getMediaStreamId = async (o: { targetTabId: number }) => {
                g.__streamIdRequests.push(o.targetTabId);
                return `fake-stream-${o.targetTabId}`;
            };
        });
        const requests = () =>
            sw.evaluate(() => (globalThis as unknown as { __streamIdRequests: number[] }).__streamIdRequests);
        try {
            const { seedPage, page } = await openViaAction();
            const notice = page.locator('#no-audio-notice');
            await page.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
            await expect(notice).toHaveAttribute('data-problem', 'tab-closed', { timeout: 10_000 });
            const otherPage = await captureContext.newPage();
            await otherPage.goto('about:blank');
            const otherTabId = await tabIdOf(otherPage);
            await recordStreamMessages(page);
            await clickAction(otherTabId);
            // Click-to-move started a capture of the other tab
            await expect
                .poll(async () => (await readStreamMessages(page)).filter((m) => m.action === 'initiate-stream').length)
                .toBeGreaterThan(0);
            const requestsBefore = (await requests()).length;
            // What offscreen sends when that capture fails and it asks background for a new one
            await page.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'background',
                    action: 'initiate-stream',
                    streamId: '',
                    source: 'tab',
                }),
            );
            // Recovery ran: it asks for the tab the click captured
            await expect.poll(async () => (await requests()).slice(requestsBefore)).toContain(otherTabId);
            await otherPage.close();
            await page.close();
            await seedPage.close();
        } finally {
            await sw.evaluate(() => {
                const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
                if (tc.__orig) tc.getMediaStreamId = tc.__orig;
            });
        }
    });

    test('closing the window while its tab capture is still starting does not start it afterwards', async () => {
        const sw = await getServiceWorker(captureContext);
        // Hold the first capture's stream id until the window is closed
        await sw.evaluate(() => {
            const g = globalThis as unknown as { __releaseStreamId: () => void };
            const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
            tc.__orig = tc.getMediaStreamId;
            tc.getMediaStreamId = (o: { targetTabId: number }) =>
                new Promise((resolve) => {
                    g.__releaseStreamId = () => resolve(`fake-stream-${o.targetTabId}`);
                });
        });
        // Recorded on another extension page: the visualizer is closed during the test
        const probe = await captureContext.newPage();
        await probe.goto(`chrome-extension://${captureExtensionId}/options.html`);
        await recordStreamMessages(probe);
        try {
            const { seedPage, page } = await openViaAction();
            await page.close();
            await expect.poll(() => readStreamMessages(probe)).toEqual([{ action: 'stop-stream' }]);
            await sw.evaluate(() => (globalThis as unknown as { __releaseStreamId: () => void }).__releaseStreamId());
            await probe.waitForTimeout(1000);
            // The tab would stay captured with no window
            expect(await readStreamMessages(probe)).toEqual([{ action: 'stop-stream' }]);
            await seedPage.close();
        } finally {
            await sw.evaluate(() => {
                const tc = chrome.tabCapture as unknown as { getMediaStreamId: unknown; __orig?: unknown };
                if (tc.__orig) tc.getMediaStreamId = tc.__orig;
            });
        }
    });

    // ---- Service-worker restarts: Chrome stops an idle worker (~30 s without events, e.g. a failed
    // capture in a hidden window), which loses background's in-memory state ----

    /** Own browser for a test that restarts the service worker: Playwright cannot evaluate in a
     *  restarted worker, which would break later tests. Background errors fail the test as usual. */
    async function launchRestartableBrowser(knownErrors: KnownBackgroundError[] = []) {
        const ctx = await chromium.launchPersistentContext('', {
            headless: false,
            args: [
                `--disable-extensions-except=${EXTENSION_PATH}`,
                `--load-extension=${EXTENSION_PATH}`,
                '--no-first-run',
                '--disable-default-apps',
                '--use-fake-device-for-media-stream',
                '--use-fake-ui-for-media-stream',
                '--autoplay-policy=no-user-gesture-required',
            ],
        });
        await ctx.addInitScript(startOnScene, LIGHT_SCENE);
        const id = (await getServiceWorker(ctx)).url().split('/')[2];
        const watcher = await watchBackgroundErrors(ctx, id, [...CAPTURE_CONTEXT_BACKGROUND_ERRORS, ...knownErrors]);
        // An extension page that outlives the visualizer: wakes the worker, sends what offscreen would
        const probe = await ctx.newPage();
        await probe.goto(`chrome-extension://${id}/options.html`);
        const browserCdp = await (ctx.browser() as NonNullable<ReturnType<typeof ctx.browser>>).newBrowserCDPSession();
        let lastId = 0;

        /** Evaluate `expression` in the first extension target `isTarget` picks (awaited, returned by value). */
        const evaluateIn = async (
            isTarget: (t: { type: string; url: string }) => boolean,
            expression: string,
        ): Promise<unknown> => {
            const { targetInfos } = await browserCdp.send('Target.getTargets');
            const target = targetInfos.find(isTarget);
            if (!target) throw new Error('target not found');
            const { sessionId } = await browserCdp.send('Target.attachToTarget', {
                targetId: target.targetId,
                flatten: false,
            });
            const msgId = ++lastId;
            const reply = new Promise<string>((resolve) => {
                const onMessage = (e: { sessionId?: string; message: string }) => {
                    // Only the reply: Chrome also sends events (Inspector.workerScriptLoaded) on attach
                    if (e.sessionId !== sessionId || JSON.parse(e.message).id !== msgId) return;
                    browserCdp.off('Target.receivedMessageFromTarget', onMessage);
                    resolve(e.message);
                };
                browserCdp.on('Target.receivedMessageFromTarget', onMessage);
            });
            await browserCdp.send('Target.sendMessageToTarget', {
                sessionId,
                message: JSON.stringify({
                    id: msgId,
                    method: 'Runtime.evaluate',
                    params: { expression, awaitPromise: true, returnByValue: true },
                }),
            });
            const message = JSON.parse(await reply);
            await browserCdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
            if (message.error || message.result?.exceptionDetails) throw new Error(JSON.stringify(message));
            return message.result?.result?.value;
        };
        /** Evaluate in the running service worker. */
        const inWorker = (expression: string) =>
            evaluateIn((t) => t.type === 'service_worker' && t.url.includes(id), expression);

        /** Stop the worker as Chrome does when it idles out; `wake` starts a new one with a message. */
        const restartWorker = async ({ wake = true } = {}) => {
            const cdp = await ctx.newCDPSession(probe);
            const statuses: string[] = [];
            cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
                for (const v of versions) {
                    if (v.scriptURL.startsWith(`chrome-extension://${id}/`)) statuses.push(v.runningStatus);
                }
            });
            await cdp.send('ServiceWorker.enable');
            await cdp.send('ServiceWorker.stopAllWorkers');
            await expect.poll(() => statuses.includes('stopped'), { timeout: 10_000 }).toBe(true);
            await cdp.detach();
            if (wake) await probe.evaluate(() => chrome.runtime.sendMessage({ target: 'wake-up' }).catch(() => {}));
        };

        const tabIdOf = async (page: Page): Promise<number> => {
            await page.bringToFront();
            return probe.evaluate(
                async () => (await chrome.tabs.query({ active: true, windowType: 'normal' }))[0].id as number,
            );
        };

        /** The action click for `tabId`, as a toolbar click or Ctrl+Q on that tab. */
        const clickAction = (tabId: number) =>
            inWorker(`(async () => { chrome.action.onClicked.dispatch(await chrome.tabs.get(${tabId})); })()`);

        /** Open the visualizer with a click on a fresh tab. Its tab capture fails here (no activeTab grant). */
        const openVisualizer = async () => {
            const seedPage = await ctx.newPage();
            await seedPage.goto('about:blank');
            const seedTabId = await tabIdOf(seedPage);
            const opened = ctx.waitForEvent('page', {
                predicate: (p) => p.url().includes('/animationWindow.html'),
                timeout: 10_000,
            });
            await clickAction(seedTabId);
            const page = await opened;
            const frame = page.frameLocator('#theFrame');
            await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
            return { seedPage, seedTabId, page, frame };
        };

        /** From here on, record the tab ids the worker asks stream ids for. With `open`, each gets a
         *  stream id and offscreen opens it (from the fake device), as real ones open; otherwise none
         *  is answered. Also reports `audibleTabId` (if given) as the one audible tab. */
        const recordStreamIdRequests = async ({
            audibleTabId,
            open = false,
        }: {
            audibleTabId?: number;
            open?: boolean;
        } = {}) => {
            if (open) {
                await evaluateIn(
                    (t) => t.url === `chrome-extension://${id}/offscreenWindow.html`,
                    `(() => {
                        const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
                        navigator.mediaDevices.getUserMedia = () => real({ audio: true });
                    })()`,
                );
            }
            await inWorker(`(() => {
                globalThis.__streamIdRequests = [];
                chrome.tabCapture.getMediaStreamId = (o) => {
                    globalThis.__streamIdRequests.push(o.targetTabId);
                    return ${open} ? Promise.resolve('fake-stream-' + o.targetTabId) : new Promise(() => {});
                };
                const query = chrome.tabs.query.bind(chrome.tabs);
                if (${audibleTabId ?? 'undefined'} !== undefined) {
                    chrome.tabs.query = async (q) => (q.audible ? [await chrome.tabs.get(${audibleTabId})] : query(q));
                }
            })()`);
        };
        const streamIdRequests = async () =>
            JSON.parse((await inWorker('JSON.stringify(globalThis.__streamIdRequests)')) as string) as number[];

        const popups = async () =>
            probe.evaluate(async () =>
                (await chrome.windows.getAll({ windowTypes: ['popup'] })).map((w) => w.id as number),
            );

        const close = async () => {
            await watcher.dispose();
            await ctx.close();
        };
        return {
            ctx,
            probe,
            inWorker,
            restartWorker,
            tabIdOf,
            clickAction,
            openVisualizer,
            recordStreamIdRequests,
            streamIdRequests,
            popups,
            close,
        };
    }

    /** Pick `source` in the Capture source dropdown of `frame`, as a user does. */
    async function pickCaptureSource(frame: FrameLocator, source: 'tab' | 'microphone') {
        await frame.locator('body').evaluate((_body, value) => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }, source);
    }

    test('after a service-worker restart, closing the visualizer closes its pop-out and the next window can switch source', async () => {
        const b = await launchRestartableBrowser();
        try {
            const { page } = await b.openVisualizer();
            const opened = b.ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/settingsWindow.html') });
            await page.evaluate(() =>
                chrome.runtime.sendMessage({ target: 'background', action: 'open-settings-window' }),
            );
            const popOut = await opened;
            // As in a hidden window: its FPS reports would wake the worker before the close does
            await page.evaluate(() => {
                chrome.runtime.sendMessage = (() => Promise.resolve()) as unknown as typeof chrome.runtime.sendMessage;
            });
            await b.restartWorker({ wake: false });

            // The close wakes the new worker, which has lost both window ids
            await page.close();

            // A source change from the pop-out (sent by hand: it may be closed by now) waits for a
            // visualizer to prime the mic; none is left
            await b.probe.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'background',
                    action: 'restart-capture',
                    nonce: 'orphan',
                    source: 'microphone',
                }),
            );
            // It must not block source changes in the next window
            const next = await b.openVisualizer();
            await recordAcks(next.page);
            await pickCaptureSource(next.frame, 'microphone');
            await expect
                .poll(async () => (await readAcks(next.page)).at(-1), { timeout: 15_000 })
                .toMatchObject({ success: true, activeSource: 'microphone' });
            // The pop-out closed with its visualizer
            expect(popOut.isClosed()).toBe(true);
        } finally {
            await b.close();
        }
    });

    test('after a service-worker restart, closing the pop-out brings the embedded panel back', async () => {
        const b = await launchRestartableBrowser();
        try {
            const { page, frame } = await b.openVisualizer();
            const opened = b.ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/settingsWindow.html') });
            await page.evaluate(() =>
                chrome.runtime.sendMessage({ target: 'background', action: 'open-settings-window' }),
            );
            const popOut = await opened;
            await expect(frame.locator('.dg.main')).toHaveCount(0);
            // Let offscreen's recovery asks for the failed first capture settle, so none wakes the worker
            await page.waitForTimeout(2000);
            // As in a hidden window: its FPS reports would wake the worker before the close does
            await page.evaluate(() => {
                chrome.runtime.sendMessage = (() => Promise.resolve()) as unknown as typeof chrome.runtime.sendMessage;
            });
            await b.restartWorker({ wake: false });

            // The close wakes the new worker, which must still know the pop-out's window
            await popOut.close();

            await expect(frame.locator('.dg.main')).toHaveCount(1, { timeout: 10_000 });
        } finally {
            await b.close();
        }
    });

    // The notices say "click the extension icon on the tab that plays sound"; that must still work
    // once the worker has restarted (the window hidden, nothing flowing).
    test('after a service-worker restart, a click on another tab captures it when the first capture failed', async () => {
        const b = await launchRestartableBrowser();
        try {
            const { page } = await b.openVisualizer();
            await expect(page.locator('#no-audio-notice')).toHaveAttribute('data-problem', 'tab-capture-failed');
            const music = await b.ctx.newPage();
            await music.goto('about:blank');
            const musicTabId = await b.tabIdOf(music);
            await b.restartWorker();
            await b.recordStreamIdRequests({ open: true });

            await b.clickAction(musicTabId);

            await expect.poll(b.streamIdRequests).toEqual([musicTabId]);
            // And nothing asks for the seed tab later
            await music.waitForTimeout(1500);
            expect(await b.streamIdRequests()).toEqual([musicTabId]);
        } finally {
            await b.close();
        }
    });

    test('after a service-worker restart, a click on another tab captures it after the captured tab was closed', async () => {
        const b = await launchRestartableBrowser();
        try {
            // A tab capture that starts (the fake stream id cannot really capture) and then ends
            await b.inWorker(`(() => {
                chrome.tabCapture.getMediaStreamId = async (o) => 'fake-stream-' + o.targetTabId;
            })()`);
            const { page } = await b.openVisualizer();
            await b.probe.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
            await expect(page.locator('#no-audio-notice')).toHaveAttribute('data-problem', 'tab-closed');
            const music = await b.ctx.newPage();
            await music.goto('about:blank');
            const musicTabId = await b.tabIdOf(music);
            await b.restartWorker();
            await b.recordStreamIdRequests({ open: true });

            await b.clickAction(musicTabId);

            await expect.poll(b.streamIdRequests).toEqual([musicTabId]);
            // And nothing asks for the seed tab later
            await music.waitForTimeout(1500);
            expect(await b.streamIdRequests()).toEqual([musicTabId]);
        } finally {
            await b.close();
        }
    });

    test('after a failed Microphone → Tab switch and a service-worker restart, a click on another tab captures it', async () => {
        const b = await launchRestartableBrowser([
            {
                pattern: /Failed to restart capture: Error: Extension has not been invoked for the current page/,
                why: 'the switch back to Tab fails on purpose: the seed tab has no activeTab grant here',
            },
        ]);
        try {
            const { page, frame } = await b.openVisualizer();
            await recordAcks(page);
            await pickCaptureSource(frame, 'microphone');
            await expect
                .poll(async () => (await readAcks(page)).at(-1), { timeout: 15_000 })
                .toMatchObject({ success: true, activeSource: 'microphone' });
            // Microphone → Tab fails: the seed tab's stream id is refused
            await expect.poll(async () => (await captureSelect(frame))?.disabled, { timeout: 15_000 }).toBe(false);
            await pickCaptureSource(frame, 'tab');
            await expect
                .poll(async () => (await readAcks(page)).at(-1), { timeout: 15_000 })
                .toMatchObject({ success: false, activeSource: 'tab' });
            const music = await b.ctx.newPage();
            await music.goto('about:blank');
            const musicTabId = await b.tabIdOf(music);
            await b.restartWorker();
            await b.recordStreamIdRequests({ open: true });

            // Tab mode with nothing captured: the click captures the music tab (it only focuses in
            // Microphone mode)
            await b.clickAction(musicTabId);

            await expect.poll(b.streamIdRequests).toEqual([musicTabId]);
        } finally {
            await b.close();
        }
    });

    test('after a service-worker restart, switching the capture source before any click keeps audio', async () => {
        const b = await launchRestartableBrowser();
        try {
            const { seedTabId, page, frame } = await b.openVisualizer();
            await recordAcks(page);
            await b.restartWorker();

            // Tab → Microphone: the mic starts and its audio reaches the window
            await pickCaptureSource(frame, 'microphone');
            await expect
                .poll(async () => (await readAcks(page)).at(-1), { timeout: 15_000 })
                .toMatchObject({ success: true, activeSource: 'microphone' });
            const frames = () =>
                page.evaluate(() => (window as unknown as { __audioFrameCount: number }).__audioFrameCount);
            await expect.poll(frames, { timeout: 15_000 }).toBeGreaterThanOrEqual(10);

            // Microphone → Tab: back to the tab the window was opened for
            await expect.poll(async () => (await captureSelect(frame))?.disabled, { timeout: 15_000 }).toBe(false);
            await b.inWorker(`(() => {
                globalThis.__streamIdRequests = [];
                chrome.tabCapture.getMediaStreamId = async (o) => {
                    globalThis.__streamIdRequests.push(o.targetTabId);
                    return 'fake-stream-' + o.targetTabId;
                };
            })()`);
            await pickCaptureSource(frame, 'tab');
            await expect
                .poll(async () => (await readAcks(page)).at(-1), { timeout: 15_000 })
                .toMatchObject({ success: true, activeSource: 'tab' });
            expect((await b.streamIdRequests())[0]).toBe(seedTabId);
        } finally {
            await b.close();
        }
    });

    test('after a service-worker restart, recovery captures the tab the user picked, not another audible tab', async () => {
        const b = await launchRestartableBrowser();
        try {
            const { seedTabId, page } = await b.openVisualizer();
            const other = await b.ctx.newPage();
            await other.goto('about:blank');
            const otherTabId = await b.tabIdOf(other);
            const visualizerTabId = await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id as number);
            await b.restartWorker();
            await b.recordStreamIdRequests({ audibleTabId: otherTabId });
            // Ctrl+Q in the visualizer only focuses it (a worker that lost the window adopts it here)
            await b.clickAction(visualizerTabId);

            // What offscreen sends when its capture failed and it asks for a new one
            await b.probe.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'background',
                    action: 'initiate-stream',
                    streamId: '',
                    source: 'tab',
                }),
            );

            // Offscreen may also send its own retry: every request must be for the picked tab
            await expect.poll(async () => [...new Set(await b.streamIdRequests())]).toEqual([seedTabId]);
        } finally {
            await b.close();
        }
    });

    test('after the mic stopped and a service-worker restart, recovery does not capture a tab', async () => {
        const b = await launchRestartableBrowser();
        try {
            const { page, frame } = await b.openVisualizer();
            await recordAcks(page);
            await pickCaptureSource(frame, 'microphone');
            await expect
                .poll(async () => (await readAcks(page)).at(-1)?.activeSource, { timeout: 15_000 })
                .toBe('microphone');
            // Mic frames flow, so offscreen's audio-started (which hides notices) has arrived
            await expect
                .poll(() => page.evaluate(() => (window as unknown as { __audioFrameCount: number }).__audioFrameCount))
                .toBeGreaterThan(0);
            // The mic track ends (unplugged): background stops capture and must not start one on its own
            await b.probe.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
            await expect(page.locator('#no-audio-notice')).toHaveAttribute('data-problem', 'mic-ended');
            const other = await b.ctx.newPage();
            await other.goto('about:blank');
            const otherTabId = await b.tabIdOf(other);
            const visualizerTabId = await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id as number);
            await b.restartWorker();
            await b.recordStreamIdRequests({ audibleTabId: otherTabId });
            // Ctrl+Q in the visualizer only focuses it (a worker that lost the window adopts it here)
            await b.clickAction(visualizerTabId);

            // What offscreen sends on every scene build while nothing is captured
            await b.probe.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'background',
                    action: 'initiate-stream',
                    streamId: '',
                    source: 'tab',
                }),
            );
            await page.waitForTimeout(1500);

            expect(await b.streamIdRequests()).toEqual([]);
        } finally {
            await b.close();
        }
    });

    test('after the captured tab closed, offscreen retry that wakes a stopped worker still hears "stopped"', async () => {
        const b = await launchRestartableBrowser();
        try {
            // A tab capture that starts (the fake stream id cannot really capture) and then ends
            await b.inWorker(`(() => {
                chrome.tabCapture.getMediaStreamId = async (o) => 'fake-stream-' + o.targetTabId;
            })()`);
            const { page } = await b.openVisualizer();
            await b.probe.evaluate(() => chrome.runtime.sendMessage({ target: 'background', action: 'capture-ended' }));
            await expect(page.locator('#no-audio-notice')).toHaveAttribute('data-problem', 'tab-closed');
            // As in a hidden window: its FPS reports would wake the worker first
            await page.evaluate(() => {
                chrome.runtime.sendMessage = (() => Promise.resolve()) as unknown as typeof chrome.runtime.sendMessage;
            });
            await b.restartWorker({ wake: false });

            // What offscreen sends on a scene build while nothing is captured; it wakes the worker
            const reply = await b.probe.evaluate(() =>
                chrome.runtime.sendMessage({
                    target: 'background',
                    action: 'initiate-stream',
                    streamId: '',
                    source: 'tab',
                }),
            );

            // Without the answer offscreen asks again on the next scene build
            expect(reply).toEqual({ stopped: true });
        } finally {
            await b.close();
        }
    });

    // Last in this block: it restarts the shared context's service worker.
    test('closing the window after a service-worker restart stops capture', async () => {
        const { seedPage, page, frame } = await openViaAction();
        await recordAcks(page);
        await frame.locator('body').evaluate(() => {
            const row = Array.from(document.querySelectorAll('.cr')).find((r) =>
                r.textContent?.includes('Capture source'),
            );
            const select = row?.querySelector('select') as HTMLSelectElement;
            select.value = 'microphone';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await expect.poll(async () => (await readAcks(page))[0]?.success, { timeout: 15_000 }).toBe(true);

        // Counted on an extension page: Playwright loses its handle on a restarted service worker.
        const probe = await captureContext.newPage();
        await probe.goto(`chrome-extension://${captureExtensionId}/options.html`);
        const audioFramesPerSecond = () =>
            probe.evaluate(async () => {
                let n = 0;
                const count = (m: { action?: string }) => {
                    if (m?.action === 'update-audio-data') n++;
                };
                chrome.runtime.onMessage.addListener(count);
                await new Promise((r) => setTimeout(r, 1000));
                chrome.runtime.onMessage.removeListener(count);
                return n;
            });
        expect(await audioFramesPerSecond()).toBeGreaterThan(10);

        // Stop the worker as Chrome may under memory pressure: its in-memory state (window id,
        // streaming flag) is gone when an event wakes it again.
        const cdp = await captureContext.newCDPSession(probe);
        const statuses: string[] = [];
        cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
            for (const v of versions) {
                if (v.scriptURL.startsWith(`chrome-extension://${captureExtensionId}/`)) statuses.push(v.runningStatus);
            }
        });
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
        await expect.poll(() => statuses.includes('stopped'), { timeout: 10_000 }).toBe(true);
        await cdp.detach();
        // Capture keeps running through the restart
        expect(await audioFramesPerSecond()).toBeGreaterThan(10);

        await page.close();
        await expect.poll(audioFramesPerSecond, { timeout: 10_000 }).toBe(0);
        await seedPage.close();
        await probe.close();
    });
});

// The service worker keeps its state in memory. If Chrome stops it (idle for 30 s, e.g. a failed
// capture in a minimized window), the visualizer window stays open; a click must still find it.
test('after a service worker restart, an action click focuses the open visualizer instead of opening another, and closing it still cleans up', async () => {
    // Own browser: Playwright cannot evaluate in a restarted worker, which would break later tests
    const ctx = await chromium.launchPersistentContext('', {
        headless: false,
        args: [
            `--disable-extensions-except=${EXTENSION_PATH}`,
            `--load-extension=${EXTENSION_PATH}`,
            '--no-first-run',
            '--disable-default-apps',
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
        ],
    });
    try {
        await ctx.addInitScript(startOnScene, LIGHT_SCENE);
        const sw = await getServiceWorker(ctx);
        const id = sw.url().split('/')[2];
        const seedPage = await ctx.newPage();
        await seedPage.goto('about:blank');
        await seedPage.bringToFront();

        const clickActiveTab = `(async () => {
            const [tab] = await chrome.tabs.query({ active: true, windowType: 'normal' });
            chrome.action.onClicked.dispatch(tab);
        })()`;
        const animationPage = ctx.waitForEvent('page', {
            predicate: (p) => p.url().includes('/animationWindow.html'),
            timeout: 10_000,
        });
        await sw.evaluate(clickActiveTab);
        const visualizer = await animationPage;
        await visualizer.frameLocator('#theFrame').locator('.dg.main').first().waitFor({ state: 'attached' });
        const visualizerWindowId = await visualizer.evaluate(async () => (await chrome.windows.getCurrent()).id);
        // Open the settings pop-out too
        const settingsPage = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/settingsWindow.html') });
        await visualizer.evaluate(() =>
            chrome.runtime.sendMessage({ target: 'background', action: 'open-settings-window' }),
        );
        await settingsPage;
        // Switch to the microphone: a running mic capture leaves no trace the new worker can find
        await visualizer.evaluate(
            () =>
                new Promise<void>((resolve, reject) => {
                    chrome.runtime.onMessage.addListener(
                        (m: { action?: string; nonce?: string; success?: boolean; activeSource?: string }) => {
                            if (m?.action !== 'restart-capture-ack' || m.nonce !== 'to-mic') return;
                            if (m.success && m.activeSource === 'microphone') resolve();
                            else reject(new Error(`mic switch failed: ${JSON.stringify(m)}`));
                        },
                    );
                    chrome.runtime.sendMessage({
                        target: 'background',
                        action: 'restart-capture',
                        nonce: 'to-mic',
                        source: 'microphone',
                    });
                }),
        );
        // Let the offscreen mic capture settle first: a retry it sends after the restart would tell the
        // new worker the source
        await visualizer.waitForTimeout(3000);

        // Stop the worker, then wake it with a message from an extension page
        const cdp = await ctx.newCDPSession(seedPage);
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
        const options = await ctx.newPage();
        await options.goto(`chrome-extension://${id}/options.html`);
        await options.evaluate(() => {
            // Also record stop-stream messages from the new worker
            const w = window as unknown as { __stops: number };
            w.__stops = 0;
            chrome.runtime.onMessage.addListener((m: { target?: string; action?: string }) => {
                if (m?.target === 'offscreen' && m.action === 'stop-stream') w.__stops++;
            });
            return chrome.runtime.sendMessage({ target: 'wake-up' }).catch(() => {});
        });
        await seedPage.bringToFront();

        // Evaluate in the new worker through the browser's CDP target messaging
        const browserCdp = await (ctx.browser() as NonNullable<ReturnType<typeof ctx.browser>>).newBrowserCDPSession();
        const evalInWorker = async (expression: string) => {
            const { targetInfos } = await browserCdp.send('Target.getTargets');
            const target = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(id));
            if (!target) throw new Error('service worker target not found');
            const { sessionId } = await browserCdp.send('Target.attachToTarget', {
                targetId: target.targetId,
                flatten: false,
            });
            const reply = new Promise<string>((resolve) => {
                browserCdp.on('Target.receivedMessageFromTarget', (e) => {
                    // Only the reply: Chrome 159 also sends events (Inspector.workerScriptLoaded) on attach
                    if (e.sessionId === sessionId && JSON.parse(e.message).id === 1) resolve(e.message);
                });
            });
            await browserCdp.send('Target.sendMessageToTarget', {
                sessionId,
                message: JSON.stringify({
                    id: 1,
                    method: 'Runtime.evaluate',
                    params: { expression, awaitPromise: true, returnByValue: true },
                }),
            });
            const message = JSON.parse(await reply);
            if (message.error || message.result?.exceptionDetails) throw new Error(JSON.stringify(message));
            return message.result?.result?.value;
        };
        const popups = async () =>
            JSON.parse(
                await evalInWorker(`(async () => JSON.stringify(
                    (await chrome.windows.getAll({ windowTypes: ['popup'] })).map((w) => ({ id: w.id, focused: w.focused }))))()`),
            ) as { id: number; focused: boolean }[];
        const visualizerFocused = async () => (await popups()).find((w) => w.id === visualizerWindowId)?.focused;
        // The new worker has lost animationWindowId; record any capture attempt it makes
        await evalInWorker(`(async () => {
            globalThis.__streamIdRequests = [];
            chrome.tabCapture.getMediaStreamId = async (o) => {
                globalThis.__streamIdRequests.push(o.targetTabId);
                return 'fake-stream';
            };
            const [normal] = await chrome.windows.getAll({ windowTypes: ['normal'] });
            await chrome.windows.update(normal.id, { focused: true });
        })()`);
        await expect.poll(visualizerFocused).toBe(false);

        await evalInWorker(clickActiveTab);

        await expect.poll(visualizerFocused).toBe(true);
        await seedPage.waitForTimeout(1500);
        expect(await popups()).toHaveLength(2); // visualizer + settings, no new window
        // No tab capture is found (it is the microphone), so this click must not start one
        expect(await evalInWorker('JSON.stringify(globalThis.__streamIdRequests)')).toBe('[]');

        // Nor may a later click: the window is adopted now, but the source is still unknown. It
        // would stop the microphone and capture the tab while the dropdown still says Microphone
        await evalInWorker(`(async () => {
            const [normal] = await chrome.windows.getAll({ windowTypes: ['normal'] });
            await chrome.windows.update(normal.id, { focused: true });
        })()`);
        await expect.poll(visualizerFocused).toBe(false);
        await evalInWorker(clickActiveTab);
        await expect.poll(visualizerFocused).toBe(true);
        await seedPage.waitForTimeout(1500);
        expect(await evalInWorker('JSON.stringify(globalThis.__streamIdRequests)')).toBe('[]');
        expect(await options.evaluate(() => (window as unknown as { __stops: number }).__stops)).toBe(0);

        // Closing the adopted visualizer closes the adopted pop-out and stops the capture
        await evalInWorker(`chrome.windows.remove(${visualizerWindowId})`);
        await expect.poll(async () => (await popups()).length).toBe(0);
        await expect
            .poll(() => options.evaluate(() => (window as unknown as { __stops: number }).__stops))
            .toBeGreaterThan(0);
    } finally {
        await ctx.close();
    }
});

test('offscreen tells background when the captured track ends, but not when it stops the track itself', async () => {
    const page = await context.newPage();
    // A real audio track without devices; kept on window so the test can end it
    await page.addInitScript(() => {
        (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = async () => {
            const stream = new AudioContext().createMediaStreamDestination().stream;
            (window as unknown as { __stream: MediaStream }).__stream = stream;
            return stream;
        };
    });
    await page.goto(`chrome-extension://${extensionId}/offscreenWindow.html`);
    const sw = await getServiceWorker();
    await sw.evaluate(() => {
        const g = globalThis as unknown as { __captureEnded: number };
        g.__captureEnded = 0;
        chrome.runtime.onMessage.addListener((m: { target?: string; action?: string }) => {
            if (m?.target === 'background' && m?.action === 'capture-ended') g.__captureEnded++;
        });
    });
    const endedCount = () => sw.evaluate(() => (globalThis as unknown as { __captureEnded: number }).__captureEnded);
    const startMic = async () => {
        await page.evaluate(() => {
            (window as unknown as { __stream?: MediaStream }).__stream = undefined;
        });
        await sw.evaluate(() =>
            chrome.runtime.sendMessage({
                target: 'offscreen',
                action: 'initiate-stream',
                streamId: '',
                source: 'microphone',
            }),
        );
        await expect
            .poll(() => page.evaluate(() => !!(window as unknown as { __stream?: MediaStream }).__stream))
            .toBe(true);
        await expect
            .poll(() => page.evaluate(() => (window as unknown as { captureIsActive?: boolean }).captureIsActive))
            .toBe(true);
    };

    // Our own stop (stop-stream) is not an end of the source
    await startMic();
    await sw.evaluate(() => chrome.runtime.sendMessage({ target: 'offscreen', action: 'stop-stream' }));
    await page.waitForTimeout(500);
    expect(await endedCount()).toBe(0);

    // The source going away (tab closed, mic unplugged) fires 'ended' on the track
    await startMic();
    await page.evaluate(() => {
        const track = (window as unknown as { __stream: MediaStream }).__stream.getAudioTracks()[0];
        track.dispatchEvent(new Event('ended'));
    });
    await expect.poll(endedCount).toBe(1);
    await page.close();
});

// Regression coverage for #19: initiateStream() must release MediaStream tracks and close
// any created AudioContext if setup throws after getUserMedia().
test.describe('offscreen initiateStream cleanup on failure', () => {
    async function runOffscreenFailureScenario(
        failureMode: 'constructor-throws' | 'setup-throws' | 'close-rejects',
    ): Promise<{ events: string[]; captureIsActive: boolean | undefined; recoverySent: boolean }> {
        const page = await context.newPage();
        try {
            await page.addInitScript((mode: string) => {
                const events: string[] = [];
                (window as unknown as { __events: string[] }).__events = events;

                const origSetTimeout = window.setTimeout.bind(window);
                window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
                    events.push('recovery.scheduled');
                    return origSetTimeout(handler, timeout, ...args);
                }) as typeof window.setTimeout;

                const fakeStream = {
                    getTracks: () => [
                        {
                            stop: () => {
                                events.push('track.stop');
                            },
                        },
                        {
                            stop: () => {
                                events.push('track.stop');
                            },
                        },
                    ],
                } as unknown as MediaStream;

                (navigator.mediaDevices as { getUserMedia: typeof navigator.mediaDevices.getUserMedia }).getUserMedia =
                    async () => {
                        events.push('getUserMedia');
                        return fakeStream;
                    };

                class FailingAudioContext {
                    constructor() {
                        events.push('audioContext.construct');
                        if (mode === 'constructor-throws') {
                            throw new Error('Synthetic AudioContext constructor failure');
                        }
                    }

                    createMediaStreamSource(): MediaStreamAudioSourceNode {
                        events.push('audioContext.createMediaStreamSource');
                        throw new Error('Synthetic createMediaStreamSource failure');
                    }

                    close(): Promise<void> {
                        events.push('audioContext.close.start');
                        return new Promise<void>((resolve, reject) => {
                            origSetTimeout(() => {
                                events.push('audioContext.close.end');
                                if (mode === 'close-rejects') {
                                    reject(new Error('Synthetic AudioContext close failure'));
                                } else {
                                    resolve();
                                }
                            }, 50);
                        });
                    }
                }

                (window as unknown as { AudioContext: unknown }).AudioContext = FailingAudioContext;
            }, failureMode);

            await page.goto(`chrome-extension://${extensionId}/offscreenWindow.html`);
            await page.waitForLoadState('load');

            let sw = context.serviceWorkers()[0];
            if (!sw) {
                sw = await context.waitForEvent('serviceworker');
            }

            const recoveryPromise = sw.evaluate(() => {
                return new Promise<boolean>((resolve) => {
                    const timeout = setTimeout(() => {
                        chrome.runtime.onMessage.removeListener(listener);
                        resolve(false);
                    }, 3000);
                    function listener(msg: { target?: string; action?: string; source?: string }) {
                        if (
                            msg?.target === 'background' &&
                            msg?.action === 'initiate-stream' &&
                            msg?.source === 'tab'
                        ) {
                            clearTimeout(timeout);
                            chrome.runtime.onMessage.removeListener(listener);
                            resolve(true);
                        }
                    }
                    chrome.runtime.onMessage.addListener(listener);
                });
            });

            await sw.evaluate(() => {
                chrome.runtime.sendMessage({
                    target: 'offscreen',
                    action: 'initiate-stream',
                    streamId: 'fake-tab-stream-id',
                    source: 'tab',
                });
            });

            const recoverySent = await recoveryPromise;
            const result = await page.evaluate(() => ({
                events: (window as unknown as { __events: string[] }).__events,
                captureIsActive: (window as unknown as { captureIsActive?: boolean }).captureIsActive,
            }));

            return { ...result, recoverySent };
        } finally {
            await page.close();
        }
    }

    test('stops captured stream tracks before scheduling recovery when new AudioContext() throws', async () => {
        const { events, captureIsActive, recoverySent } = await runOffscreenFailureScenario('constructor-throws');

        expect(captureIsActive).not.toBe(true);
        expect(recoverySent).toBe(true);
        expect(events.filter((e) => e === 'track.stop')).toHaveLength(2);
        expect(events.indexOf('track.stop')).toBeLessThan(events.indexOf('recovery.scheduled'));
    });

    test('stops tracks and closes AudioContext before scheduling recovery when graph setup throws', async () => {
        const { events, captureIsActive, recoverySent } = await runOffscreenFailureScenario('setup-throws');

        expect(captureIsActive).not.toBe(true);
        expect(recoverySent).toBe(true);
        expect(events.filter((e) => e === 'track.stop')).toHaveLength(2);
        expect(events).toContain('audioContext.close.start');
        expect(events).toContain('audioContext.close.end');
        expect(events.lastIndexOf('track.stop')).toBeLessThan(events.indexOf('recovery.scheduled'));
        expect(events.indexOf('audioContext.close.end')).toBeLessThan(events.indexOf('recovery.scheduled'));
    });

    test('still schedules recovery if AudioContext.close() rejects during failure cleanup', async () => {
        const { events, captureIsActive, recoverySent } = await runOffscreenFailureScenario('close-rejects');

        expect(captureIsActive).not.toBe(true);
        expect(recoverySent).toBe(true);
        expect(events.filter((e) => e === 'track.stop')).toHaveLength(2);
        expect(events).toContain('audioContext.close.start');
        expect(events).toContain('audioContext.close.end');
        expect(events.indexOf('audioContext.close.end')).toBeLessThan(events.indexOf('recovery.scheduled'));
    });
});

// A second initiate-stream (e.g. recovery after a service-worker restart) must release the capture
// it replaces, or the old tab stays captured and its AudioContext keeps playing.
test('offscreen: a new initiate-stream stops the previous stream and context; a failed one leaves it', async () => {
    const page = await context.newPage();
    await page.addInitScript(() => {
        const events: string[] = [];
        const w = window as unknown as { __events: string[]; __failGetUserMedia: boolean };
        w.__events = events;
        w.__failGetUserMedia = false;
        window.addEventListener('unhandledrejection', (e) => events.push(`unhandledrejection: ${e.reason}`));

        let streams = 0;
        (navigator.mediaDevices as { getUserMedia: typeof navigator.mediaDevices.getUserMedia }).getUserMedia =
            async () => {
                if (w.__failGetUserMedia) {
                    events.push('getUserMedia.rejected');
                    throw new DOMException('Synthetic denial', 'NotAllowedError');
                }
                const id = ++streams;
                const track = { stop: () => events.push(`stream${id}.stop`), addEventListener() {} };
                return { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
            };

        const node = () => ({
            connect() {},
            fftSize: 0,
            smoothingTimeConstant: 0,
            getByteFrequencyData() {},
            getByteTimeDomainData() {},
        });
        let contexts = 0;
        class FakeAudioContext {
            id = ++contexts;
            destination = node();
            constructor() {
                events.push(`ctx${this.id}.construct`);
            }
            createMediaStreamSource = node;
            createAnalyser = node;
            createChannelSplitter = node;
            close() {
                events.push(`ctx${this.id}.close`);
                return Promise.resolve();
            }
        }
        (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
    });
    await page.goto(`chrome-extension://${extensionId}/offscreenWindow.html`);
    const events = () => page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    const sw = await getServiceWorker();
    const initiate = (streamId: string) =>
        sw.evaluate((id) => {
            chrome.runtime.sendMessage({ target: 'offscreen', action: 'initiate-stream', streamId: id, source: 'tab' });
        }, streamId);

    await initiate('stream-1');
    await expect.poll(events).toContain('ctx1.construct');
    await initiate('stream-2');
    await expect.poll(events).toContain('ctx1.close');
    expect(await events()).toEqual(['ctx1.construct', 'ctx2.construct', 'stream1.stop', 'ctx1.close']);

    // A failed init keeps the live capture and is not an unhandled rejection
    await page.evaluate(() => {
        (window as unknown as { __failGetUserMedia: boolean }).__failGetUserMedia = true;
    });
    await initiate('stream-3');
    await expect.poll(events).toContain('getUserMedia.rejected');
    await page.waitForTimeout(500);
    expect((await events()).slice(4)).toEqual(['getUserMedia.rejected']);
    await page.close();
});

// The window closing while getUserMedia is still pending must not leave the tab captured.
test('offscreen: a capture that finishes starting after a stop-stream is released, not kept', async () => {
    const page = await context.newPage();
    await page.addInitScript(() => {
        const events: string[] = [];
        const w = window as unknown as { __events: string[]; __release: () => void };
        w.__events = events;
        (navigator.mediaDevices as { getUserMedia: typeof navigator.mediaDevices.getUserMedia }).getUserMedia = () =>
            new Promise((resolve) => {
                events.push('getUserMedia');
                const track = { stop: () => events.push('track.stop'), addEventListener() {} };
                w.__release = () =>
                    resolve({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream);
            });
        const node = () => ({ connect() {}, getByteFrequencyData() {}, getByteTimeDomainData() {} });
        class FakeAudioContext {
            destination = node();
            constructor() {
                events.push('ctx.construct');
            }
            createMediaStreamSource = node;
            createAnalyser = node;
            createChannelSplitter = node;
            close() {
                return Promise.resolve();
            }
        }
        (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
    });
    await page.goto(`chrome-extension://${extensionId}/offscreenWindow.html`);
    const events = () => page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    const sw = await getServiceWorker();

    await sw.evaluate(() =>
        chrome.runtime.sendMessage({ target: 'offscreen', action: 'initiate-stream', streamId: 's1', source: 'tab' }),
    );
    await expect.poll(events).toEqual(['getUserMedia']);
    await sw.evaluate(() => chrome.runtime.sendMessage({ target: 'offscreen', action: 'stop-stream' }));
    await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
    await page.waitForTimeout(500);

    expect(await events()).toEqual(['getUserMedia', 'track.stop']);
    expect(await page.evaluate(() => (window as unknown as { captureIsActive?: boolean }).captureIsActive)).not.toBe(
        true,
    );
    await page.close();
});

// ---------------------------------------------------------------------------------------------
// Butterchurn favourites cycle list (issue #13)
// ---------------------------------------------------------------------------------------------

const ALL_PRESETS = Object.keys(butterchurnPresets.getPresets());
const [FAV_A, FAV_B, FAV_C] = [ALL_PRESETS[3], ALL_PRESETS[42], ALL_PRESETS[77]];

/** Start recording every preset the scene cycles to (it announces them on the sandbox window). */
async function recordPresetCycles(sandbox: Frame) {
    await sandbox.evaluate(() => {
        const w = window as unknown as { __cycled: string[] };
        w.__cycled = [];
        window.addEventListener('butterchurn-preset-cycled', (e) => w.__cycled.push((e as CustomEvent<string>).detail));
    });
}

async function cycledPresets(sandbox: Frame): Promise<string[]> {
    return sandbox.evaluate(() => (window as unknown as { __cycled: string[] }).__cycled);
}

/** Make the running Butterchurn scene start on `preset` and cycle every second, then return the
 *  presets it shows over its first 4 changes (~4 s), starting with `preset`. */
async function cycleFastFor4s(page: Page, preset: string): Promise<string[]> {
    const sandbox = getSandboxFrame(page);
    await recordPresetCycles(sandbox);
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: { preset, blendLength: 0, cycleSeconds: 1, cyclePresets: true },
    });
    await expect
        .poll(async () => (await cycledPresets(sandbox)).length, {
            timeout: 15000,
            message: '4 preset changes at cycleSeconds 1',
        })
        .toBeGreaterThanOrEqual(4);
    const cycled = await cycledPresets(sandbox);
    // Stop cycling, so nothing changes under the rest of the test
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: { preset: cycled.at(-1) ?? preset, blendLength: 0, cycleSeconds: 1, cyclePresets: false },
    });
    return [preset, ...cycled];
}

function backToBackRepeats(sequence: string[]): string[] {
    return sequence.filter((name, i) => i > 0 && name === sequence[i - 1]);
}

/** Stop the running scene's own preset timer (every 20 s by default), so only the test's faked cycles
 *  change the current preset. A real cycle between a faked one and a button click makes the button
 *  act on that random preset instead (seen on slow CI). */
async function stopPresetCycling(page: Page) {
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: { preset: FAV_A, blendLength: 0, cycleSeconds: 20, cyclePresets: false },
    });
}

/** The read-only favourites count in `target`'s Butterchurn settings. */
function favouritesCount(target: Page | Frame | FrameLocator) {
    return target
        .locator('.dg li.cr')
        .filter({ hasText: /^Favourites/ })
        .locator('input');
}

async function storedFavourites(page: Page): Promise<unknown> {
    return page.evaluate(() =>
        JSON.parse(localStorage.getItem('audio-visualizer-settings-butterchurnFavourites') ?? 'null'),
    );
}

async function setCycleOnlyFavourites(target: Page | Frame) {
    const checkbox = target.locator('.dg li.cr').filter({ hasText: 'Only Favourites' }).locator('input');
    await checkbox.check();
    await expect(checkbox).toBeChecked();
}

test('butterchurn favourites: with "Only Favourites" on, cycling shows only favourites, never one twice in a row', async () => {
    await seedLocalStorage({
        butterchurnFavourites: JSON.stringify([FAV_A, FAV_B]),
        butterchurnCycleOnlyFavourites: 'true',
    });
    const { page, frame, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    // The first preset already comes from the favourites
    expect([FAV_A, FAV_B]).toContain(await butterchurnPreset(frame));
    await expect(favouritesCount(frame)).toHaveValue('2');

    const shown = await cycleFastFor4s(page, FAV_A);
    expect(
        shown.filter((name) => name !== FAV_A && name !== FAV_B),
        `shown: ${shown.join(' > ')}`,
    ).toEqual([]);
    expect(backToBackRepeats(shown), `shown: ${shown.join(' > ')}`).toEqual([]);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

// Each settings change from the pop-out arrives as a new object (structured clone). With the same
// cycleSeconds the running interval is kept, so it must pick the next preset from the latest object's
// preset, not from the one that armed it (PR #54 + #55).
test('butterchurn favourites: after a settings change from the pop-out, cycling still never repeats the shown preset', async () => {
    await seedLocalStorage({
        butterchurnFavourites: JSON.stringify([FAV_A, FAV_B]),
        butterchurnCycleOnlyFavourites: 'true',
    });
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    const settings = (preset: string) => ({ preset, blendLength: 0, cycleSeconds: 1, cyclePresets: true });
    // Arms the 1 s interval with an object showing FAV_A...
    await postToSandbox(page, { target: 'animation', action: 'set-scene-settings', sceneSettings: settings(FAV_A) });
    // ...then a new object (same cycleSeconds, so the interval stays) switches to FAV_B
    await postToSandbox(page, { target: 'animation', action: 'set-scene-settings', sceneSettings: settings(FAV_B) });
    await recordPresetCycles(sandbox);
    await expect
        .poll(async () => (await cycledPresets(sandbox)).length, { timeout: 15000, message: '3 preset changes' })
        .toBeGreaterThanOrEqual(3);
    const shown = [FAV_B, ...(await cycledPresets(sandbox))];
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: { ...settings(shown.at(-1) ?? FAV_A), cyclePresets: false },
    });
    // Two favourites, never the current one: they alternate
    expect(backToBackRepeats(shown), `shown: ${shown.join(' > ')}`).toEqual([]);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn favourites: with the option off, cycling still draws from the whole pack', async () => {
    await seedLocalStorage({ butterchurnFavourites: JSON.stringify([FAV_A, FAV_B]) });
    const { page, frame, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    await expect(favouritesCount(frame)).toHaveValue('2');

    const shown = await cycleFastFor4s(page, FAV_A);
    // 4+ random picks from 99 others all landing on FAV_B: (1/99)^4
    expect(
        shown.filter((name) => name !== FAV_A && name !== FAV_B).length,
        `shown: ${shown.join(' > ')}`,
    ).toBeGreaterThan(0);
    expect(
        shown.filter((name) => !ALL_PRESETS.includes(name)),
        'every pick is a real preset',
    ).toEqual([]);
    expect(backToBackRepeats(shown), `shown: ${shown.join(' > ')}`).toEqual([]);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn favourites: add/remove buttons in the embedded UI update the stored list and the count', async () => {
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(page);
    await expect(favouritesCount(sandbox)).toHaveValue('0');
    await stopPresetCycling(page);

    // Make each preset current the way auto-cycling does, then press the buttons as a user does
    await expectDropdownFollowsCycle(sandbox, FAV_A);
    await clickGuiButton(sandbox, 'Add Current Preset to Favourites');
    await expect.poll(() => storedFavourites(page)).toEqual([FAV_A]);
    await expect(favouritesCount(sandbox)).toHaveValue('1');
    await clickGuiButton(sandbox, 'Add Current Preset to Favourites'); // no duplicates
    await expectDropdownFollowsCycle(sandbox, FAV_B);
    await clickGuiButton(sandbox, 'Add Current Preset to Favourites');
    await expect.poll(() => storedFavourites(page)).toEqual([FAV_A, FAV_B]);
    await expect(favouritesCount(sandbox)).toHaveValue('2');
    await expectDropdownFollowsCycle(sandbox, FAV_A);
    await clickGuiButton(sandbox, 'Remove Current Preset from Favourites');
    await expect.poll(() => storedFavourites(page)).toEqual([FAV_B]);
    await expect(favouritesCount(sandbox)).toHaveValue('1');

    // Fewer than 2: the count says why cycling uses the whole pack
    await setCycleOnlyFavourites(sandbox);
    await expect(favouritesCount(sandbox)).toHaveValue('1 (need 2 to cycle them)');
    await expect
        .poll(() =>
            page.evaluate(() => localStorage.getItem('audio-visualizer-settings-butterchurnCycleOnlyFavourites')),
        )
        .toBe('true');

    // The list the embedded UI saved drives the scene in the same sandbox
    await expectDropdownFollowsCycle(sandbox, FAV_C);
    await clickGuiButton(sandbox, 'Add Current Preset to Favourites');
    await expect(favouritesCount(sandbox)).toHaveValue('2');
    const shown = await cycleFastFor4s(page, FAV_B);
    expect(
        shown.filter((name) => name !== FAV_B && name !== FAV_C),
        `shown: ${shown.join(' > ')}`,
    ).toEqual([]);
    expect(backToBackRepeats(shown)).toEqual([]);

    expectNoUnexpectedErrors(errors);
    await page.close();
});

test('butterchurn favourites set in the pop-out settings window drive the running scene', async () => {
    const { page, errors } = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const popup = await context.newPage();
    const popupErrors = collectErrors(popup);
    await popup.goto(`chrome-extension://${extensionId}/settingsWindow.html`);
    await expect(favouritesCount(popup)).toHaveValue('0');
    await stopPresetCycling(page);

    await expectDropdownFollowsCycle(popup, FAV_A);
    await clickGuiButton(popup, 'Add Current Preset to Favourites');
    await expectDropdownFollowsCycle(popup, FAV_C);
    await clickGuiButton(popup, 'Add Current Preset to Favourites');
    await expect(favouritesCount(popup)).toHaveValue('2');
    await setCycleOnlyFavourites(popup);
    expect(await storedFavourites(popup)).toEqual([FAV_A, FAV_C]);

    // The pop-out writes localStorage; the scene in the animation window's sandbox must see it
    const shown = await cycleFastFor4s(page, FAV_A);
    expect(
        shown.filter((name) => name !== FAV_A && name !== FAV_C),
        `shown: ${shown.join(' > ')}`,
    ).toEqual([]);
    expect(backToBackRepeats(shown)).toEqual([]);

    expectNoUnexpectedErrors(errors);
    expectNoUnexpectedErrors(popupErrors);
    await popup.close();
    await page.close();
});

test('butterchurn favourites: a stored list with unknown or malformed entries does not break', async () => {
    await seedLocalStorage({
        butterchurnFavourites: JSON.stringify(['No Such Preset', FAV_A, 42, null, FAV_B, FAV_A]),
        butterchurnCycleOnlyFavourites: 'true',
    });
    const first = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    // Only the 2 real presets count, and cycling uses just them
    await expect(favouritesCount(first.frame)).toHaveValue('2');
    const shown = await cycleFastFor4s(first.page, FAV_B);
    expect(
        shown.filter((name) => name !== FAV_A && name !== FAV_B),
        `shown: ${shown.join(' > ')}`,
    ).toEqual([]);
    expect(backToBackRepeats(shown)).toEqual([]);
    expectNoUnexpectedErrors(first.errors);
    await first.page.close();

    // Not a list at all: reads as no favourites, and the buttons still work
    await seedLocalStorage({ butterchurnFavourites: '{"oops":1}' });
    const second = await openAnimationPage(context, extensionId, sceneNames.Butterchurn);
    const sandbox = getSandboxFrame(second.page);
    // "Only Favourites" is still on from the first seed
    await expect(favouritesCount(sandbox)).toHaveValue('0 (need 2 to cycle them)');
    await stopPresetCycling(second.page);
    await expectDropdownFollowsCycle(sandbox, FAV_C);
    await clickGuiButton(sandbox, 'Add Current Preset to Favourites');
    await expect.poll(() => storedFavourites(second.page)).toEqual([FAV_C]);
    expectNoUnexpectedErrors(second.errors);
    await second.page.close();
});
