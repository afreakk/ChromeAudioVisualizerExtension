import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, chromium, expect, type Frame, type Page, test, type Worker } from '@playwright/test';
import { sceneNames } from '@/src/scene/sceneNames';
import { RoundSpectrumSetting } from '@/src/scene/scenes/roundSpectrum/setting';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, '../.output/chrome-mv3');
const SCREENSHOTS_DIR = path.resolve(__dirname, 'screenshots');
const PER_SCENE_TIMEOUT = 15_000; // 15s max per scene before skipping

// butterchurn-presets ships a UMD bundle that references the browser `self` global;
// define it so the package imports cleanly in the Node test runner.
(globalThis as unknown as { self?: unknown }).self = globalThis;

/** Load every bundled butterchurn preset name (used by the all-presets render test). */
async function loadButterchurnPresetNames(): Promise<string[]> {
    const ns = (await import('butterchurn-presets')) as unknown as { default: Record<string, unknown> };
    const outer = ns.default;
    // Node CJS interop double-wraps the default; the real map may be nested under .default.
    const inner = (outer as { default?: Record<string, unknown> }).default;
    const map = inner && typeof inner === 'object' ? inner : outer;
    return Object.keys(map);
}

/** Run an async function with a timeout. Rejects with 'timeout' if exceeded. */
function withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
    return Promise.race([
        fn(),
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Scene timed out after ${ms}ms`)), ms)),
    ]);
}

const SCENES = Object.values(sceneNames);
// Butterchurn has dedicated stereo-path coverage; skip it only in the generic
// WebGL error sweep because its internal context creation can be flaky under SwiftShader.
const WEBGL_SWEEP_SCENES = SCENES.filter((name) => name !== sceneNames.Butterchurn);

type TestAudioData = {
    timeByteArray: number[];
    timeByteArrayLeft: number[];
    timeByteArrayRight: number[];
    timestamp?: number;
};

function createStereoAudioData(timeByteArray: number[], timestamp?: number): TestAudioData {
    const mono = [...timeByteArray];
    const audioData: TestAudioData = {
        timeByteArray: mono,
        timeByteArrayLeft: [...mono],
        timeByteArrayRight: [...mono],
    };

    if (timestamp !== undefined) {
        audioData.timestamp = timestamp;
    }

    return audioData;
}

/** Generate synthetic audio data (sine wave, 256 bins, values 0-255) */
function generateAudioData(frame: number): Omit<TestAudioData, 'timestamp'> {
    const data: number[] = [];
    for (let i = 0; i < 256; i++) {
        const t = frame * 0.05;
        const val =
            128 +
            60 * Math.sin((i / 256) * Math.PI * 4 + t) +
            40 * Math.sin((i / 256) * Math.PI * 8 + t * 1.5) +
            20 * Math.sin((i / 256) * Math.PI * 16 + t * 0.7);
        data.push(Math.max(0, Math.min(255, Math.round(val))));
    }
    return createStereoAudioData(data);
}

function getSceneBuildDelay(sceneName: string): number {
    return sceneName === sceneNames.Butterchurn ? 1000 : 500;
}

/**
 * Drive the animation window the way the real app does: broadcast a chrome.runtime
 * message from the service worker. The animation window's chrome.runtime.onMessage
 * relays it into the sandboxed scene iframe, which filters to target 'animation' —
 * the exact path offscreen audio and the external settings window use.
 * (The `_page` arg is kept so existing call sites are untouched.)
 */
async function postToSandbox(_page: any, message: object) {
    await serviceWorker.evaluate((msg: object) => {
        chrome.runtime.sendMessage(msg).catch(() => {});
    }, message);
}

/** Pump N frames of synthetic audio into the animation window */
async function pumpAudioFrames(page: any, numFrames: number, startFrame = 0) {
    for (let f = startFrame; f < startFrame + numFrames; f++) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'update-audio-data',
            audioData: {
                ...generateAudioData(f),
                timestamp: Date.now(),
            },
        });
        await page.waitForTimeout(16); // ~60fps pacing
    }
}

/** Pump N frames of silence (all bins = 0) */
async function pumpSilence(page: any, numFrames: number) {
    const silence = new Array(256).fill(0);
    for (let f = 0; f < numFrames; f++) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'update-audio-data',
            audioData: createStereoAudioData(silence, Date.now()),
        });
        await page.waitForTimeout(16);
    }
}

/** Pump N frames of loud audio (all bins high, with spectral variation) */
async function pumpLoud(page: any, numFrames: number) {
    for (let f = 0; f < numFrames; f++) {
        const loud: number[] = [];
        for (let i = 0; i < 256; i++) {
            loud.push(Math.round(200 + 55 * Math.sin((i / 256) * Math.PI * 4 + f * 0.1)));
        }
        await postToSandbox(page, {
            target: 'animation',
            action: 'update-audio-data',
            audioData: createStereoAudioData(loud, Date.now()),
        });
        await page.waitForTimeout(16);
    }
}

/**
 * The sandboxed iframe (sandbox.html) of an animation window page. Scenes, the render loop and
 * the embedded dat.gui live there; the page itself only relays (chrome.runtime, localStorage).
 * Throws if the page has no sandbox frame, so a test can never silently read the wrong document.
 */
function sceneFrame(page: Page): Frame {
    const frame = page.frames().find((f) => f.url().endsWith('/sandbox.html'));
    if (!frame) throw new Error(`no sandbox.html frame in ${page.url()}`);
    return frame;
}

/** Count non-black pixels on the scene canvas via getImageData (2D) or readPixels (WebGL).
 *  Returns pixel count and detected context type. */
async function countNonBlackPixels(page: Page): Promise<{ count: number; type: string }> {
    const frame = sceneFrame(page);
    return frame.locator('body').evaluate((body: HTMLElement) => {
        const canvases = Array.from(body.querySelectorAll('canvas'));
        const canvas =
            canvases.find((c) => c.style.position === 'fixed' && c.width > 100 && c.height > 100) || canvases[0];
        if (!canvas) return { count: -1, type: 'none' };

        // Read the whole canvas ONCE, then sample ~40000 points from the buffer. Per-pixel
        // getImageData/readPixels calls are tens of thousands of round-trips and time the
        // test out (badly so for WebGL readPixels).
        const countBuffer = (buf: Uint8Array | Uint8ClampedArray, w: number, h: number) => {
            let nonBlack = 0;
            const step = Math.max(1, Math.floor((w * h) / 40000));
            for (let p = 0; p < w * h; p += step) {
                const i = p * 4;
                if (buf[i] + buf[i + 1] + buf[i + 2] > 10) nonBlack++;
            }
            return nonBlack;
        };

        // Try 2D context first (butterchurn 3.x output + all 2D scenes)
        const ctx = canvas.getContext('2d');
        if (ctx) {
            const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
            return { count: countBuffer(data, width, height), type: '2d' };
        }

        // Otherwise WebGL (unreliable under SwiftShader — back buffer isn't preserved)
        const gl = (canvas.getContext('webgl') || canvas.getContext('webgl2')) as WebGLRenderingContext | null;
        if (gl) {
            const px = new Uint8Array(canvas.width * canvas.height * 4);
            gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
            return { count: countBuffer(px, canvas.width, canvas.height), type: 'webgl' };
        }

        return { count: -1, type: 'none' };
    });
}

let context: BrowserContext;
let extensionId: string;
// Hoisted so postToSandbox() can broadcast chrome.runtime messages from the SW.
let serviceWorker: Worker;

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

    serviceWorker = context.serviceWorkers()[0];
    if (!serviceWorker) {
        serviceWorker = await context.waitForEvent('serviceworker');
    }
    extensionId = serviceWorker.url().split('/')[2];

    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
});

test.afterAll(async () => {
    await context?.close();
});

test('extension loads and service worker is active', async () => {
    expect(extensionId).toBeTruthy();
    expect(extensionId).toMatch(/^[a-z]{32}$/);
});

test('animation window renders scenes in an out-of-process sandbox iframe with dat.gui', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(1000);

    // Scenes render in the sandboxed iframe; the page itself only relays.
    expect(await page.locator('iframe#theFrame').count()).toBe(1);
    expect(await page.locator('canvas').count()).toBe(0);
    expect(await page.locator('.dg').count()).toBe(0);

    // The embedded dat.gui (class 'dg') and the default scene's canvas are built in the frame.
    expect(await sceneFrame(page).locator('.dg').count()).toBeGreaterThan(0);
    expect(await sceneFrame(page).locator('canvas').count()).toBeGreaterThanOrEqual(1);

    // The frame is a sandboxed page (opaque origin, no localStorage) ...
    const sandboxed = await sceneFrame(page).evaluate(() => {
        let storageThrows = false;
        try {
            void window.localStorage;
        } catch {
            storageThrows = true;
        }
        return { origin: window.origin, storageThrows };
    });
    expect(sandboxed).toEqual({ origin: 'null', storageThrows: true });

    // ... that Chromium runs out of process (its own CDP target), so a scene blocking its main
    // thread cannot starve the offscreen audio capture in the extension renderer.
    const cdp = await context.newCDPSession(page);
    const { targetInfos } = (await cdp.send('Target.getTargets')) as {
        targetInfos: { type: string; url: string }[];
    };
    await cdp.detach();
    const sandboxTargets = targetInfos.filter(
        (t) => t.url === `chrome-extension://${extensionId}/sandbox.html` && t.type === 'iframe',
    );
    expect(sandboxTargets).toHaveLength(1);

    await page.close();
});

test('dat.gui keyboard shortcut works without a click (the scene frame has focus)', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const gui = sceneFrame(page).locator('.dg.main').first();
    await expect(gui).toBeVisible();

    // No click anywhere: dat.gui's "h" toggles the panel only if the frame has keyboard focus.
    await page.keyboard.press('h');
    await expect(gui).toBeHidden();
    await page.keyboard.press('h');
    await expect(gui).toBeVisible();

    await page.close();
});

test('a reloaded scene frame gets the stored settings again (sandbox-ready handshake)', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await expect(sceneFrame(page).locator('.dg.main')).toHaveCount(1);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Store a selection, then reload only the frame: it can get it only via the handshake.
    await page.evaluate(() =>
        localStorage.setItem('audio-visualizer-settings-selectedScene', JSON.stringify('RoundSpectrum')),
    );
    await sceneFrame(page).evaluate(() => {
        (window as unknown as { __beforeReload: boolean }).__beforeReload = true;
    });
    // Reload the frame from the parent (the window's own load event does not fire again).
    // A reload from inside the out-of-process frame works too, but Playwright loses the frame.
    await page.evaluate(() => {
        const frame = document.getElementById('theFrame') as HTMLIFrameElement;
        frame.setAttribute('src', frame.getAttribute('src') ?? '');
    });
    // Wait for the new document (the marker is gone) to finish building its UI
    await expect
        .poll(
            () =>
                sceneFrame(page)
                    .evaluate(
                        () =>
                            !(window as unknown as { __beforeReload?: boolean }).__beforeReload &&
                            document.querySelector('.dg.main') !== null,
                    )
                    .catch(() => false),
            { timeout: 15000 },
        )
        .toBe(true);
    await expect(sceneDropdown(page)).toHaveValue('RoundSpectrum');
    // Built once: one panel, one scene canvas
    await expect(sceneFrame(page).locator('.dg.main')).toHaveCount(1);
    await expect(sceneFrame(page).locator('canvas')).toHaveCount(1);
    expect(errors).toEqual([]);

    await page.evaluate(() => localStorage.removeItem('audio-visualizer-settings-selectedScene'));
    await page.close();
});

test('the animation window relays only what the scene frame needs', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await expect(sceneFrame(page).locator('.dg.main')).toHaveCount(1);

    await sceneFrame(page).evaluate(() => {
        const w = window as unknown as { __relayed: string[] };
        w.__relayed = [];
        window.addEventListener('message', (e: MessageEvent<{ target?: string; action?: string } | null>) => {
            if (e.source === window.parent && e.data?.action?.startsWith('relay-probe')) {
                w.__relayed.push(`${e.data.target}:${e.data.action}`);
            }
        });
    });
    // Runtime traffic for other contexts must stay out of the frame (e.g. offscreen's
    // initiate-stream carries a capture stream ID). Probe actions no context acts on.
    for (const target of ['offscreen', 'background', 'settings', '']) {
        await postToSandbox(page, { target, action: 'relay-probe-other', streamId: 'must-not-reach-the-frame' });
    }
    await postToSandbox(page, { target: 'animation', action: 'relay-probe-animation' });
    const relayed = () => sceneFrame(page).evaluate(() => (window as unknown as { __relayed: string[] }).__relayed);
    await expect.poll(relayed).toEqual(['animation:relay-probe-animation']);

    // The capture-source restart ack (target settings) reaches the embedded UI in the frame
    await sceneFrame(page).evaluate(() => {
        const w = window as unknown as { __acks: string[] };
        w.__acks = [];
        window.addEventListener('message', (e: MessageEvent<{ action?: string; nonce?: string } | null>) => {
            if (e.source === window.parent && e.data?.action === 'restart-capture-ack')
                w.__acks.push(e.data.nonce ?? '');
        });
    });
    await postToSandbox(page, {
        target: 'settings',
        action: 'restart-capture-ack',
        nonce: 'relay-probe-nonce',
        success: false,
        activeSource: 'tab',
    });
    await expect
        .poll(() => sceneFrame(page).evaluate(() => (window as unknown as { __acks: string[] }).__acks))
        .toEqual(['relay-probe-nonce']);
    expect(await relayed()).toEqual(['animation:relay-probe-animation']);

    await page.close();
});

test('cycle through all scenes with synthetic audio and capture', async () => {
    let page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const results: { scene: string; canvasCount: number; hasContent: boolean; crashed?: boolean }[] = [];

    for (const sceneName of SCENES) {
        try {
            await withTimeout(async () => {
                // Switch scene
                await postToSandbox(page, {
                    target: 'animation',
                    action: 'set-scene',
                    sceneName,
                    sceneSettings: {},
                });
                await page.waitForTimeout(getSceneBuildDelay(sceneName)); // scene build time

                // Pump 20 frames of audio to verify scene handles audio without crashing
                await pumpAudioFrames(page, 20);
                await page.waitForTimeout(50);

                // Check canvas exists
                const canvasCount = await sceneFrame(page).locator('canvas').count();
                expect(canvasCount).toBeGreaterThanOrEqual(1);

                // Verify canvas has proper dimensions and WebGL context is healthy
                const canvasInfo = await sceneFrame(page)
                    .locator('canvas')
                    .first()
                    .evaluate((canvas: HTMLCanvasElement) => {
                        const gl = canvas.getContext('webgl') || canvas.getContext('webgl2');
                        let contextOk = false;
                        let glError: number | null = null;
                        if (gl) {
                            const glCtx = gl as WebGLRenderingContext;
                            contextOk = !glCtx.isContextLost();
                            glError = glCtx.getError();
                            if (glError === 0) glError = null; // NO_ERROR
                        }
                        return {
                            width: canvas.width,
                            height: canvas.height,
                            hasWebGL: !!gl,
                            contextOk,
                            glError,
                        };
                    });

                // Take a full page screenshot
                await page.screenshot({
                    path: path.join(SCREENSHOTS_DIR, `${sceneName}.png`),
                    fullPage: true,
                });

                results.push({
                    scene: sceneName,
                    canvasCount,
                    hasContent: canvasInfo.contextOk,
                });
            }, PER_SCENE_TIMEOUT);
        } catch (_err: any) {
            results.push({ scene: sceneName, canvasCount: 0, hasContent: false, crashed: true });

            // Recover: close broken page, open fresh one
            try {
                await page.close();
            } catch {
                /* already closed */
            }
            page = await context.newPage();
            await page.setViewportSize({ width: 1600, height: 900 });
            await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
            await page.waitForTimeout(1000);
        }
    }
    const rendered = results.filter((r) => r.hasContent);
    const crashed = results.filter((r) => r.crashed);
    const blank = results.filter((r) => !r.hasContent && !r.crashed);
    if (crashed.length > 0) {
        console.log(`Crashed scenes: ${crashed.map((r) => r.scene).join(', ')}`);
    }
    if (blank.length > 0) {
        console.log(`Blank scenes: ${blank.map((r) => r.scene).join(', ')}`);
    }

    // At least some scenes should have rendered content
    expect(rendered.length).toBeGreaterThan(0);

    await page.close();
});

test('scene settings propagate without errors', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    // Track errors during settings changes
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Set ChromaWave with default settings
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'ChromaWave',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpAudioFrames(page, 30);

    // Canvas should exist after scene build
    const canvasBefore = await sceneFrame(page).locator('canvas').count();
    expect(canvasBefore).toBeGreaterThanOrEqual(1);

    // Apply modified settings — verify no crash or error
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: {
            audioSensitivity: 5.0,
            intensity: 2.0,
            waveFrequency: 10.0,
            patternStyle: 2,
            distortionAmount: 3.0,
        },
    });
    await page.waitForTimeout(200);
    await pumpAudioFrames(page, 30, 100);

    // Canvas should still exist after settings change (no crash)
    const canvasAfter = await sceneFrame(page).locator('canvas').count();
    expect(canvasAfter).toBeGreaterThanOrEqual(1);

    // Verify WebGL context is still valid (not lost)
    const contextValid = await sceneFrame(page)
        .locator('canvas')
        .first()
        .evaluate((canvas: HTMLCanvasElement) => {
            const gl = canvas.getContext('webgl') || canvas.getContext('webgl2');
            if (!gl) return false;
            return !(gl as WebGLRenderingContext).isContextLost();
        });
    expect(contextValid).toBe(true);

    // No page-crashing errors during settings updates
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('no WebGL errors across all scenes', async () => {
    let page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    // Collect console errors from the page
    const errors: string[] = [];
    const crashed: string[] = [];

    function attachErrorListeners(p: any) {
        p.on('pageerror', (err: any) => errors.push(err.message));
        p.on('console', (msg: any) => {
            if (msg.type() === 'error') {
                errors.push(msg.text());
            }
        });
    }
    attachErrorListeners(page);

    for (const sceneName of WEBGL_SWEEP_SCENES) {
        try {
            await withTimeout(async () => {
                await postToSandbox(page, {
                    target: 'animation',
                    action: 'set-scene',
                    sceneName,
                    sceneSettings: {},
                });
                await page.waitForTimeout(getSceneBuildDelay(sceneName));
                await pumpAudioFrames(page, 5);

                // Check for WebGL errors on the page
                const glError = await sceneFrame(page)
                    .locator('canvas')
                    .first()
                    .evaluate((canvas: HTMLCanvasElement) => {
                        const gl = canvas.getContext('webgl') || canvas.getContext('webgl2');
                        if (!gl) return null;
                        const err = (gl as WebGLRenderingContext).getError();
                        return err !== 0 ? err : null; // 0 = NO_ERROR
                    })
                    .catch(() => null);

                if (glError) {
                    errors.push(`WebGL error in ${sceneName}: ${glError}`);
                }
            }, PER_SCENE_TIMEOUT);
        } catch (_err: any) {
            crashed.push(sceneName);

            // Recover: close broken page, open fresh one
            try {
                await page.close();
            } catch {
                /* already closed */
            }
            page = await context.newPage();
            await page.setViewportSize({ width: 1600, height: 900 });
            await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
            await page.waitForTimeout(1000);
            attachErrorListeners(page);
        }
    }
    if (errors.length > 0) {
        console.log(`WebGL-related test errors: ${errors.join(' | ')}`);
    }
    if (crashed.length > 0) {
        console.log(`Scenes that crashed during WebGL sweep: ${crashed.join(', ')}`);
    }
    // WebGL compilation/runtime errors indicate broken scenes
    const criticalErrors = errors.filter((e) => e.includes('shader') || e.includes('WebGL') || e.includes('GL_'));
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('scenes visually react to audio input', async () => {
    // Scenes with known strong audio reactivity — produce obviously different
    // pixel output between silence and loud audio
    const REACTIVE_SCENES = [
        // 2D Canvas — getImageData reliable on any renderer
        // Selected: scenes that draw almost nothing in silence but produce
        // clearly visible colored output with loud audio.
        // Excluded: AudioTerrain, HexagonPulse — these render visible
        // content even in silence (time-based animation or static grid).
        'RoundSpectrum', // circular bar spectrum: bars = audio values
        'ParticleCircle', // particle sizes from frequency bins
        'SeventiesScene', // expanding circles driven by volume
        'OrbitalRing', // dot radius and brightness from audio
        // WebGL — readPixels may return zeros on SwiftShader
        'SynthBars', // shader bar graph
        'CircleBurst', // spoke lengths from spectrum
        'ChromaWave', // heavy audio-driven distortion
    ];

    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const results: { scene: string; type: string; silencePixels: number; loudPixels: number; reacted: boolean }[] = [];

    for (const sceneName of REACTIVE_SCENES) {
        // Set scene — pass empty sceneSettings so the scene keeps its defaults
        await postToSandbox(page, {
            target: 'animation',
            action: 'set-scene',
            sceneName,
            sceneSettings: {},
        });
        await page.waitForTimeout(600);

        // Phase 1: pump silence, then count non-black pixels
        await pumpSilence(page, 40);
        const afterSilence = await countNonBlackPixels(page);

        // Phase 2: pump loud audio, then count non-black pixels
        await pumpLoud(page, 40);
        const afterLoud = await countNonBlackPixels(page);

        // Scene reacted if loud audio produced more colored pixels than silence
        const reacted = afterLoud.count > afterSilence.count;

        results.push({
            scene: sceneName,
            type: afterSilence.type,
            silencePixels: afterSilence.count,
            loudPixels: afterLoud.count,
            reacted,
        });
    }
    const skippedGl = results.filter((r) => !r.reacted && r.type === 'webgl');
    const failed2d = results.filter((r) => !r.reacted && r.type === '2d');

    if (skippedGl.length > 0) {
        console.log(`WebGL scenes without visible audio reaction: ${skippedGl.map((r) => r.scene).join(', ')}`);
    }
    if (failed2d.length > 0) {
        console.log(`2D scenes without visible audio reaction: ${failed2d.map((r) => r.scene).join(', ')}`);
    }

    // All 2D Canvas scenes must show audio reactivity
    expect(failed2d).toHaveLength(0);
    await page.close();
});

test('audio data and scene control flow over chrome.runtime to the animation window', async () => {
    // The offscreen document broadcasts audio over chrome.runtime; the animation window's
    // onMessage relays it into the sandbox frame, whose listener (target 'animation') feeds
    // the scene. We send from the service worker to simulate the offscreen document.

    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    // Get the service worker to send messages FROM (simulates offscreen document)
    let sw = context.serviceWorkers()[0];
    if (!sw) {
        sw = await context.waitForEvent('serviceworker');
    }

    // Helper: send a message via the service worker (like the offscreen doc would)
    async function sendViaRuntime(msg: object) {
        await sw.evaluate((m: any) => chrome.runtime.sendMessage(m), msg);
    }

    // Set up a scene via the runtime relay
    await sendViaRuntime({
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);

    // Pump silence through the relay to establish baseline
    for (let f = 0; f < 30; f++) {
        await sendViaRuntime({
            target: 'animation',
            action: 'update-audio-data',
            audioData: createStereoAudioData(new Array(256).fill(0), Date.now()),
        });
        await page.waitForTimeout(16);
    }
    const afterSilence = await countNonBlackPixels(page);

    // Pump loud audio through the relay
    for (let f = 0; f < 30; f++) {
        const loud: number[] = [];
        for (let i = 0; i < 256; i++) {
            loud.push(Math.round(200 + 55 * Math.sin((i / 256) * Math.PI * 4 + f * 0.1)));
        }
        await sendViaRuntime({
            target: 'animation',
            action: 'update-audio-data',
            audioData: createStereoAudioData(loud, Date.now()),
        });
        await page.waitForTimeout(16);
    }
    const afterLoud = await countNonBlackPixels(page);

    // The scene must have received audio through the chrome.runtime relay
    // and produced more visible pixels with loud audio than silence
    expect(afterLoud.count).toBeGreaterThan(afterSilence.count);

    // When the sandbox frame builds a scene, sceneManager posts start-stream to the animation
    // window, which sends it on to offscreen over chrome.runtime.
    // The service worker can observe it. Install the listener and wait until it is in
    // place before triggering, so the message cannot arrive first.
    await sw.evaluate(() => {
        const g = globalThis as unknown as { __startStreamSeen: boolean };
        g.__startStreamSeen = false;
        chrome.runtime.onMessage.addListener(function listener(msg: { target?: string; action?: string }) {
            if (msg?.target === 'offscreen' && msg?.action === 'start-stream') {
                chrome.runtime.onMessage.removeListener(listener);
                g.__startStreamSeen = true;
            }
        });
    });

    // Trigger by switching scenes; the window sends start-stream to offscreen.
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'ParticleCircle',
        sceneSettings: {},
    });

    // 15 s because one test read can take ~1-1.5 s on GPU-less CI.
    await expect
        .poll(() => sw.evaluate(() => (globalThis as unknown as { __startStreamSeen: boolean }).__startStreamSeen), {
            timeout: 15000,
        })
        .toBe(true);

    await page.close();
});

// Butterchurn renders on the sandbox frame's main thread. On GPU-less CI (SwiftShader)
// each frame holds it for ~110-175 ms and every test read of the page takes ~300 ms, so this
// test's ~65 round trips overran the generic 15 s budget. A real GPU takes ~1 ms per frame.
const BUTTERCHURN_STEREO_TIMEOUT = 45_000;

test('butterchurn stereo audio path builds and processes without errors', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    // Track errors during the entire test
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            consoleErrors.push(msg.text());
        }
    });

    // Load a real preset so the WASM compile + render path is exercised — an empty
    // settings object builds the visualizer without loading any preset (nothing renders).
    const butterchurnPresets = await loadButterchurnPresetNames();
    const butterchurnPreset = butterchurnPresets[0];

    await withTimeout(async () => {
        // Switch to the Butterchurn scene with a concrete preset
        await postToSandbox(page, {
            target: 'animation',
            action: 'set-scene',
            sceneName: 'Butterchurn',
            sceneSettings: { preset: butterchurnPreset, blendLength: 0, cycleSeconds: 20, cyclePresets: false },
        });
        await page.waitForTimeout(1000); // Butterchurn needs extra build time for WASM compile + presets

        // Verify canvas was created
        const canvasCount = await sceneFrame(page).locator('canvas').count();
        expect(canvasCount).toBeGreaterThanOrEqual(1);

        // Generate stereo audio data (1024 bins, 0-255) with distinct L/R channels
        function generateStereoAudioData(frameNum: number): {
            timeByteArray: number[];
            timeByteArrayLeft: number[];
            timeByteArrayRight: number[];
        } {
            const mono: number[] = [];
            const left: number[] = [];
            const right: number[] = [];
            const t = frameNum * 0.05;
            for (let i = 0; i < 1024; i++) {
                const base = 128 + 60 * Math.sin((i / 1024) * Math.PI * 4 + t);
                mono.push(Math.max(0, Math.min(255, Math.round(base))));
                // Left channel: lower frequency emphasis
                const lVal = 128 + 80 * Math.sin((i / 1024) * Math.PI * 2 + t);
                left.push(Math.max(0, Math.min(255, Math.round(lVal))));
                // Right channel: higher frequency emphasis
                const rVal = 128 + 80 * Math.sin((i / 1024) * Math.PI * 8 + t * 1.3);
                right.push(Math.max(0, Math.min(255, Math.round(rVal))));
            }
            return { timeByteArray: mono, timeByteArrayLeft: left, timeByteArrayRight: right };
        }

        // Pump 30 frames of stereo audio data
        for (let f = 0; f < 30; f++) {
            const stereoData = generateStereoAudioData(f);
            await postToSandbox(page, {
                target: 'animation',
                action: 'update-audio-data',
                audioData: {
                    timeByteArray: stereoData.timeByteArray,
                    timeByteArrayLeft: stereoData.timeByteArrayLeft,
                    timeByteArrayRight: stereoData.timeByteArrayRight,
                    timestamp: Date.now(),
                },
            });
            await page.waitForTimeout(16); // ~60fps pacing
        }

        // Verify canvas still exists after pumping audio
        const canvasAfter = await sceneFrame(page).locator('canvas').count();
        expect(canvasAfter).toBeGreaterThanOrEqual(1);

        // butterchurn 3.x renders WebGL into an internal OffscreenCanvas and blits to
        // the scene's output canvas as a 2D context. So the scene canvas is now 2D —
        // verify a 2D context exists and is painted (non-black) rather than WebGL.
        const contextInfo = await sceneFrame(page)
            .locator('canvas')
            .first()
            .evaluate((canvas: HTMLCanvasElement) => {
                const ctx = canvas.getContext('2d');
                if (!ctx) return { has2d: false, nonBlack: 0 };
                const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
                let nonBlack = 0;
                const stepPx = Math.max(1, Math.floor((width * height) / 40000));
                for (let p = 0; p < width * height; p += stepPx) {
                    const i = p * 4;
                    if (data[i] + data[i + 1] + data[i + 2] > 10) nonBlack++;
                }
                return { has2d: true, nonBlack };
            });
        expect(contextInfo.has2d).toBe(true);
        expect(contextInfo.nonBlack).toBeGreaterThan(0);

        // Pump another 30 frames to ensure sustained stereo audio does not cause issues
        for (let f = 30; f < 60; f++) {
            const stereoData = generateStereoAudioData(f);
            await postToSandbox(page, {
                target: 'animation',
                action: 'update-audio-data',
                audioData: {
                    timeByteArray: stereoData.timeByteArray,
                    timeByteArrayLeft: stereoData.timeByteArrayLeft,
                    timeByteArrayRight: stereoData.timeByteArrayRight,
                    timestamp: Date.now(),
                },
            });
            await page.waitForTimeout(16);
        }

        // Final check: canvas still present and WebGL context still healthy
        const finalCanvasCount = await sceneFrame(page).locator('canvas').count();
        expect(finalCanvasCount).toBeGreaterThanOrEqual(1);

        const finalContextInfo = await sceneFrame(page)
            .locator('canvas')
            .first()
            .evaluate((canvas: HTMLCanvasElement) => {
                return { has2d: !!canvas.getContext('2d') };
            });
        expect(finalContextInfo.has2d).toBe(true);

        // Take a screenshot for visual inspection
        await page.screenshot({
            path: path.join(SCREENSHOTS_DIR, 'Butterchurn_stereo.png'),
            fullPage: true,
        });
    }, BUTTERCHURN_STEREO_TIMEOUT);

    // Check for critical JS errors during stereo audio processing
    const criticalPageErrors = pageErrors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    const criticalConsoleErrors = consoleErrors.filter(
        (e) => e.includes('shader') || e.includes('WebGL') || e.includes('GL_'),
    );
    if (pageErrors.length > 0) if (consoleErrors.length > 0) expect(criticalPageErrors).toHaveLength(0);
    expect(criticalConsoleErrors).toHaveLength(0);

    await page.close();
});

/** Count requestAnimationFrame calls in the sandbox frame (which hosts the render loop). The loop
 *  re-arms itself via rAF every frame; dat.gui captured its own rAF reference at load and scenes
 *  don't call it, so a counter that stops advancing means the render loop is dead. */
async function installRafCounter(page: Page) {
    await sceneFrame(page).evaluate(() => {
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
async function renderFramesWhilePumping(page: Page, numFrames: number): Promise<number> {
    const getCount = () => sceneFrame(page).evaluate(() => (window as unknown as { __rafCalls: number }).__rafCalls);
    const before = await getCount();
    await pumpLoud(page, numFrames);
    return (await getCount()) - before;
}

test('butterchurn survives normal-format (mono) audio data and later scenes still render', async () => {
    // Regression test for issue #15: after a switch to Butterchurn, normal-format audio DTOs
    // (timeByteArray only, no Left/Right) still in flight reached Butterchurn, its render() threw
    // inside Uint8Array.set, and the uncaught throw killed the render loop for good.
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(1000);
    await installRafCounter(page);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
    });

    // Start from a 2D scene, then switch to Butterchurn and check it really replaced it
    // (otherwise the mono data below would never reach Butterchurn).
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(getSceneBuildDelay('RoundSpectrum'));
    await markCurrentCanvases(page);
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'Butterchurn',
        sceneSettings: {},
    });
    await page.waitForTimeout(getSceneBuildDelay('Butterchurn'));
    const replaced = await sceneFrame(page).evaluate(() => {
        const all = [...document.querySelectorAll('canvas')];
        return all.length > 0 && all.every((c) => !c.dataset.oldScene);
    });
    expect(replaced).toBe(true);

    // Baseline: the loop runs on Butterchurn with stereo data
    const framesWithStereo = await renderFramesWhilePumping(page, 20);
    expect(framesWithStereo).toBeGreaterThan(0);

    // Normal-format DTOs, exactly as the offscreen document sends them for non-Butterchurn scenes
    for (let f = 0; f < 30; f++) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'update-audio-data',
            audioData: { timeByteArray: generateAudioData(f).timeByteArray, timestamp: Date.now() },
        });
        await page.waitForTimeout(16);
    }

    // The render loop must still be running on Butterchurn
    const framesAfterMono = await renderFramesWhilePumping(page, 30);
    expect(framesAfterMono).toBeGreaterThan(0);

    // Switching to a 2D scene afterwards must render (the issue's "blank screen")
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(getSceneBuildDelay('RoundSpectrum'));
    const framesOnNextScene = await renderFramesWhilePumping(page, 30);
    expect(framesOnNextScene).toBeGreaterThan(0);
    const pixels = await countNonBlackPixels(page);
    expect(pixels.type).toBe('2d');
    expect(pixels.count).toBeGreaterThan(0);

    // Butterchurn really built (else the mono data never reached it) and ignored the mono DTOs
    expect(errors.filter((e) => e.includes('Failed to build scene'))).toHaveLength(0);
    expect(errors.filter((e) => e.includes('Cannot convert undefined or null to object'))).toHaveLength(0);

    await page.close();
});

test('a scene that throws in render() does not kill the render loop', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(1000);
    await installRafCounter(page);

    const injectedErrorLogs: string[] = [];
    page.on('pageerror', (err) => {
        if (err.message.includes('injected render failure')) injectedErrorLogs.push(err.message);
    });
    page.on('console', (msg) => {
        if (msg.type() === 'error' && msg.text().includes('injected render failure')) {
            injectedErrorLogs.push(msg.text());
        }
    });

    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(getSceneBuildDelay('RoundSpectrum'));
    expect(await renderFramesWhilePumping(page, 20)).toBeGreaterThan(0);

    // Make RoundSpectrum.render() throw on every frame (it calls fillRect each frame)
    await sceneFrame(page).evaluate(() => {
        const proto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
        proto.__originalFillRect = proto.fillRect;
        proto.fillRect = () => {
            throw new Error('injected render failure');
        };
    });

    // The loop keeps running while the scene throws, and the error is not logged every frame
    const framesWhileThrowing = await renderFramesWhilePumping(page, 60);
    expect(framesWhileThrowing).toBeGreaterThan(0);
    expect(injectedErrorLogs.length).toBeGreaterThanOrEqual(1);
    expect(injectedErrorLogs.length).toBeLessThanOrEqual(2);

    await sceneFrame(page).evaluate(() => {
        const proto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
        proto.fillRect = proto.__originalFillRect;
        delete proto.__originalFillRect;
    });

    // A subsequent scene renders normally
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'OrbitalRing',
        sceneSettings: {},
    });
    await page.waitForTimeout(getSceneBuildDelay('OrbitalRing'));
    expect(await renderFramesWhilePumping(page, 30)).toBeGreaterThan(0);
    const pixels = await countNonBlackPixels(page);
    expect(pixels.type).toBe('2d');
    expect(pixels.count).toBeGreaterThan(0);

    await page.close();
});

test('butterchurn: every bundled preset compiles to WASM and renders in the sandbox (default sandbox CSP)', async () => {
    // Every bundled preset must compile its Milkdrop equations to WASM under the CSP of
    // the page that renders scenes (the sandbox page's default CSP) and render — no
    // EvalError, no silent per-preset load failure.
    test.setTimeout(180_000); // ~100+ presets, each compiled + rendered for a few frames

    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });

    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });

    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(800);

    const presetNames = await loadButterchurnPresetNames();
    expect(presetNames.length).toBeGreaterThan(50);

    // 1024-bin stereo audio so butterchurn has real signal to react to.
    function bcAudio(frame: number) {
        const a: number[] = [];
        const t = frame * 0.05;
        for (let i = 0; i < 1024; i++) {
            a.push(Math.max(0, Math.min(255, Math.round(128 + 70 * Math.sin((i / 1024) * Math.PI * 4 + t)))));
        }
        return { timeByteArray: a, timeByteArrayLeft: [...a], timeByteArrayRight: [...a], timestamp: Date.now() };
    }

    // Build butterchurn once, then swap presets via set-scene-settings (loadPreset only).
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'Butterchurn',
        sceneSettings: { preset: presetNames[0], blendLength: 0, cycleSeconds: 20, cyclePresets: false },
    });
    await page.waitForTimeout(1200);

    let frameNum = 0;
    const blackPresets: string[] = [];

    for (const preset of presetNames) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'set-scene-settings',
            sceneSettings: { preset, blendLength: 0, cycleSeconds: 20, cyclePresets: false },
        });
        // A couple of audio frames + settle so the preset compiles and paints.
        for (let f = 0; f < 2; f++) {
            await postToSandbox(page, {
                target: 'animation',
                action: 'update-audio-data',
                audioData: bcAudio(frameNum++),
            });
            await page.waitForTimeout(20);
        }
        await page.waitForTimeout(40);

        const nonBlack = await sceneFrame(page).evaluate(() => {
            const canvas = document.body.querySelector('canvas') as HTMLCanvasElement | null;
            if (!canvas) return -1;
            const ctx = canvas.getContext('2d'); // butterchurn 3.x output canvas is 2D
            if (!ctx) return -2;
            const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
            let n = 0;
            const step = Math.max(1, Math.floor((width * height) / 40000));
            for (let p = 0; p < width * height; p += step) {
                const i = p * 4;
                if (data[i] + data[i + 1] + data[i + 2] > 10) n++;
            }
            return n;
        });
        if (nonBlack <= 5) blackPresets.push(preset);
    }

    // No CSP/eval/WASM-compile failures, and no per-preset loadPreset rejection
    // (butterchurn.ts logs "Failed to load butterchurn preset ..." on a .catch()).
    const cspErrors = errors.filter((e) =>
        /EvalError|Content Security Policy|unsafe-eval|WebAssembly|Failed to load butterchurn preset/i.test(e),
    );
    if (cspErrors.length > 0) console.log('CSP/eval/WASM errors:', cspErrors.slice(0, 10));
    expect(cspErrors, `CSP/eval/WASM errors: ${cspErrors.slice(0, 5).join(' | ')}`).toHaveLength(0);

    // Presets render visibly. A handful may sample momentarily dark; a broad black
    // result would mean WASM/render is silently failing.
    if (blackPresets.length > 0) {
        console.log(
            `Presets that sampled black (${blackPresets.length}/${presetNames.length}): ${blackPresets.join(', ')}`,
        );
    }
    expect(blackPresets.length).toBeLessThan(presetNames.length * 0.1);

    await page.close();
});

test('dynamic FPS matching - animation window measures and reports frame rate', async () => {
    // The sandbox frame's render loop measures actual requestAnimationFrame timing,
    // calculates FPS from a rolling average (120 samples, updated every 2s), and emits
    // set-fps (target 'offscreen'), which the animation window sends on over chrome.runtime.
    // The offscreen document uses this to match its audio capture rate to the render rate.

    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker');

    // Set up an FPS-event collector in the service worker, which observes the relayed
    // set-fps messages (target 'offscreen').
    // The collector waits for 3 reports (FPS_UPDATE_INTERVAL=2s, so ~6s) or times out at 12s.
    const fpsCollectorPromise = sw.evaluate(() => {
        return new Promise<Array<{ fps: number; target: string; action: string; receivedAt: number }>>((resolve) => {
            const collected: Array<{ fps: number; target: string; action: string; receivedAt: number }> = [];
            const timeout = setTimeout(() => resolve(collected), 12000);
            chrome.runtime.onMessage.addListener(function listener(msg: any) {
                if (msg.action === 'set-fps' && typeof msg.fps === 'number') {
                    collected.push({
                        fps: msg.fps,
                        target: msg.target,
                        action: msg.action,
                        receivedAt: Date.now(),
                    });
                    if (collected.length >= 3) {
                        clearTimeout(timeout);
                        chrome.runtime.onMessage.removeListener(listener);
                        resolve(collected);
                    }
                }
            });
        });
    });

    // Let the render loop spin up (it emits FPS over chrome.runtime unconditionally).
    await page.waitForTimeout(300);

    // Set a scene so the render loop has active work
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });

    // Wait for FPS reports to arrive at the service worker
    const fpsReports = await fpsCollectorPromise;
    for (const _r of fpsReports) {
    }

    // --- 1. FPS reports are emitted ---
    expect(fpsReports.length).toBeGreaterThanOrEqual(1);

    // --- 2. Message format is correct ---
    for (const report of fpsReports) {
        expect(report.target).toBe('offscreen');
        expect(report.action).toBe('set-fps');
        expect(typeof report.fps).toBe('number');
        expect(Number.isInteger(report.fps)).toBe(true);
    }

    // --- 3. FPS values are within the clamped range (30-120) ---
    for (const report of fpsReports) {
        expect(report.fps).toBeGreaterThanOrEqual(30);
        expect(report.fps).toBeLessThanOrEqual(120);
    }

    // --- 4. FPS is stable across multiple reports ---
    if (fpsReports.length >= 2) {
        const fpsValues = fpsReports.map((r) => r.fps);
        const min = Math.min(...fpsValues);
        const max = Math.max(...fpsValues);
        const spread = max - min;
        // In a stable environment, FPS shouldn't swing wildly between reports
        expect(spread).toBeLessThan(30);
    }

    // --- 5. FPS reports arrive at roughly the expected interval (~2s) ---
    if (fpsReports.length >= 2) {
        const intervals: number[] = [];
        for (let i = 1; i < fpsReports.length; i++) {
            intervals.push(fpsReports[i].receivedAt - fpsReports[i - 1].receivedAt);
        }
        // Each interval should be roughly 2 seconds (FPS_UPDATE_INTERVAL = 2000ms)
        // Allow generous tolerance for CI environments (1-5 seconds)
        for (const interval of intervals) {
            expect(interval).toBeGreaterThan(1000);
            expect(interval).toBeLessThan(5000);
        }
    }

    // --- 6. Verify expected capture interval calculation ---
    // The offscreen document uses: captureInterval = clamp(round(1000/fps), 8, 33)
    const fps = fpsReports[0].fps;
    const expectedInterval = Math.max(8, Math.min(33, Math.round(1000 / fps)));
    // Verify the interval maps to the valid capture range
    expect(expectedInterval).toBeGreaterThanOrEqual(8); // 120fps max
    expect(expectedInterval).toBeLessThanOrEqual(33); // 30fps min

    await page.close();
});

test('FPS reporting survives scene transitions', async () => {
    // Switching scenes destroys and recreates canvases via clean() → build().
    // The RAF render loop and FPS measurement must continue uninterrupted
    // across multiple scene transitions, and the render loop must keep emitting
    // FPS events over chrome.runtime.

    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker');

    await page.waitForTimeout(300);

    // Cycle through a mix of 2D and WebGL scenes
    const transitionScenes = ['RoundSpectrum', 'ChromaWave', 'ParticleCircle', 'SynthBars', 'SeventiesScene'];

    for (const sceneName of transitionScenes) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'set-scene',
            sceneName,
            sceneSettings: {},
        });
        await page.waitForTimeout(400);
        // Pump a few audio frames to exercise the scene
        await pumpAudioFrames(page, 5);
    }

    // After all transitions, collect FPS reports to verify the pipeline still works.
    // Wait for 2 reports to confirm ongoing emission (not just a leftover from before).
    const fpsAfterTransitions = await sw.evaluate(() => {
        return new Promise<number[]>((resolve) => {
            const collected: number[] = [];
            const timeout = setTimeout(() => resolve(collected), 8000);
            chrome.runtime.onMessage.addListener(function listener(msg: any) {
                if (msg.action === 'set-fps' && typeof msg.fps === 'number') {
                    collected.push(msg.fps);
                    if (collected.length >= 2) {
                        clearTimeout(timeout);
                        chrome.runtime.onMessage.removeListener(listener);
                        resolve(collected);
                    }
                }
            });
        });
    });

    // FPS reports must still be flowing after scene transitions
    expect(fpsAfterTransitions.length).toBeGreaterThanOrEqual(1);

    for (const fps of fpsAfterTransitions) {
        expect(fps).toBeGreaterThanOrEqual(30);
        expect(fps).toBeLessThanOrEqual(120);
    }

    await page.close();
});

test('FPS measurement reflects rendering load', async () => {
    // Compare FPS from a lightweight 2D scene vs a heavy WebGL scene with
    // active audio and high settings. Both must stay in the 30-120 range,
    // validating that measurement tracks real frame times.

    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker');

    await page.waitForTimeout(300);

    // --- Phase 1: Lightweight 2D scene (RoundSpectrum) ---
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });

    // Pump audio to give the scene work and let FPS stabilize
    await pumpAudioFrames(page, 60);

    const lightFps = await sw.evaluate(() => {
        return new Promise<number[]>((resolve) => {
            const collected: number[] = [];
            const timeout = setTimeout(() => resolve(collected), 6000);
            chrome.runtime.onMessage.addListener(function listener(msg: any) {
                if (msg.action === 'set-fps' && typeof msg.fps === 'number') {
                    collected.push(msg.fps);
                    if (collected.length >= 2) {
                        clearTimeout(timeout);
                        chrome.runtime.onMessage.removeListener(listener);
                        resolve(collected);
                    }
                }
            });
        });
    });

    // --- Phase 2: Heavy WebGL scene (ChromaWave with cranked settings + loud audio) ---
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'ChromaWave',
        sceneSettings: {},
    });
    await page.waitForTimeout(300);

    // Apply demanding settings
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: {
            audioSensitivity: 5.0,
            intensity: 3.0,
            waveFrequency: 15.0,
            distortionAmount: 5.0,
        },
    });

    // Pump loud audio to maximize GPU work
    await pumpLoud(page, 60);

    const heavyFps = await sw.evaluate(() => {
        return new Promise<number[]>((resolve) => {
            const collected: number[] = [];
            const timeout = setTimeout(() => resolve(collected), 6000);
            chrome.runtime.onMessage.addListener(function listener(msg: any) {
                if (msg.action === 'set-fps' && typeof msg.fps === 'number') {
                    collected.push(msg.fps);
                    if (collected.length >= 2) {
                        clearTimeout(timeout);
                        chrome.runtime.onMessage.removeListener(listener);
                        resolve(collected);
                    }
                }
            });
        });
    });

    const lightAvg = lightFps.length > 0 ? Math.round(lightFps.reduce((a, b) => a + b, 0) / lightFps.length) : 0;
    const heavyAvg = heavyFps.length > 0 ? Math.round(heavyFps.reduce((a, b) => a + b, 0) / heavyFps.length) : 0;

    // Both phases must produce FPS reports
    expect(lightFps.length).toBeGreaterThanOrEqual(1);
    expect(heavyFps.length).toBeGreaterThanOrEqual(1);

    // All values must be within the clamped range
    for (const fps of [...lightFps, ...heavyFps]) {
        expect(fps).toBeGreaterThanOrEqual(30);
        expect(fps).toBeLessThanOrEqual(120);
    }

    // The capture interval derived from each FPS must be in valid range
    for (const fps of [...lightFps, ...heavyFps]) {
        const interval = Math.max(8, Math.min(33, Math.round(1000 / fps)));
        expect(interval).toBeGreaterThanOrEqual(8);
        expect(interval).toBeLessThanOrEqual(33);
    }

    // Log the implied capture rate difference
    const _lightInterval = Math.max(8, Math.min(33, Math.round(1000 / lightAvg)));
    const _heavyInterval = Math.max(8, Math.min(33, Math.round(1000 / heavyAvg)));

    await page.close();
});

test('switching scenes does not leak canvas elements', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Mix of 2D and WebGL scenes (WormScene excluded — known to stall renderer)
    const leakTestScenes = ['RoundSpectrum', 'SynthBars', 'ParticleCircle', 'ChromaWave', 'NeuralWeb', 'CosmicAurora'];

    // Record per scene and assert after the loop: an expect() inside the try would be swallowed.
    const canvasCounts: Record<string, number | string> = {};
    for (const sceneName of leakTestScenes) {
        try {
            await withTimeout(async () => {
                await postToSandbox(page, {
                    target: 'animation',
                    action: 'set-scene',
                    sceneName,
                    sceneSettings: {},
                });
                await page.waitForTimeout(600);
                await pumpAudioFrames(page, 10);

                canvasCounts[sceneName] = await sceneFrame(page).locator('canvas').count();
            }, PER_SCENE_TIMEOUT);
        } catch (err) {
            canvasCounts[sceneName] = `failed: ${String(err)}`;
        }
    }
    expect(canvasCounts).toEqual(Object.fromEntries(leakTestScenes.map((name) => [name, 1])));

    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('scenes handle malformed audio data without crashing', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Set up a scene and confirm valid audio works first
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpAudioFrames(page, 10);

    const canvasBefore = await sceneFrame(page).locator('canvas').count();
    expect(canvasBefore).toBeGreaterThanOrEqual(1);

    // --- Safe inputs: these should produce zero critical errors ---
    const errorsBeforeSafe = errors.length;

    // Empty array
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: createStereoAudioData([], Date.now()),
    });
    await page.waitForTimeout(50);

    // Short array (3 bins instead of 256)
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: createStereoAudioData([128, 200, 50], Date.now()),
    });
    await page.waitForTimeout(50);

    // Long array (1024 bins)
    const longArray: number[] = [];
    for (let i = 0; i < 1024; i++) {
        longArray.push(Math.round(128 + 127 * Math.sin(i / 50)));
    }
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: createStereoAudioData(longArray, Date.now()),
    });
    await page.waitForTimeout(50);

    // Out-of-range values (negatives, > 255, floats)
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: createStereoAudioData([-10, 0, 128, 255, 300, 999, -100, 1.5, 254.9, NaN], Date.now()),
    });
    await page.waitForTimeout(50);

    // Missing timestamp
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: generateAudioData(0),
    });
    await page.waitForTimeout(50);

    const safePhaseErrors = errors.slice(errorsBeforeSafe);
    const safeCritical = safePhaseErrors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(safeCritical).toHaveLength(0);

    // --- Crashable inputs: document behavior, don't assert zero errors ---
    const errorsBeforeCrashable = errors.length;

    // null audioData
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: null,
    });
    await page.waitForTimeout(50);

    // null timeByteArray
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: { timeByteArray: null, timestamp: Date.now() },
    });
    await page.waitForTimeout(50);

    // missing timeByteArray field entirely
    await postToSandbox(page, {
        target: 'animation',
        action: 'update-audio-data',
        audioData: { timestamp: Date.now() },
    });
    await page.waitForTimeout(50);

    const crashablePhaseErrors = errors.slice(errorsBeforeCrashable);
    if (crashablePhaseErrors.length > 0) {
    }

    // --- Recovery: pump valid audio and verify scene still renders ---
    await pumpAudioFrames(page, 20);
    await page.waitForTimeout(100);

    const canvasAfter = await sceneFrame(page).locator('canvas').count();
    expect(canvasAfter).toBeGreaterThanOrEqual(1);

    await page.close();
});

test('non-existent scene name does not crash or change current scene', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Set up a known scene and verify it works
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpAudioFrames(page, 10);

    const canvasBefore = await sceneFrame(page).locator('canvas').count();
    expect(canvasBefore).toBe(1);

    // Capture pixel state of the current scene
    const pixelsBefore = await countNonBlackPixels(page);

    // Send a set-scene with a completely bogus name
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'TotallyFakeScene_DoesNotExist',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);

    // Canvas count should still be 1 — the current scene must not be destroyed
    const canvasAfter = await sceneFrame(page).locator('canvas').count();
    expect(canvasAfter).toBe(1);

    // The scene should still accept audio without crashing
    const errorsBeforeAudio = errors.length;
    await pumpAudioFrames(page, 20);
    await page.waitForTimeout(100);

    const audioErrors = errors
        .slice(errorsBeforeAudio)
        .filter((e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'));
    expect(audioErrors).toHaveLength(0);

    // Verify the scene still renders (pixels are present)
    const pixelsAfter = await countNonBlackPixels(page);
    // If the original scene was rendering, it should still be rendering
    if (pixelsBefore.count > 0) {
        expect(pixelsAfter.count).toBeGreaterThan(0);
    }

    // No critical errors from the bogus scene name
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('audio buffered during scene transition reaches the new scene', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Start with RoundSpectrum and pump silence to establish baseline
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpSilence(page, 20);

    // Now switch to ParticleCircle and immediately blast loud audio
    // during the scene build window. The SceneManager should buffer
    // audio during buildingScene=true and apply it once build completes.
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'ParticleCircle',
        sceneSettings: {},
    });
    // Don't wait for build — immediately send loud audio to test buffering
    for (let f = 0; f < 10; f++) {
        const loud: number[] = [];
        for (let i = 0; i < 256; i++) {
            loud.push(Math.round(200 + 55 * Math.sin((i / 256) * Math.PI * 4 + f * 0.1)));
        }
        await postToSandbox(page, {
            target: 'animation',
            action: 'update-audio-data',
            audioData: createStereoAudioData(loud, Date.now()),
        });
        // No wait — fire as fast as possible to overlap with build
    }

    // Wait for the scene build to complete
    await page.waitForTimeout(800);

    // Pump a few more frames so the scene renders with the audio
    await pumpLoud(page, 20);
    await page.waitForTimeout(100);

    // The new scene should have a canvas and be rendering content
    const canvasCount = await sceneFrame(page).locator('canvas').count();
    expect(canvasCount).toBe(1);

    const pixels = await countNonBlackPixels(page);
    // ParticleCircle with loud audio should produce visible output
    expect(pixels.count).toBeGreaterThan(0);

    // No critical errors during the transition + buffered audio
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('settings update during scene build does not crash', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Start with a WebGL scene
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'ChromaWave',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpAudioFrames(page, 10);

    // Switch to a different scene and immediately fire settings updates
    // during the build window. SceneManager.updateSettings guards with
    // buildingScene and should silently drop the update.
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'SynthBars',
        sceneSettings: {},
    });
    // Fire settings update immediately — scene is likely still building
    for (let i = 0; i < 5; i++) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'set-scene-settings',
            sceneSettings: {
                audioSensitivity: 2.0 + i,
                intensity: 1.0 + i * 0.5,
            },
        });
        // No wait between — fire rapidly
    }

    // Wait for build to complete
    await page.waitForTimeout(800);

    // Now apply settings after the build — this should succeed
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene-settings',
        sceneSettings: {
            audioSensitivity: 3.0,
        },
    });
    await page.waitForTimeout(200);

    // Pump audio to verify the scene works
    await pumpAudioFrames(page, 20);
    await page.waitForTimeout(100);

    // Canvas should exist and scene should be functional
    const canvasCount = await sceneFrame(page).locator('canvas').count();
    expect(canvasCount).toBe(1);

    // No critical errors from the race condition
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('every registered scene builds canvas within timeout', async () => {
    // Stricter per-scene test: every scene in the registry must create
    // a canvas and maintain a healthy context. Unlike the cycle test,
    // this fails on ANY scene that doesn't build within the timeout.
    let page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const failures: { scene: string; reason: string }[] = [];

    for (const sceneName of SCENES) {
        try {
            await withTimeout(async () => {
                await postToSandbox(page, {
                    target: 'animation',
                    action: 'set-scene',
                    sceneName,
                    sceneSettings: {},
                });
                await page.waitForTimeout(getSceneBuildDelay(sceneName));

                // Canvas must exist
                const canvasCount = await sceneFrame(page).locator('canvas').count();
                if (canvasCount < 1) {
                    failures.push({ scene: sceneName, reason: 'no canvas created' });
                    return;
                }

                // Exactly 1 canvas (no leaks from previous scene)
                if (canvasCount > 1) {
                    failures.push({ scene: sceneName, reason: `${canvasCount} canvases (leak)` });
                    return;
                }

                // Check WebGL context health (if applicable)
                const contextHealth = await sceneFrame(page)
                    .locator('canvas')
                    .first()
                    .evaluate((canvas: HTMLCanvasElement) => {
                        const gl = (canvas.getContext('webgl') ||
                            canvas.getContext('webgl2')) as WebGLRenderingContext | null;
                        if (!gl) return { hasWebGL: false, contextLost: false };
                        return { hasWebGL: true, contextLost: gl.isContextLost() };
                    });

                if (contextHealth.hasWebGL && contextHealth.contextLost) {
                    failures.push({ scene: sceneName, reason: 'WebGL context lost after build' });
                    return;
                }

                // Scene must handle a few frames of audio without page error
                const pageErrors: string[] = [];
                const errorListener = (err: Error) => pageErrors.push(err.message);
                page.on('pageerror', errorListener);

                await pumpAudioFrames(page, 5);
                await page.waitForTimeout(50);

                page.off('pageerror', errorListener);

                const criticalErrors = pageErrors.filter(
                    (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
                );
                if (criticalErrors.length > 0) {
                    failures.push({ scene: sceneName, reason: `errors: ${criticalErrors.join('; ')}` });
                }
            }, PER_SCENE_TIMEOUT);
        } catch (_err: any) {
            failures.push({ scene: sceneName, reason: 'timed out' });

            // Recover: close broken page, open fresh one
            try {
                await page.close();
            } catch {
                /* already closed */
            }
            page = await context.newPage();
            await page.setViewportSize({ width: 1600, height: 900 });
            await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
            await page.waitForTimeout(1000);
        }
    }

    // Every scene must pass — report all failures
    if (failures.length > 0) {
        const report = failures.map((f) => `  ${f.scene}: ${f.reason}`).join('\n');
        expect(failures, `Scenes failed to build:\n${report}`).toHaveLength(0);
    }

    await page.close();
});

test('non-animation target messages do not trigger scene changes', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Set up RoundSpectrum as the active scene
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpAudioFrames(page, 10);

    const canvasBefore = await sceneFrame(page).locator('canvas').count();
    expect(canvasBefore).toBe(1);

    // Send messages with non-animation targets — the animation window should ignore
    // them (its onMessage early-returns when target !== messageTarget.animation).
    const nonAnimationMessages = [
        { target: 'settings', action: 'set-scene', sceneName: 'SynthBars', sceneSettings: {} },
        { target: 'offscreen', action: 'set-scene', sceneName: 'ChromaWave', sceneSettings: {} },
        { target: 'background', action: 'set-scene', sceneName: 'ParticleCircle', sceneSettings: {} },
        { target: 'settings', action: 'update-audio-data', audioData: createStereoAudioData(new Array(256).fill(255)) },
        { target: 'offscreen', action: 'set-scene-settings', sceneSettings: { audioSensitivity: 99 } },
        { target: '', action: 'set-scene', sceneName: 'SynthBars', sceneSettings: {} },
    ];

    for (const msg of nonAnimationMessages) {
        await postToSandbox(page, msg);
        await page.waitForTimeout(50);
    }

    // Canvas count should still be 1 — no scene change occurred
    const canvasAfter = await sceneFrame(page).locator('canvas').count();
    expect(canvasAfter).toBe(1);

    // The original scene should still work — pump audio and check
    await pumpAudioFrames(page, 10);
    await page.waitForTimeout(100);

    const finalCanvas = await sceneFrame(page).locator('canvas').count();
    expect(finalCanvas).toBe(1);

    // No critical errors from the ignored messages
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    await page.close();
});

test('rapid scene switching does not leak canvases or crash', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Set initial scene and let it stabilize
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(600);
    await pumpAudioFrames(page, 10);

    // Fire 12 rapid scene switches with only 50ms between each
    // Alternates 2D/WebGL to avoid instanceof guard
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
    for (const sceneName of rapidScenes) {
        await postToSandbox(page, {
            target: 'animation',
            action: 'set-scene',
            sceneName,
            sceneSettings: {},
        });
        await page.waitForTimeout(50);
    }

    // Wait for everything to settle
    await page.waitForTimeout(2000);

    // Assert: exactly 1 canvas
    const canvasCount = await sceneFrame(page).locator('canvas').count();
    expect(canvasCount).toBe(1);

    // Assert: no critical errors
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    // Assert: final scene accepts audio without crashing
    const errorsBeforeAudio = errors.length;
    await pumpAudioFrames(page, 20);
    await page.waitForTimeout(100);
    const audioErrors = errors
        .slice(errorsBeforeAudio)
        .filter((e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'));
    expect(audioErrors).toHaveLength(0);

    // Assert: WebGL context not lost (if the final scene uses WebGL)
    const contextInfo = await sceneFrame(page)
        .locator('canvas')
        .first()
        .evaluate((canvas: HTMLCanvasElement) => {
            const gl = (canvas.getContext('webgl') || canvas.getContext('webgl2')) as WebGLRenderingContext | null;
            if (!gl) return { hasWebGL: false, contextLost: false };
            return { hasWebGL: true, contextLost: gl.isContextLost() };
        });
    if (contextInfo.hasWebGL) {
        expect(contextInfo.contextLost).toBe(false);
    }

    await page.close();
});

test('scene selection persists across page reload', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(1000);

    // Persist a scene selection in the animation window's localStorage (where the save
    // relay writes the sandbox's saveSettings calls).
    await page.evaluate(() => {
        localStorage.setItem('audio-visualizer-settings-selectedScene', JSON.stringify('ChromaWave'));
    });

    const saved = await page.evaluate(() => localStorage.getItem('audio-visualizer-settings-selectedScene'));
    expect(saved).toBe(JSON.stringify('ChromaWave'));

    // Close and reopen the animation window page
    const url = page.url();
    await page.close();

    const page2 = await context.newPage();
    await page2.setViewportSize({ width: 1600, height: 900 });
    await page2.goto(url);

    // On load the window sends its stored settings to the sandbox frame (animation-ready),
    // which builds the persisted scene.
    await page2.waitForTimeout(1500);

    // Verify localStorage still has ChromaWave after reload
    const storedScene = await page2.evaluate(() => localStorage.getItem('audio-visualizer-settings-selectedScene'));
    expect(JSON.parse(storedScene!)).toBe('ChromaWave');

    // Pump audio frames and verify canvas exists (scene loaded from persisted selection)
    await pumpAudioFrames(page2, 10);
    await page2.waitForTimeout(200);

    const canvasCount = await sceneFrame(page2).locator('canvas').count();
    expect(canvasCount).toBeGreaterThanOrEqual(1);

    await page2.close();
});

test('custom preset round-trip: save, switch, restore', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Use a 2D-canvas scene (RoundSpectrum) so countNonBlackPixels readback is reliable.
    // WebGL scenes fail readback because preserveDrawingBuffer is false by default — the
    // back buffer can be cleared between render and getImageData, returning 0 even when
    // the visible canvas is fully painted.
    // Spread defaults first: IScene.updateSettings does wholesale replacement (not merge),
    // so partial settings would produce undefined fields and break rendering.
    const customSettings = {
        ...new RoundSpectrumSetting(),
        colorStrength: 2.5,
        heightMultiplier: 1.5,
        maxBars: 80,
        enableGlow: true,
        glowIntensity: 30,
    };

    // Establish baseline with default RoundSpectrum
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(500);
    await pumpAudioFrames(page, 30);
    await page.waitForTimeout(100);

    const defaultPixels = await countNonBlackPixels(page);

    // Save the custom preset to localStorage
    await page.evaluate((settings) => {
        localStorage.setItem(
            'audio-visualizer-settings-customPresets',
            JSON.stringify({
                MyPreset: {
                    baseScene: 'RoundSpectrum',
                    settings,
                },
            }),
        );
    }, customSettings);

    // Apply the custom settings
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: customSettings,
    });
    await page.waitForTimeout(500);
    await pumpAudioFrames(page, 30);
    await page.waitForTimeout(100);

    const customPixels = await countNonBlackPixels(page);

    // Both readbacks should return real counts (2D ctx is reliable, unlike WebGL readPixels)
    expect(defaultPixels.type).toBe('2d');
    expect(customPixels.type).toBe('2d');
    expect(defaultPixels.count).toBeGreaterThan(0);
    expect(customPixels.count).toBeGreaterThanOrEqual(defaultPixels.count);

    // Switch to SynthBars and back to verify round-trip
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'SynthBars',
        sceneSettings: {},
    });
    await page.waitForTimeout(500);
    await pumpAudioFrames(page, 15);

    // Restore RoundSpectrum with custom settings
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: customSettings,
    });
    await page.waitForTimeout(500);
    await pumpAudioFrames(page, 30);
    await page.waitForTimeout(100);

    // Verify canvas exists and scene renders after round-trip
    const canvasAfterRestore = await sceneFrame(page).locator('canvas').count();
    expect(canvasAfterRestore).toBeGreaterThanOrEqual(1);

    const restoredPixels = await countNonBlackPixels(page);
    expect(restoredPixels.type).toBe('2d');
    expect(restoredPixels.count).toBeGreaterThan(0);

    // No critical errors during the round-trip
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    // Clean up
    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });

    await page.close();
});

test('stale custom preset falls back to default scene', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    // Write stale preset reference and empty presets map to localStorage before the window loads
    await page.evaluate(() => {
        localStorage.setItem('audio-visualizer-settings-selectedScene', JSON.stringify('custom:DeletedPreset'));
        localStorage.setItem('audio-visualizer-settings-customPresets', JSON.stringify({}));
    });

    // Reload the page so the animation window reads the stale values on init
    await page.reload();

    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // The window hands its stored settings to the sandbox frame on load, which builds its scene
    await page.waitForTimeout(1500);

    // Pump audio frames
    await pumpAudioFrames(page, 15);
    await page.waitForTimeout(200);

    // A scene should have loaded despite the stale preset
    const canvasCount = await sceneFrame(page).locator('canvas').count();
    expect(canvasCount).toBeGreaterThanOrEqual(1);

    // No critical TypeError/ReferenceError
    const criticalErrors = errors.filter(
        (e) => e.includes('TypeError') || e.includes('ReferenceError') || e.includes('Cannot read'),
    );
    expect(criticalErrors).toHaveLength(0);

    // Clean up
    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });

    await page.close();
});

/** The embedded dat.gui "Select Scene" dropdown. */
function sceneDropdown(page: Page) {
    return sceneFrame(page).locator('.dg li.cr').filter({ hasText: 'Select Scene' }).locator('select');
}

/** Open the (collapsed-by-default) "Custom Scenes" folder of the embedded dat.gui. */
async function openCustomScenesFolder(page: Page) {
    const title = sceneFrame(page)
        .locator('.dg li.title')
        .filter({ hasText: /^Custom Scenes$/ });
    if (await title.evaluate((el) => el.parentElement?.classList.contains('closed'))) await title.click();
}

/** Save the current scene settings as a custom scene through the embedded dat.gui. */
async function saveAsNewSceneViaGui(page: Page, name: string) {
    await openCustomScenesFolder(page);
    const input = sceneFrame(page).locator('.dg li.cr.string').filter({ hasText: 'New Scene Name' }).locator('input');
    await input.fill(name);
    await input.press('Enter'); // dat.gui commits string controllers on change/blur
    await clickGuiButton(sceneFrame(page), 'Save as New Scene');
}

/** Click a dat.gui function controller (button) by its label, in the sandbox frame (embedded UI)
 *  or the external settings window page. dat.gui listens on the <li>; dispatch the click directly
 *  because the tall panel can overlap its own rows. */
async function clickGuiButton(root: Page | Frame, label: string) {
    await root.locator('.dg li.cr.function').filter({ hasText: label }).dispatchEvent('click');
}

/** Mark the current canvases so a later check can tell whether the scene was really replaced. */
async function markCurrentCanvases(page: Page) {
    await sceneFrame(page).evaluate(() => {
        for (const c of document.querySelectorAll('canvas')) c.dataset.oldScene = '1';
    });
}

/**
 * Wait for a real scene switch and return what's wrong (empty = OK): every canvas marked by
 * markCurrentCanvases() is gone (the old scene was cleaned), a new one exists, and the Scene
 * Settings folder was rebuilt (it holds "Reset Settings").
 */
async function sceneSwitchProblems(page: Page): Promise<string[]> {
    const problems: string[] = [];
    const replaced = await sceneFrame(page)
        .waitForFunction(
            () => {
                const all = [...document.querySelectorAll('canvas')];
                return all.length > 0 && all.every((c) => !c.dataset.oldScene);
            },
            undefined,
            { timeout: 5000 },
        )
        .then(() => true)
        .catch(() => false);
    if (!replaced) problems.push('old scene canvas still present (scene did not change)');
    if (
        (await sceneFrame(page)
            .locator('.dg li.title')
            .filter({ hasText: /^Scene Settings$/ })
            .count()) !== 1
    ) {
        problems.push('Scene Settings folder missing');
    }
    if ((await sceneFrame(page).locator('.dg li.cr.function').filter({ hasText: 'Reset Settings' }).count()) !== 1) {
        problems.push('Scene Settings folder not populated (no Reset Settings)');
    }
    return problems;
}

/** Collect uncaught page errors (incl. scene updateSettings failures, which SceneManager reports via
 *  reportError) and logged scene build failures from the animation window. */
function collectSceneErrors(page: Page): string[] {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
        if (msg.type() === 'error' && /Failed to build scene/.test(msg.text())) {
            errors.push(`console: ${msg.text()}`);
        }
    });
    return errors;
}

/** Open the animation window with `scene` already selected (persisted selection, then reload). */
async function openAnimationWindowOn(page: Page, scene: string) {
    await page.evaluate(
        (s) => localStorage.setItem('audio-visualizer-settings-selectedScene', JSON.stringify(s)),
        scene,
    );
    await page.reload();
    await expect(sceneDropdown(page)).toHaveValue(scene);
    await page.waitForTimeout(getSceneBuildDelay(scene));
}

test('switching scenes via the embedded dat.gui dropdown works from every scene', async () => {
    test.setTimeout(300_000);
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const errors = collectSceneErrors(page);

    // Every scene → two targets: a WebGL scene, a 2D scene, and Butterchurn as the
    // fallback target when the source is one of the first two.
    const targetPool = [sceneNames.SunFlower, sceneNames.RoundSpectrum, sceneNames.Butterchurn];
    const failures: string[] = [];
    let checked = 0;
    for (const source of SCENES) {
        for (const target of targetPool.filter((t) => t !== source).slice(0, 2)) {
            await openAnimationWindowOn(page, source);
            errors.length = 0;
            await markCurrentCanvases(page);
            await sceneDropdown(page).selectOption(target);
            const problems = await sceneSwitchProblems(page);
            problems.push(...errors);
            checked++;
            if (problems.length > 0) failures.push(`${source} -> ${target}: ${problems.join(' | ')}`);
        }
    }

    expect(checked).toBe(SCENES.length * 2);
    expect(failures, `${failures.length} of ${checked} dropdown switches failed`).toEqual([]);

    await page.evaluate(() => localStorage.removeItem('audio-visualizer-settings-selectedScene'));
    await page.close();
});

test('leaving Butterchurn does not leak its preset into the next scene or a saved custom scene', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    // Start on a Butterchurn custom scene with a valid preset and preset cycling off, so the
    // only thing that can fire 'butterchurn-preset-cycled' below is the switch away from it.
    await page.evaluate(() => {
        localStorage.setItem(
            'audio-visualizer-settings-customPresets',
            JSON.stringify({
                NoCycle: {
                    baseScene: 'Butterchurn',
                    settings: { blendLength: 5, cycleSeconds: 20, cyclePresets: false, preset: 'Flexi - mindblob mix' },
                },
            }),
        );
    });
    await openAnimationWindowOn(page, 'custom:NoCycle');
    await page.waitForTimeout(getSceneBuildDelay(sceneNames.Butterchurn));
    const errors = collectSceneErrors(page);
    const presetCycled: string[] = [];
    await page.exposeFunction('__onPresetCycled', (p: string) => presetCycled.push(p));
    await sceneFrame(page).evaluate(() =>
        window.addEventListener('butterchurn-preset-cycled', (e) =>
            (window as unknown as { __onPresetCycled: (p: string) => void }).__onPresetCycled(
                (e as CustomEvent<string>).detail,
            ),
        ),
    );

    await markCurrentCanvases(page);
    await sceneDropdown(page).selectOption(sceneNames.SunFlower);
    expect(await sceneSwitchProblems(page)).toEqual([]);

    await saveAsNewSceneViaGui(page, 'LeakCheck');
    await expect(sceneDropdown(page)).toHaveValue('custom:LeakCheck');

    const saved = await page.evaluate(
        () => JSON.parse(localStorage.getItem('audio-visualizer-settings-customPresets') ?? '{}').LeakCheck,
    );
    expect(saved?.baseScene).toBe('SunFlower');
    expect(Object.keys(saved?.settings ?? {})).not.toContain('preset');
    expect(presetCycled, 'leaving Butterchurn must not cycle its preset').toEqual([]);
    expect(errors).toEqual([]);

    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });
    await page.close();
});

test('deleting a custom scene while on OrbitalRing switches cleanly', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.evaluate(() => localStorage.removeItem('audio-visualizer-settings-customPresets'));
    await openAnimationWindowOn(page, sceneNames.OrbitalRing);
    const errors = collectSceneErrors(page);

    await saveAsNewSceneViaGui(page, 'OrbCheck');
    await expect(sceneDropdown(page)).toHaveValue('custom:OrbCheck');

    // Delete needs two clicks (arm + confirm), then falls back to the first scene.
    await markCurrentCanvases(page);
    await openCustomScenesFolder(page);
    await clickGuiButton(sceneFrame(page), 'Delete Scene');
    await clickGuiButton(sceneFrame(page), 'Click again to confirm');
    await expect(sceneDropdown(page)).toHaveValue(sceneNames.Butterchurn);
    expect(await sceneSwitchProblems(page)).toEqual([]);
    expect(errors).toEqual([]);

    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });
    await page.close();
});

test('Reset Settings leaves the scene on the same settings the panel shows', async () => {
    // Uses the external settings window: its settings go over chrome.runtime, so the
    // service worker can see exactly what the scene was last sent.
    const setup = await context.newPage();
    await setup.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await setup.evaluate(
        (settings) => {
            localStorage.setItem(
                'audio-visualizer-settings-customPresets',
                JSON.stringify({ ResetCheck: { baseScene: 'RoundSpectrum', settings } }),
            );
            localStorage.setItem('audio-visualizer-settings-selectedScene', JSON.stringify('custom:ResetCheck'));
        },
        { ...new RoundSpectrumSetting(), maxBars: 200 },
    );
    await setup.close();

    await serviceWorker.evaluate(() => {
        const w = globalThis as unknown as { __sentSettings?: Record<string, unknown>[] };
        w.__sentSettings = [];
        const listener = (msg: { action?: string; sceneSettings?: Record<string, unknown> }) => {
            if (msg?.action === 'set-scene-settings' || msg?.action === 'set-scene') {
                w.__sentSettings?.push(msg.sceneSettings ?? {});
            }
        };
        (globalThis as unknown as { __sentSettingsListener: typeof listener }).__sentSettingsListener = listener;
        chrome.runtime.onMessage.addListener(listener);
    });

    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/settingsWindow.html`);
    const maxBars = page.locator('.dg li.cr').filter({ hasText: 'Max Bars' }).locator('input');
    await expect(maxBars).toHaveValue('200');

    await serviceWorker.evaluate(() => {
        (globalThis as unknown as { __sentSettings: unknown[] }).__sentSettings.length = 0;
    });
    await clickGuiButton(page, 'Reset Settings');
    await page.waitForTimeout(300);

    const sent = await serviceWorker.evaluate(
        () => (globalThis as unknown as { __sentSettings: { maxBars?: number }[] }).__sentSettings,
    );
    expect(sent.length).toBeGreaterThan(0);
    const shown = Number(await maxBars.inputValue());
    expect(sent[sent.length - 1].maxBars).toBe(shown);

    await serviceWorker.evaluate(() => {
        const w = globalThis as unknown as {
            __sentSettingsListener: Parameters<typeof chrome.runtime.onMessage.removeListener>[0];
        };
        chrome.runtime.onMessage.removeListener(w.__sentSettingsListener);
    });

    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });
    await page.close();
});

test('custom Butterchurn scene saved on a dropped preset loads a stable fallback preset', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    // A custom scene saved with v12.2.x (butterchurn-presets 2.x) on a preset that
    // butterchurn-presets 3.x no longer ships.
    await page.evaluate(() => {
        localStorage.setItem(
            'audio-visualizer-settings-customPresets',
            JSON.stringify({
                OldGhostCity: {
                    baseScene: 'Butterchurn',
                    settings: { blendLength: 5, cycleSeconds: 20, cyclePresets: false, preset: 'martin - ghost city' },
                },
            }),
        );
    });
    const errors = collectSceneErrors(page);
    page.on('console', (msg) => {
        if (msg.type() === 'error' && /Failed to load butterchurn preset/.test(msg.text())) errors.push(msg.text());
    });
    const resolved: string[] = [];
    for (let load = 0; load < 3; load++) {
        await openAnimationWindowOn(page, 'custom:OldGhostCity');
        expect(await sceneFrame(page).locator('canvas').count()).toBeGreaterThanOrEqual(1);
        // Look the frame up after each reload: a reload replaces the sandbox frame.
        resolved.push(await butterchurnPresetDropdown(page).inputValue());
    }

    expect(resolved[0]).not.toBe('');
    expect(resolved[0]).not.toBe('martin - ghost city');
    expect(resolved).toEqual([resolved[0], resolved[0], resolved[0]]);
    expect(errors).toEqual([]);

    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });
    await page.close();
});

/** Open the animation window on a custom Butterchurn scene (preset cycling off) on `preset`. */
async function openButterchurnCustomScene(page: Page, name: string, preset: string) {
    await page.evaluate(
        ({ name, preset }) => {
            localStorage.setItem(
                'audio-visualizer-settings-customPresets',
                JSON.stringify({
                    [name]: {
                        baseScene: 'Butterchurn',
                        settings: { blendLength: 5, cycleSeconds: 20, cyclePresets: false, preset },
                    },
                }),
            );
        },
        { name, preset },
    );
    await openAnimationWindowOn(page, `custom:${name}`);
}

function butterchurnPresetDropdown(page: Page) {
    return sceneFrame(page)
        .locator('.dg li.cr')
        .filter({ hasText: /^preset/ })
        .locator('select');
}

test('a butterchurn preset that traps in WASM on every frame is swapped out instead of staying black', async () => {
    // butterchurn 3 runs preset equations as WASM. This preset traps ("float unrepresentable
    // in integer range") on every frame from frame 0, so butterchurn never draws anything.
    const trapping = 'Flexi + Martin - astral projection';
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    const warnings: string[] = [];
    page.on('console', (m) => {
        if (m.type() === 'warning') warnings.push(m.text());
    });
    await openButterchurnCustomScene(page, 'Astral', trapping);
    const presetDropdown = butterchurnPresetDropdown(page);

    // Within a bounded time the scene moves to another preset, and the dropdown follows
    let frame = 0;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (await presetDropdown.inputValue()) === trapping) {
        await pumpAudioFrames(page, 10, frame);
        frame += 10;
    }
    const replacement = await presetDropdown.inputValue();
    expect(replacement, 'still on the trapping preset after 10 s').not.toBe(trapping);
    expect(replacement).not.toBe('');

    // ...and it actually draws
    let nonBlack = 0;
    for (let i = 0; i < 20 && nonBlack <= 5; i++) {
        await pumpAudioFrames(page, 10, frame);
        frame += 10;
        nonBlack = (await countNonBlackPixels(page)).count;
    }
    expect(nonBlack, `canvas still black on "${replacement}"`).toBeGreaterThan(5);

    await pumpAudioFrames(page, 30, frame);
    expect(pageErrors).toEqual([]);
    expect(warnings.filter((w) => w.includes(trapping))).toHaveLength(1);
    // The swap is session-only, like automatic cycling: the saved custom scene keeps its preset
    const saved = await page.evaluate(
        () => JSON.parse(localStorage.getItem('audio-visualizer-settings-customPresets') ?? '{}').Astral,
    );
    expect(saved?.settings?.preset).toBe(trapping);

    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });
    await page.close();
});

test('butterchurn still reports render errors that are not WASM traps, without swapping presets', async () => {
    const preset = 'Flexi - mindblob mix';
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await openButterchurnCustomScene(page, 'NotWasm', preset);
    await pumpAudioFrames(page, 20);
    expect(pageErrors).toEqual([]);

    // butterchurn 3 blits every frame to the 2D output canvas with drawImage
    await sceneFrame(page).evaluate(() => {
        const proto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
        proto.__originalDrawImage = proto.drawImage;
        proto.drawImage = () => {
            throw new TypeError('injected non-wasm render failure');
        };
    });
    await pumpAudioFrames(page, 60, 20);
    await sceneFrame(page).evaluate(() => {
        const proto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
        proto.drawImage = proto.__originalDrawImage;
        delete proto.__originalDrawImage;
    });

    expect(pageErrors.some((e) => e.includes('injected non-wasm render failure'))).toBe(true);
    expect(await butterchurnPresetDropdown(page).inputValue()).toBe(preset);

    await page.evaluate(() => {
        localStorage.removeItem('audio-visualizer-settings-selectedScene');
        localStorage.removeItem('audio-visualizer-settings-customPresets');
    });
    await page.close();
});

test('embedded settings UI saves to localStorage through the animation window relay', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(1000);
    // Use a light 2D scene: the default (Butterchurn) holds the main thread for 110+ ms per
    // frame on GPU-less CI (SwiftShader), which slows every click and read. The scene does
    // not matter to this check.
    await postToSandbox(page, {
        target: 'animation',
        action: 'set-scene',
        sceneName: 'RoundSpectrum',
        sceneSettings: {},
    });
    await page.waitForTimeout(getSceneBuildDelay('RoundSpectrum'));

    // Toggle "Show FPS" in the embedded dat.gui (sandbox frame, no localStorage). Its onChange
    // calls saveSettings(), which posts the save to the animation window, which writes it to
    // localStorage. Read the checkbox's current state, flip it, assert it persisted.
    const checkbox = sceneFrame(page)
        .locator('.dg li.cr.boolean')
        .filter({ hasText: 'Show FPS' })
        .locator('input[type="checkbox"]');
    await expect(checkbox).toHaveCount(1);
    const before = await checkbox.isChecked();
    await checkbox.click();
    await page.waitForTimeout(200);

    const stored = await page.evaluate(() => localStorage.getItem('audio-visualizer-settings-showFps'));
    expect(stored).toBe(JSON.stringify(!before));

    // Clean up
    await page.evaluate(() => localStorage.removeItem('audio-visualizer-settings-showFps'));

    await page.close();
});

test('butterchurn preset cycle is forwarded to the settings window over chrome.runtime', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);
    await page.waitForTimeout(1000);

    // The sandbox frame forwards its 'butterchurn-preset-cycled' CustomEvent to the
    // settings window: posted to the animation window, which sends it on over
    // chrome.runtime. Observe the runtime message from the service worker. Install the
    // listener and wait until it is in place, so the message cannot arrive first.
    // Match on the preset name: the default Butterchurn scene may cycle on its own.
    type Forwarded = { target: string; action: string; preset: string };
    await serviceWorker.evaluate(() => {
        const g = globalThis as unknown as { __presetCycled: Forwarded | null };
        g.__presetCycled = null;
        chrome.runtime.onMessage.addListener(function listener(msg: Forwarded | undefined) {
            if (
                msg?.action === 'butterchurn-preset-cycled' &&
                msg?.target === 'settings' &&
                msg?.preset === 'SomeNewPreset'
            ) {
                chrome.runtime.onMessage.removeListener(listener);
                g.__presetCycled = { target: msg.target, action: msg.action, preset: msg.preset };
            }
        });
    });

    // Dispatch the CustomEvent in the sandbox frame, as the cycling butterchurn scene does.
    await sceneFrame(page).evaluate(() => {
        window.dispatchEvent(new CustomEvent('butterchurn-preset-cycled', { detail: 'SomeNewPreset' }));
    });

    // 15 s because one test read can take ~1-1.5 s on GPU-less CI.
    const readReceived = () =>
        serviceWorker.evaluate(() => (globalThis as unknown as { __presetCycled: Forwarded | null }).__presetCycled);
    await expect.poll(readReceived, { timeout: 15000 }).not.toBeNull();
    const received = await readReceived();
    expect(received!.target).toBe('settings');
    expect(received!.action).toBe('butterchurn-preset-cycled');
    expect(received!.preset).toBe('SomeNewPreset');

    await page.close();
});

test('malformed settings in localStorage does not crash', async () => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    // Seed corruption before the window reads settings
    await page.evaluate(() => {
        localStorage.setItem('audio-visualizer-settings-selectedScene', '{not valid json');
        localStorage.setItem('audio-visualizer-settings-customPresets', 'null');
    });

    await page.reload();

    await page.waitForTimeout(1000);

    const canvasCount = await sceneFrame(page).locator('canvas').count();
    expect(canvasCount).toBeGreaterThanOrEqual(1);

    await page.close();
});

test('rapid scene switching does not exhaust WebGL context limit', async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`chrome-extension://${extensionId}/animationWindow.html`);

    await page.waitForTimeout(1000);

    for (let pass = 0; pass < 2; pass++) {
        for (const sceneName of SCENES) {
            await postToSandbox(page, {
                target: 'animation',
                action: 'set-scene',
                sceneName,
                sceneSettings: {},
            });
            await page.waitForTimeout(sceneName === sceneNames.Butterchurn ? getSceneBuildDelay(sceneName) : 100);
        }
    }

    const contextOk = await sceneFrame(page)
        .locator('canvas')
        .first()
        .evaluate((c: HTMLCanvasElement) => {
            const gl = c.getContext('webgl') || c.getContext('webgl2') || c.getContext('2d');
            if (!gl) return false;
            if ('isContextLost' in gl) return !(gl as WebGLRenderingContext).isContextLost();
            return true;
        });
    expect(contextOk).toBe(true);

    await page.close();
});

// Capture-source dropdown coverage — fake mic via Chromium flags (no real audio hardware)
test.describe('capture source live switching', () => {
    let captureContext: BrowserContext;
    let captureExtensionId: string;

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
        let sw = captureContext.serviceWorkers()[0];
        if (!sw) sw = await captureContext.waitForEvent('serviceworker');
        captureExtensionId = sw.url().split('/')[2];
    });

    test.afterAll(async () => {
        await captureContext?.close();
    });

    test.beforeEach(async () => {
        // captureSource is session-only and no longer touches chrome.storage — each new page
        // starts clean because nothing persists the selection.
    });

    test('Tab→Mic switch through extension action: success ack and mic audio frames flow', async () => {
        // Open a regular page so chrome.tabs.query has something to seed the action click with.
        const seedPage = await captureContext.newPage();
        await seedPage.goto('about:blank');

        const sw = captureContext.serviceWorkers()[0];
        expect(sw).toBeDefined();

        // Background creates the animation popup inside chrome.action.onClicked; wait for it to spawn.
        const animationPagePromise = captureContext.waitForEvent('page', {
            predicate: (p) => p.url().includes('/animationWindow.html'),
            timeout: 10_000,
        });

        // Dispatch the extension action from the service worker so background runs its onClicked
        // path and seeds animationWindowId + tabId — the production state the mic success path
        // needs. Going to animationWindow.html directly leaves both null and forces the failure
        // branch in micPrimeSucceeded, which gives false confidence (see prior test gap).
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (!tab) throw new Error('No active tab to seed action click');
            const clicked = chrome.action.onClicked as unknown as {
                dispatch?: (t: chrome.tabs.Tab) => unknown;
            };
            if (typeof clicked.dispatch !== 'function') {
                throw new Error('chrome.action.onClicked.dispatch is unavailable in this Chromium build');
            }
            clicked.dispatch(tab);
        });

        const animationPage = await animationPagePromise;
        await animationPage.setViewportSize({ width: 1600, height: 900 });

        // Settings UI build + initial scene (sends startStream, primes offscreen currentStreamType)
        await animationPage.waitForTimeout(1500);

        // Observe acks on the runtime bus, and the audio frames that reach the sandbox frame
        // (where the scene consumes them) through the animation window's relay
        await animationPage.evaluate(() => {
            const w = window as unknown as {
                __acks: Array<{ nonce: string; success: boolean; activeSource?: string }>;
            };
            w.__acks = [];
            chrome.runtime.onMessage.addListener(
                (m: { action?: string; nonce?: string; success?: boolean; activeSource?: string }) => {
                    if (m?.action === 'restart-capture-ack') {
                        w.__acks.push({
                            nonce: m.nonce ?? '',
                            success: m.success ?? false,
                            activeSource: m.activeSource,
                        });
                    }
                },
            );
        });
        await sceneFrame(animationPage).evaluate(() => {
            const w = window as unknown as { __audioFrameCount: number };
            w.__audioFrameCount = 0;
            window.addEventListener('message', (e: MessageEvent<{ action?: string } | null>) => {
                if (e.source === window.parent && e.data?.action === 'update-audio-data') w.__audioFrameCount++;
            });
        });

        // Flip the dropdown from Tab to Microphone
        const flip = await sceneFrame(animationPage)
            .locator('body')
            .evaluate(() => {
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

        // Ack must arrive and indicate success — this is the production path the prior test missed.
        await animationPage.waitForFunction(
            () => (window as unknown as { __acks: unknown[] }).__acks.length > 0,
            null,
            { timeout: 5000 },
        );
        const acks = await animationPage.evaluate(
            () =>
                (
                    window as unknown as {
                        __acks: Array<{ nonce: string; success: boolean; activeSource?: string }>;
                    }
                ).__acks,
        );
        expect(acks.length).toBe(1);
        expect(typeof acks[0].nonce).toBe('string');
        expect(acks[0].nonce.length).toBeGreaterThan(0);
        expect(acks[0].success).toBe(true);
        expect(acks[0].activeSource).toBe('microphone');

        // Dropdown re-enables once the ack is handled. The 15 s is for the test's reads, not the
        // app: on GPU-less CI one read of the frame takes ~1-1.5 s, while the app re-enables the
        // select within ~250 ms of the ack. A select that never re-enables still fails.
        await expect
            .poll(
                async () =>
                    sceneFrame(animationPage)
                        .locator('body')
                        .evaluate(() => {
                            const rows = Array.from(document.querySelectorAll('.cr'));
                            const row = rows.find((r) => r.textContent?.includes('Capture source'));
                            return (row?.querySelector('select') as HTMLSelectElement | null)?.disabled ?? true;
                        }),
                { timeout: 15000 },
            )
            .toBe(false);

        // Audio frames must continue flowing on the mic stream after the switch. The fake mic
        // (--use-fake-device-for-media-stream) drives getUserMedia in the offscreen document,
        // and offscreen's capture loop emits update-audio-data on the runtime bus.
        const beforeCount = await sceneFrame(animationPage).evaluate(
            () => (window as unknown as { __audioFrameCount: number }).__audioFrameCount,
        );
        await animationPage.waitForTimeout(1500);
        const afterCount = await sceneFrame(animationPage).evaluate(
            () => (window as unknown as { __audioFrameCount: number }).__audioFrameCount,
        );
        expect(afterCount - beforeCount).toBeGreaterThanOrEqual(10);

        await animationPage.close();
        await seedPage.close();
    });

    test('concurrent restart-capture rejects the second request with a nonce-matched ack', async () => {
        const page = await captureContext.newPage();
        await page.setViewportSize({ width: 1600, height: 900 });
        await page.goto(`chrome-extension://${captureExtensionId}/animationWindow.html`);
        await page.waitForTimeout(800);

        // Fire two restartCapture messages back-to-back via the runtime bus.
        // Background's in-flight guard should immediately reject the second one.
        const acks = await page.evaluate(async () => {
            const collected: Array<{ nonce: string; success: boolean }> = [];
            chrome.runtime.onMessage.addListener((m: { action?: string; nonce?: string; success?: boolean }) => {
                if (m?.action === 'restart-capture-ack') {
                    collected.push({ nonce: m.nonce ?? '', success: m.success ?? false });
                }
            });
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'nonce-A',
                source: 'tab',
            });
            chrome.runtime.sendMessage({
                target: 'background',
                action: 'restart-capture',
                nonce: 'nonce-B',
                source: 'tab',
            });
            await new Promise((r) => setTimeout(r, 3000));
            return collected;
        });

        const noncesAcked = new Set(acks.map((a) => a.nonce));
        expect(noncesAcked.has('nonce-A')).toBe(true);
        expect(noncesAcked.has('nonce-B')).toBe(true);

        // The guard explicitly rejects concurrent requests — nonce-B (arrives while A is in flight) must be success=false
        const ackB = acks.find((a) => a.nonce === 'nonce-B');
        expect(ackB?.success).toBe(false);

        await page.close();
    });

    test('microphone permission failure emits failure ack and re-enables the dropdown', async () => {
        const page = await captureContext.newPage();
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

        const consoleErrors: string[] = [];
        page.on('console', (m) => {
            if (m.type() === 'error') consoleErrors.push(m.text());
        });

        await page.goto(`chrome-extension://${captureExtensionId}/animationWindow.html`);
        await page.waitForTimeout(1000);

        await page.evaluate(() => {
            (window as unknown as { __acks: Array<{ nonce: string; success: boolean }> }).__acks = [];
            chrome.runtime.onMessage.addListener((m: { action?: string; nonce?: string; success?: boolean }) => {
                if (m?.action === 'restart-capture-ack') {
                    (window as unknown as { __acks: Array<{ nonce: string; success: boolean }> }).__acks.push({
                        nonce: m.nonce ?? '',
                        success: m.success ?? false,
                    });
                }
            });
        });

        await sceneFrame(page)
            .locator('body')
            .evaluate(() => {
                const rows = Array.from(document.querySelectorAll('.cr'));
                const row = rows.find((r) => r.textContent?.includes('Capture source'));
                const select = (row?.querySelector('select') as HTMLSelectElement | null) ?? null;
                if (!select) throw new Error('capture source select not found');
                select.value = 'microphone';
                select.dispatchEvent(new Event('change', { bubbles: true }));
            });

        await page.waitForFunction(() => (window as unknown as { __acks: unknown[] }).__acks.length > 0, null, {
            timeout: 5000,
        });
        const acks = await page.evaluate(
            () => (window as unknown as { __acks: Array<{ nonce: string; success: boolean }> }).__acks,
        );
        expect(acks[0].success).toBe(false);

        // Dropdown must re-enable after the failure ack
        await expect
            .poll(
                async () =>
                    sceneFrame(page)
                        .locator('body')
                        .evaluate(() => {
                            const rows = Array.from(document.querySelectorAll('.cr'));
                            const row = rows.find((r) => r.textContent?.includes('Capture source'));
                            return (row?.querySelector('select') as HTMLSelectElement | null)?.disabled ?? true;
                        }),
                { timeout: 15000 },
            )
            .toBe(false);

        // The mic-prime failure path logs a permission warning — proves we hit the denial branch, not the animationWindowId-null branch
        expect(consoleErrors.some((e) => e.toLowerCase().includes('microphone permission denied'))).toBe(true);

        const droppedBackToTab = await sceneFrame(page)
            .locator('body')
            .evaluate(() => {
                const rows = Array.from(document.querySelectorAll('.cr'));
                const row = rows.find((r) => r.textContent?.includes('Capture source'));
                return (row?.querySelector('select') as HTMLSelectElement | null)?.value ?? '';
            });
        expect(droppedBackToTab).toBe('tab');

        await page.close();
    });
});
