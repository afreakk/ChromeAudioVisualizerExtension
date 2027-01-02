// Helpers for the real-Chrome tests (playwright.real.config.ts): a real icon click, real tab audio, and
// background error checks. No OS-specific paths; only startOpenbox (and the minimize test that uses it)
// is Linux/X11-only. The rest is meant to run on Windows and macOS too.
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    type Browser,
    type BrowserContext,
    chromium,
    expect,
    type Frame,
    type Page,
    type Worker,
} from '@playwright/test';
import { sceneNames } from '@/src/scene/sceneNames';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const EXTENSION_PATH = path.resolve(__dirname, '../../.output/chrome-mv3');

/** A 2D scene on the normal (frequency-domain) stream, so a tone shows as a peak in one bin. */
const START_SCENE = sceneNames.RoundSpectrum;
/** Offscreen's analyser for normal scenes (entrypoints/offscreenWindow/main.ts): fftSize 2048, and it
 *  sends the lowest 512 of the 1024 frequency bins. */
const FFT_SIZE = 2048;

// ---------------------------------------------------------------------------------------------
// Tone pages: served over real HTTP by the test, each plays a sine at ?hz= through Web Audio.
// ---------------------------------------------------------------------------------------------

const TONE_PAGE = `<!doctype html><meta charset="utf-8"><title>tone</title><body>
<script>
const params = new URLSearchParams(location.search);
const hz = Number(params.get('hz'));
document.title = 'tone ' + hz + ' Hz';
const ac = new AudioContext();
const osc = ac.createOscillator();
osc.frequency.value = hz;
const gain = ac.createGain();
gain.gain.value = 0.2;
osc.connect(gain).connect(ac.destination);
osc.start();
window.toneSampleRate = ac.sampleRate;
window.toneState = () => ac.state;
</script></body>`;

export type ToneServer = { url: (hz: number) => string; close: () => Promise<void> };

export async function startToneServer(): Promise<ToneServer> {
    const server = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(TONE_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('tone server has no port');
    let pages = 0;
    return {
        // A unique URL per page, so each page's tab target can be found by URL
        url: (hz) => `http://127.0.0.1:${address.port}/?hz=${hz}&page=${++pages}`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

// ---------------------------------------------------------------------------------------------
// Browser with the built extension
// ---------------------------------------------------------------------------------------------

/** Chrome flags shared by every real-Chrome test. */
export function extensionArgs(): string[] {
    return [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        '--no-first-run',
        '--disable-default-apps',
        // Lets CDP's Extensions domain (Extensions.triggerAction) act on the extension
        '--enable-unsafe-extension-debugging',
        // Tone pages start playing without a click
        '--autoplay-policy=no-user-gesture-required',
    ];
}

/** Init script: the visualizer starts on START_SCENE unless a selection is stored. Only the top
 *  page has localStorage (the sandboxed iframe has none). */
function startOnScene(scene: string) {
    if (!location.pathname.endsWith('/animationWindow.html')) return;
    const key = 'audio-visualizer-settings-selectedScene';
    if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(scene));
}

export type ExtensionBrowser = { ctx: BrowserContext; extensionId: string; sw: () => Promise<Worker> };

/** Find the extension's service worker. Chrome can run other extensions' workers too (its component
 *  extensions, when Chrome is not launched by Playwright), so the worker is picked by manifest name. */
async function findExtension(ctx: BrowserContext): Promise<Pick<ExtensionBrowser, 'extensionId' | 'sw'>> {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_PATH, 'manifest.json'), 'utf8'));
    let extensionId: string | undefined;
    for (let i = 0; i < 100 && extensionId === undefined; i++) {
        for (const w of ctx.serviceWorkers()) {
            if (!w.url().startsWith('chrome-extension://')) continue;
            const name = await w.evaluate(() => chrome.runtime.getManifest().name).catch(() => null);
            if (name === manifest.name) extensionId = w.url().split('/')[2];
        }
        if (extensionId === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (extensionId === undefined) throw new Error(`no service worker for the ${manifest.name} extension`);
    const prefix = `chrome-extension://${extensionId}/`;
    const sw = async () =>
        ctx.serviceWorkers().find((w) => w.url().startsWith(prefix)) ??
        (await ctx.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(prefix) }));
    return { extensionId, sw };
}

/** A fresh browser profile with the built extension loaded, headed (extensions need a window). */
export async function launchWithExtension(extraArgs: string[] = []): Promise<ExtensionBrowser> {
    const ctx = await chromium.launchPersistentContext('', {
        headless: false,
        // Real window sizes, no viewport emulation
        viewport: null,
        args: [...extensionArgs(), ...extraArgs],
        // Cross-OS workflow (as in tests/extension.spec.ts): launch without Playwright's
        // --enable-unsafe-swiftshader, as users' Chrome runs, so a GPU-less Windows runner renders
        // WebGL with WARP instead of SwiftShader
        ignoreDefaultArgs:
            process.env.E2E_DROP_UNSAFE_SWIFTSHADER === '1' ? ['--enable-unsafe-swiftshader'] : undefined,
    });
    try {
        await ctx.addInitScript(startOnScene, START_SCENE);
        return { ctx, ...(await findExtension(ctx)) };
    } catch (error) {
        await ctx.close().catch(() => {});
        throw error;
    }
}

/** Ids of the tabs in normal browser windows. Tab URLs and titles need the "tabs" permission, which
 *  the extension does not have, so pages are told apart by id (see openTonePage). */
async function normalTabIds(b: ExtensionBrowser): Promise<number[]> {
    const sw = await b.sw();
    return sw.evaluate(async () =>
        (await chrome.tabs.query({ windowType: 'normal' })).map((t) => t.id).filter((id) => id !== undefined),
    );
}

/** A sine at `hz`, and the sample rate of the browser's default AudioContext (to find its bin). */
export type Tone = { hz: number; sampleRate: number };
export type TonePage = Tone & { page: Page; tabId: number };

/** Open a tab that plays a `hz` sine, and learn its chrome.tabs id. `page` reuses the initial tab. */
export async function openTonePage(b: ExtensionBrowser, tones: ToneServer, hz: number, page?: Page): Promise<TonePage> {
    const before = new Set(page ? [] : await normalTabIds(b));
    const tab = page ?? (await b.ctx.newPage());
    await tab.goto(tones.url(hz));
    await expect
        .poll(() => tab.evaluate(() => (window as unknown as { toneState: () => string }).toneState()))
        .toBe('running');
    const ids = (await normalTabIds(b)).filter((id) => !before.has(id));
    if (ids.length !== 1) throw new Error(`expected one new tab for the ${hz} Hz page, found ${ids.length}`);
    const sampleRate = await tab.evaluate(() => (window as unknown as { toneSampleRate: number }).toneSampleRate);
    return { page: tab, tabId: ids[0], hz, sampleRate };
}

// ---------------------------------------------------------------------------------------------
// The user's ways in: icon click and keyboard shortcut
// ---------------------------------------------------------------------------------------------

/** Click the extension's toolbar icon on `page`'s tab, as a user does: Chrome runs the action on that
 *  tab, which grants activeTab (what chrome.tabCapture.getMediaStreamId needs) and fires
 *  action.onClicked. chrome.action.onClicked.dispatch() from the service worker does neither. */
export async function clickIcon(b: ExtensionBrowser, page: Page): Promise<void> {
    await page.bringToFront();
    const browser = b.ctx.browser();
    if (!browser) throw new Error('no Browser for this context');
    const cdp = await browser.newBrowserCDPSession();
    try {
        const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
        const tabs = targetInfos.filter((t) => t.url === page.url());
        if (tabs.length !== 1) throw new Error(`expected one tab target at ${page.url()}, found ${tabs.length}`);
        await cdp.send('Extensions.triggerAction', { id: b.extensionId, targetId: tabs[0].targetId });
    } finally {
        await cdp.detach().catch(() => {});
    }
}

/** Press the extension's shortcut (Ctrl+Q, MacCtrl+Q on macOS) in `page` as a native key event.
 *  Playwright's keyboard.press sends no native key code, and Chrome ignores such events for extension
 *  commands; a raw Input.dispatchKeyEvent with nativeVirtualKeyCode set reaches them. 81 is the
 *  Windows virtual key code for Q, which Chrome on Linux also accepts; 12 is macOS's kVK_ANSI_Q
 *  (not tried on macOS yet). */
export async function pressShortcut(b: ExtensionBrowser, page: Page): Promise<void> {
    await page.bringToFront();
    const cdp = await b.ctx.newCDPSession(page);
    try {
        const key = {
            modifiers: 2, // Ctrl (the Control key on macOS too, which MacCtrl means)
            windowsVirtualKeyCode: 81,
            nativeVirtualKeyCode: process.platform === 'darwin' ? 12 : 81,
            code: 'KeyQ',
            key: 'q',
        };
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    } finally {
        await cdp.detach().catch(() => {});
    }
}

// ---------------------------------------------------------------------------------------------
// The visualizer window
// ---------------------------------------------------------------------------------------------

export function isVisualizer(p: Page): boolean {
    return p.url().includes('/animationWindow.html');
}

/** Wait for the visualizer window `open` opens, and for its settings panel and first scene canvas. */
export async function waitForVisualizer(b: ExtensionBrowser, open: () => Promise<void>): Promise<Page> {
    const opened = b.ctx.waitForEvent('page', { predicate: isVisualizer, timeout: 15_000 });
    await open();
    const page = await opened;
    const frame = page.frameLocator('#theFrame');
    await frame.locator('.dg.main').first().waitFor({ state: 'attached' });
    await frame.locator('canvas').first().waitFor({ state: 'attached' });
    return page;
}

function sandboxFrame(page: Page): Frame {
    const sandbox = page.frames().find((f) => f.url().endsWith('/sandbox.html'));
    if (!sandbox) throw new Error('sandbox frame not found');
    return sandbox;
}

type AudioRecord = { frames: number; last: number[] | null };

/** Record the audio frames the scene receives: the update-audio-data messages that reach the sandbox,
 *  where sceneManager.updateAudioData() takes them. */
export async function recordSceneAudio(page: Page): Promise<void> {
    await sandboxFrame(page).evaluate(() => {
        const w = window as unknown as { __sceneAudio: AudioRecord };
        w.__sceneAudio = { frames: 0, last: null };
        window.addEventListener('message', (e) => {
            if (e.data?.action !== 'update-audio-data' || !Array.isArray(e.data.audioData?.timeByteArray)) return;
            w.__sceneAudio.frames++;
            w.__sceneAudio.last = e.data.audioData.timeByteArray;
        });
    });
}

export type SceneAudio = { frames: number; peakBin: number; peakValue: number; loudBins: number };

/** What the scene received so far: frame count, and the last frame's loudest bin, its value (0-255),
 *  and how many bins are at least half as loud (a sine: a handful; broadband noise: many). */
export async function sceneAudio(page: Page): Promise<SceneAudio> {
    const rec = await sandboxFrame(page).evaluate(
        () => (window as unknown as { __sceneAudio: AudioRecord }).__sceneAudio,
    );
    const bins = rec.last ?? [];
    let peakBin = 0;
    for (let i = 1; i < bins.length; i++) if (bins[i] > bins[peakBin]) peakBin = i;
    const peakValue = bins[peakBin] ?? 0;
    const loudBins = peakValue > 0 ? bins.filter((v) => v >= peakValue / 2).length : 0;
    return { frames: rec.frames, peakBin, peakValue, loudBins };
}

/** The frequency bin a tone lands in. The offscreen AudioContext and the tone page's both run at the
 *  browser's default output rate. */
export function toneBin(tone: Tone): number {
    return (tone.hz * FFT_SIZE) / tone.sampleRate;
}

/** Assert the scene is receiving `tone` from the real capture: frames keep coming, and the loudest bin
 *  is the tone's, clearly above silence, with the energy in a few bins. */
export async function expectSceneHearsTone(page: Page, tone: Tone): Promise<void> {
    const expected = toneBin(tone);
    const desc = `scene audio carries the ${tone.hz} Hz tone (bin ~${expected.toFixed(1)})`;
    await expect
        .poll(
            async () => {
                const a = await sceneAudio(page);
                const heard = Math.abs(a.peakBin - expected) <= 2 && a.peakValue >= 100 && a.loudBins <= 12;
                // On failure the report shows the last reading
                return heard ? 'tone heard' : JSON.stringify(a);
            },
            { message: desc, timeout: 15_000 },
        )
        .toBe('tone heard');
    const before = (await sceneAudio(page)).frames;
    await page.waitForTimeout(1000);
    const after = await sceneAudio(page);
    // Offscreen sends ~60 frames/s; GPU-less CI renders slower and offscreen follows the render rate
    expect(after.frames - before, `${desc}: frames per second`).toBeGreaterThanOrEqual(10);
    expect(Math.abs(after.peakBin - expected), `${desc}: peak bin ${after.peakBin}`).toBeLessThanOrEqual(2);
}

// ---------------------------------------------------------------------------------------------
// Capture state, from the extension's own view
// ---------------------------------------------------------------------------------------------

export type CapturedTab = { tabId: number; status: string };

export async function capturedTabs(b: ExtensionBrowser): Promise<CapturedTab[]> {
    const sw = await b.sw();
    return sw.evaluate(async () =>
        (await chrome.tabCapture.getCapturedTabs()).map((c) => ({ tabId: c.tabId, status: c.status })),
    );
}

/** Tab ids the extension is capturing now (status active or pending). */
export async function liveCaptures(b: ExtensionBrowser): Promise<number[]> {
    return (await capturedTabs(b)).filter((c) => c.status === 'active' || c.status === 'pending').map((c) => c.tabId);
}

/** Visualizer windows open, counted by the extension (chrome.windows) and by Playwright (pages). */
export async function visualizerWindows(b: ExtensionBrowser): Promise<{ chrome: number; pages: number }> {
    const sw = await b.sw();
    const url = `chrome-extension://${b.extensionId}/animationWindow.html`;
    const chromeCount = await sw.evaluate(async (u) => {
        const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
        return new Set(contexts.filter((c) => c.documentUrl?.startsWith(u)).map((c) => c.windowId)).size;
    }, url);
    return { chrome: chromeCount, pages: b.ctx.pages().filter(isVisualizer).length };
}

// ---------------------------------------------------------------------------------------------
// Errors: the visualizer page, the service worker and the offscreen document
// ---------------------------------------------------------------------------------------------

/** Uncaught errors and console.error in a page, from now on. */
export function collectPageErrors(page: Page): string[] {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });
    return errors;
}

type RemoteObject = { type: string; value?: unknown; description?: string };
const formatRemoteObject = (o: RemoteObject) =>
    o.type === 'string' ? String(o.value) : (o.description ?? JSON.stringify(o.value));

export type BackgroundErrors = { errors: string[]; flush: () => Promise<void> };

/** Record console.error and uncaught exceptions in the extension's service worker and offscreen
 *  document (neither is a Playwright page), including targets created later. A trimmed copy of the
 *  watcher in tests/extension.spec.ts: a browser CDP session attached to each target (non-flat, the
 *  only mode Playwright's CDPSession can relay). */
export async function watchBackgroundErrors(b: ExtensionBrowser): Promise<BackgroundErrors> {
    const browser = b.ctx.browser();
    if (!browser) throw new Error('no Browser for this context');
    const cdp = await browser.newBrowserCDPSession();
    const errors: string[] = [];
    const names = new Map<string, string>(); // sessionId -> file name
    const attached = new Set<string>();
    const replies = new Map<string, () => void>();
    let nextId = 1;
    const sendTo = (sessionId: string, method: string, params: object = {}) =>
        new Promise<void>((resolve) => {
            const id = nextId++;
            replies.set(`${sessionId}:${id}`, resolve);
            cdp.send('Target.sendMessageToTarget', {
                sessionId,
                message: JSON.stringify({ id, method, params }),
            }).catch(() => {
                replies.delete(`${sessionId}:${id}`);
                resolve();
            });
        });
    cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
        const msg = JSON.parse(message);
        if (msg.id !== undefined) {
            replies.get(`${sessionId}:${msg.id}`)?.();
            replies.delete(`${sessionId}:${msg.id}`);
            return;
        }
        const where = names.get(sessionId) ?? 'background';
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
            errors.push(
                `${where}: console.error: ${(msg.params.args as RemoteObject[]).map(formatRemoteObject).join(' ')}`,
            );
        } else if (msg.method === 'Runtime.exceptionThrown') {
            const d = msg.params.exceptionDetails;
            errors.push(`${where}: ${d.text} ${d.exception ? formatRemoteObject(d.exception) : ''}`.trim());
        }
    });
    cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
        names.delete(sessionId);
        for (const [key, resolve] of replies) {
            if (key.startsWith(`${sessionId}:`)) {
                replies.delete(key);
                resolve();
            }
        }
    });
    const attach = async (info: { targetId: string; type: string; url: string }) => {
        if (info.type !== 'service_worker' && info.type !== 'background_page') return;
        if (!info.url.startsWith(`chrome-extension://${b.extensionId}/`) || attached.has(info.targetId)) return;
        attached.add(info.targetId);
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: false });
        names.set(sessionId, info.url.split('/').pop() ?? info.url);
        await sendTo(sessionId, 'Runtime.enable');
    };
    const onTarget = ({ targetInfo }: { targetInfo: { targetId: string; type: string; url: string } }) => {
        attach(targetInfo).catch(() => {});
    };
    cdp.on('Target.targetCreated', onTarget);
    cdp.on('Target.targetInfoChanged', onTarget);
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send('Target.getTargets');
    await Promise.all(targetInfos.map((t) => attach(t).catch(() => {})));
    return {
        errors,
        // A round trip to each target: events arrive in order, so earlier errors are recorded by then
        flush: async () => {
            await Promise.all([...names.keys()].map((s) => sendTo(s, 'Runtime.evaluate', { expression: '0' })));
        },
    };
}

// ---------------------------------------------------------------------------------------------
// Microphone from a file, settings panel, rendering rate
// ---------------------------------------------------------------------------------------------

/** Write a 2 s mono 48 kHz 16-bit WAV of a `hz` sine, for --use-file-for-fake-audio-capture (Chrome
 *  loops it). Returns its path, in a new temporary directory. */
export function writeToneWav(hz: number): string {
    const rate = 48_000;
    const samples = rate * 2;
    const buf = Buffer.alloc(44 + samples * 2);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + samples * 2, 4);
    buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16); // fmt chunk size
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(rate, 24);
    buf.writeUInt32LE(rate * 2, 28); // bytes per second
    buf.writeUInt16LE(2, 32); // bytes per frame
    buf.writeUInt16LE(16, 34); // bits per sample
    buf.write('data', 36);
    buf.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) {
        buf.writeInt16LE(Math.round(16_000 * Math.sin((2 * Math.PI * hz * i) / rate)), 44 + i * 2);
    }
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'real-chrome-wav-')), `tone-${hz}.wav`);
    fs.writeFileSync(file, buf);
    return file;
}

/** The settings panel's "Capture source" dropdown in the visualizer. */
export function captureSourceSelect(page: Page) {
    return page.frameLocator('#theFrame').locator('.dg li.cr', { hasText: 'Capture source' }).locator('select');
}

export type SceneRendering = { rafPerSecond: number; drawsPerSecond: number; visibility: string };

/** How much the scene renders over `ms`: rAF callbacks per second in the sandbox (where the scene's
 *  render loop runs), the scene's 2D drawing calls per second (clearRect, fillRect, fill, drawImage:
 *  what a 2D scene calls every frame), and the sandbox's visibility. */
export async function sceneRendering(page: Page, ms = 2000): Promise<SceneRendering> {
    const sandbox = sandboxFrame(page);
    const counts = () =>
        sandbox.evaluate(() => {
            const w = window as unknown as { __render?: { raf: number; draws: number } };
            if (w.__render === undefined) {
                const render = { raf: 0, draws: 0 };
                w.__render = render;
                const tick = () => {
                    render.raf++;
                    requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
                const proto = CanvasRenderingContext2D.prototype as unknown as Record<
                    string,
                    (...a: unknown[]) => unknown
                >;
                for (const name of ['clearRect', 'fillRect', 'fill', 'drawImage']) {
                    const original = proto[name];
                    proto[name] = function (this: unknown, ...args: unknown[]) {
                        render.draws++;
                        return original.apply(this, args);
                    };
                }
            }
            return { ...w.__render };
        });
    const before = await counts();
    await new Promise((resolve) => setTimeout(resolve, ms));
    const after = await counts();
    return {
        rafPerSecond: ((after.raf - before.raf) * 1000) / ms,
        drawsPerSecond: ((after.draws - before.draws) * 1000) / ms,
        visibility: await sandbox.evaluate(() => document.visibilityState),
    };
}

// ---------------------------------------------------------------------------------------------
// Chrome launched by the test itself
// ---------------------------------------------------------------------------------------------

export type OwnChrome = ExtensionBrowser & { close: () => Promise<void> };

/** Launch Chrome as a plain process and attach Playwright over CDP with noDefaults. Unlike
 *  launchPersistentContext, Chrome then runs without Playwright's flags (which keep occluded and
 *  background windows rendering) and without focus emulation (which keeps every page "visible"), so a
 *  minimized window really goes hidden. */
export async function launchOwnChrome(extraArgs: string[] = []): Promise<OwnChrome> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-chrome-profile-'));
    const proc = spawn(
        chromium.executablePath(),
        [
            `--user-data-dir=${userDataDir}`,
            '--remote-debugging-port=0',
            '--no-default-browser-check',
            '--password-store=basic',
            // As Playwright launches Chrome for the other tests: no background traffic, component
            // updates or crash uploads from a test browser
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-breakpad',
            // Also as Playwright does: Ubuntu 24.04's AppArmor rules stop Chrome's sandbox from starting
            '--no-sandbox',
            // Without a GPU, WebGL needs SwiftShader (dropped like launchWithExtension does for Windows)
            ...(process.env.E2E_DROP_UNSAFE_SWIFTSHADER === '1' ? [] : ['--enable-unsafe-swiftshader']),
            ...extensionArgs(),
            ...extraArgs,
            'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    // The end of Chrome's log, to explain a failed start; read continuously so the pipe never fills
    let log = '';
    proc.stderr?.on('data', (d) => {
        log = (log + String(d)).slice(-4000);
    });
    const stop = async () => {
        await stopProcess(proc);
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
    };
    let port: string | undefined;
    for (let i = 0; i < 200 && port === undefined && proc.exitCode === null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        try {
            port = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0];
        } catch {
            // Not written yet
        }
    }
    if (port === undefined) {
        await stop();
        throw new Error(`Chrome did not open its DevTools port. Its log ends:\n${log}`);
    }
    let browser: Browser | undefined;
    try {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
        const ctx = browser.contexts()[0];
        await ctx.addInitScript(startOnScene, START_SCENE);
        const connected = browser;
        return {
            ctx,
            ...(await findExtension(ctx)),
            close: async () => {
                await connected.close().catch(() => {});
                await stop();
            },
        };
    } catch (error) {
        await browser?.close().catch(() => {});
        await stop();
        throw error;
    }
}

/** Stop a child process: SIGTERM, and SIGKILL if it still runs 5 s later. */
export async function stopProcess(proc: ChildProcess): Promise<void> {
    if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    proc.kill('SIGTERM');
    const timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
}

/** Start openbox on $DISPLAY, a window manager to minimize windows through (Xvfb has none). Opt-in
 *  with REAL_CHROME_OPENBOX=1, and only on a private Xvfb display: on a desktop it would take over
 *  window management. Resolves once openbox has claimed the display. */
export async function startOpenbox(): Promise<ChildProcess> {
    // `nix develop` can leave XDG_*_DIRS with only Nix paths; a system openbox then finds no theme
    // (/usr/share/themes) and exits. Append the XDG defaults.
    const withDefault = (value: string | undefined, fallback: string) => (value ? `${value}:${fallback}` : fallback);
    const env = {
        ...process.env,
        XDG_DATA_DIRS: withDefault(process.env.XDG_DATA_DIRS, '/usr/local/share:/usr/share'),
        XDG_CONFIG_DIRS: withDefault(process.env.XDG_CONFIG_DIRS, '/etc/xdg'),
    };
    const wm = spawn('openbox', ['--sm-disable'], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let output = '';
    const collect = (d: unknown) => {
        output += String(d);
    };
    wm.stdout?.on('data', collect);
    wm.stderr?.on('data', collect);
    const failed = new Promise<string>((resolve) => {
        wm.once('error', (e) => resolve(`openbox did not start: ${e.message}`));
        // 'close', not 'exit': its output is complete then
        wm.once('close', (code, signal) => resolve(`openbox exited (${code ?? signal}): ${output.trim()}`));
    });
    // openbox keeps running once it manages the display; give it a moment to fail instead
    const outcome = await Promise.race([failed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500))]);
    if (outcome !== null) throw new Error(outcome);
    return wm;
}

/** The visualizer's window id and state, from the extension's view. */
export async function visualizerWindowState(b: ExtensionBrowser): Promise<{ id: number; state: string }> {
    const sw = await b.sw();
    const url = `chrome-extension://${b.extensionId}/animationWindow.html`;
    return sw.evaluate(async (u) => {
        const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
        const id = contexts.find((c) => c.documentUrl?.startsWith(u))?.windowId;
        if (id === undefined) throw new Error('no visualizer window');
        return { id, state: (await chrome.windows.get(id)).state ?? 'unknown' };
    }, url);
}

/** Record the chrome.windows.update calls the service worker makes from now on (see windowUpdates). */
export async function spyOnWindowUpdates(b: ExtensionBrowser): Promise<void> {
    const sw = await b.sw();
    await sw.evaluate(() => {
        type Update = (id: number, info: object) => Promise<unknown>;
        const g = globalThis as unknown as { __windowUpdates: { id: number; info: object }[]; __realUpdate?: Update };
        const windows = chrome.windows as unknown as { update: Update };
        g.__windowUpdates = [];
        g.__realUpdate ??= windows.update.bind(chrome.windows);
        const real = g.__realUpdate;
        windows.update = (id, info) => {
            g.__windowUpdates.push({ id, info });
            return real(id, info);
        };
    });
}

export async function windowUpdates(b: ExtensionBrowser): Promise<{ id: number; info: object }[]> {
    const sw = await b.sw();
    return sw.evaluate(
        () => (globalThis as unknown as { __windowUpdates: { id: number; info: object }[] }).__windowUpdates,
    );
}

/** Write extension settings (localStorage, shared by the extension's pages) before the visualizer opens,
 *  from the options page. */
export async function seedSettings(b: ExtensionBrowser, entries: Record<string, string>): Promise<void> {
    const page = await b.ctx.newPage();
    try {
        await page.goto(`chrome-extension://${b.extensionId}/options.html`);
        await page.evaluate((e) => {
            for (const [key, value] of Object.entries(e))
                localStorage.setItem(`audio-visualizer-settings-${key}`, value);
        }, entries);
    } finally {
        await page.close();
    }
}

/** Count scene switches in the visualizer from now on: set-scene events from the embedded settings panel
 *  (what scene cycling sends), and set-scene messages (from the pop-out). */
export async function recordSceneSwitches(page: Page): Promise<void> {
    await sandboxFrame(page).evaluate(() => {
        const w = window as unknown as { __sceneSwitches: number };
        w.__sceneSwitches = 0;
        window.addEventListener('set-scene', () => w.__sceneSwitches++, true);
        window.addEventListener(
            'message',
            (e: MessageEvent) => {
                if (e.data?.action === 'set-scene') w.__sceneSwitches++;
            },
            true,
        );
    });
}

export async function sceneSwitches(page: Page): Promise<number> {
    return sandboxFrame(page).evaluate(() => (window as unknown as { __sceneSwitches: number }).__sceneSwitches);
}
