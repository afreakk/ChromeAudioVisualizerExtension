// Update from a released version to this build: the user's settings must survive and the updated
// extension must run without errors. Per release tag: build it from source
// (scripts/build-release-tag.sh, cached in node_modules/.cache/release-builds/), load it from a fixed
// directory in a fresh profile, set state through its own settings panel, close the browser, put this
// build in the same directory (same extension id, same storage), reopen the profile and check.
// Close to a store update, not the same: see TESTING.md. Needs bash, jq and tar (Linux, macOS).
// Run with playwright.real.config.ts, project real-upgrade.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type FrameLocator, type Page, test } from '@playwright/test';
import { sceneNames } from '@/src/scene/sceneNames';
import {
    clickIcon,
    collectPageErrors,
    EXTENSION_PATH,
    type ExtensionBrowser,
    launchWithExtension,
    openTonePage,
    sandboxFrame,
    startToneServer,
    type ToneServer,
    waitForVisualizer,
    watchBackgroundErrors,
} from './realChrome';

/** Versions users update from: the store serves 12.2.3, some users may still run 12.2.2, and 12.2.4
 *  is the next upload. Keep the versions users still run; add each release when it ships. */
const RELEASES = ['v12.2.2', 'v12.2.3', 'v12.2.4'];

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** Tag -> its build directory, filled in beforeAll */
const releaseBuilds = new Map<string, string>();

// The user's state, set through the old version's panel
const MY_BUTTERCHURN = 'My Butterchurn';
const MY_BARS = 'My Bars';
/** Preset picked in the dropdown: any but the first, so it differs from a fresh default */
const PRESET_INDEX = 7;
const BUTTERCHURN_CHANGES = { cyclePresets: false, blendLength: 2.5, cycleSeconds: 45 };
const BARS_CHANGES = { numberOfbars: 64, topColor: '#ff8800' };

/** Panel labels: 12.2.x shows the property names, later versions readable names. */
const LABEL = {
    preset: /^(preset|Preset)$/,
    blendLength: /^(blendLength|Blend Seconds)$/,
    cycleSeconds: /^(cycleSeconds|Seconds per Preset)$/,
    cyclePresets: /^(cyclePresets|Cycle Presets)$/,
    numberOfbars: /^(numberOfbars|Number of Bars)$/,
    topColor: /^(topColor|Top Color)$/,
    showFps: /^Show FPS$/,
    selectScene: /^Select Scene$/,
    sceneName: /^New Scene Name$/,
    saveAsNew: /^Save as New Scene$/,
    openInWindow: /^Open settings in Window$/,
};

type Panel = Page | FrameLocator;

/** The dat.gui row labelled `label`, in the embedded panel (sandbox frame) or the pop-out page. */
function guiRow(panel: Panel, label: RegExp) {
    return panel.locator('.dg li.cr').filter({ has: panel.locator('.property-name', { hasText: label }) });
}

async function typeInto(panel: Panel, label: RegExp, value: string | number) {
    const input = guiRow(panel, label).locator('input');
    await input.fill(String(value));
    await input.press('Enter');
    await expect(input).toHaveValue(String(value));
}

async function openFolder(panel: Panel, title: string) {
    const titleRow = panel.locator('.dg li.title', { hasText: title });
    const closed = await titleRow.evaluate((el) => el.parentElement?.classList.contains('closed') ?? false);
    if (closed) await titleRow.click();
}

/** Save the running scene and its settings under `name` (Custom Scenes), as a user does. */
async function saveAsNewScene(panel: Panel, name: string) {
    await openFolder(panel, 'Custom Scenes');
    const input = guiRow(panel, LABEL.sceneName).locator('input');
    await input.fill(name);
    await input.press('Enter');
    await guiRow(panel, LABEL.saveAsNew).click();
    await expect(guiRow(panel, LABEL.selectScene).locator('select')).toHaveValue(`custom:${name}`);
}

async function selectScene(panel: Panel, value: string) {
    await guiRow(panel, LABEL.selectScene).locator('select').selectOption(value);
}

/** The extension's saved settings (localStorage, parsed), read in the visualizer's top page. */
async function storedSettings(page: Page): Promise<Record<string, unknown>> {
    const raw = await page.evaluate(() => {
        const out: Record<string, string> = {};
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i) as string;
            out[key] = localStorage.getItem(key) as string;
        }
        return out;
    });
    return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, JSON.parse(value)]));
}

type SandboxHooks = { __sceneSwitches: SceneSwitch[]; __holdSceneBuilds: boolean };

/** Init script: record, in the sandbox, each scene switch the embedded panel sends (scene + settings).
 *  While __holdSceneBuilds is set, the switch (and the settings push 12.2.x sends with it) stops here,
 *  before the app's listeners: the panel rebuilds for the scene, the scene is not built. */
function recordSceneSwitches() {
    if (!location.pathname.endsWith('/sandbox.html')) return;
    const w = window as unknown as SandboxHooks;
    w.__sceneSwitches = [];
    w.__holdSceneBuilds = false;
    window.addEventListener('set-scene', (e) => {
        const { sceneName, sceneSettings } = (e as CustomEvent).detail.event;
        w.__sceneSwitches.push(JSON.parse(JSON.stringify({ sceneName, sceneSettings })));
        if (w.__holdSceneBuilds) e.stopImmediatePropagation();
    });
    window.addEventListener('set-scene-settings', (e) => {
        if (w.__holdSceneBuilds) e.stopImmediatePropagation();
    });
}

type SceneSwitch = { sceneName: string; sceneSettings: Record<string, unknown> };
type SavedPreset = { baseScene: string; settings: Record<string, unknown> };
async function lastSceneSwitch(page: Page): Promise<SceneSwitch | undefined> {
    return sandboxFrame(page).evaluate(() => (window as unknown as SandboxHooks).__sceneSwitches.at(-1));
}

/** Scene -> setting name -> type of its default value */
type SettingsShapes = Record<string, Record<string, string>>;

/** Every built-in scene's default settings (what the panel gets from createDefaultSettings()), as
 *  setting names and value types. Picks each scene in the panel's scene dropdown (a change event, as
 *  a pick sends) with scene builds held, so no scene is built, then the entry selected before again,
 *  which leaves the stored selection as it was. One task in the sandbox: a round trip per scene is
 *  slow while a scene renders. */
async function defaultSettingsShapes(page: Page): Promise<SettingsShapes> {
    return sandboxFrame(page).evaluate(() => {
        const w = window as unknown as SandboxHooks;
        const row = Array.from(document.querySelectorAll('.dg li.cr')).find(
            (r) => r.querySelector('.property-name')?.textContent?.trim() === 'Select Scene',
        );
        const select = row?.querySelector('select');
        if (!select) throw new Error('no Select Scene dropdown');
        const current = select.value;
        const pick = (value: string) => {
            select.value = value;
            select.dispatchEvent(new Event('change'));
        };
        const scenes = Array.from(select.options, (o) => o.value).filter((v) => !v.startsWith('custom:'));
        const shapes: Record<string, Record<string, string>> = {};
        w.__holdSceneBuilds = true;
        try {
            for (const scene of scenes) {
                // Picking the selected entry sends no change: move off it first
                if (scene === select.value) pick(scenes.find((other) => other !== scene) as string);
                pick(scene);
                const last = w.__sceneSwitches.at(-1);
                if (last?.sceneName !== scene) throw new Error(`picking ${scene} sent ${last?.sceneName}`);
                shapes[scene] = Object.fromEntries(
                    Object.entries(last.sceneSettings).map(([key, value]) => [
                        key,
                        Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
                    ]),
                );
            }
            pick(current);
        } finally {
            w.__holdSceneBuilds = false;
        }
        return shapes;
    });
}

/** The source of the script the extension's service worker runs, read with the debugger (a browser
 *  CDP session attached to the worker target, non-flat as in watchBackgroundErrors). */
async function runningBackgroundScript(b: ExtensionBrowser): Promise<string> {
    const browser = b.ctx.browser();
    if (!browser) throw new Error('no Browser for this context');
    const url = `chrome-extension://${b.extensionId}/background.js`;
    const cdp = await browser.newBrowserCDPSession();
    try {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const workers = targetInfos.filter((t) => t.type === 'service_worker' && t.url === url);
        if (workers.length !== 1) throw new Error(`expected one service worker at ${url}, found ${workers.length}`);
        const { sessionId } = await cdp.send('Target.attachToTarget', {
            targetId: workers[0].targetId,
            flatten: false,
        });
        let scriptId: string | undefined;
        let nextId = 1;
        const replies = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();
        cdp.on('Target.receivedMessageFromTarget', (e) => {
            if (e.sessionId !== sessionId) return;
            const msg = JSON.parse(e.message);
            if (msg.method === 'Debugger.scriptParsed' && msg.params.url === url) scriptId = msg.params.scriptId;
            const reply = replies.get(msg.id);
            if (!reply) return;
            replies.delete(msg.id);
            if (msg.error) reply.reject(new Error(`${msg.error.message}`));
            else reply.resolve(msg.result);
        });
        const call = <T>(method: string, params: object = {}) =>
            new Promise<T>((resolve, reject) => {
                const id = nextId++;
                replies.set(id, { resolve: resolve as (r: unknown) => void, reject });
                cdp.send('Target.sendMessageToTarget', {
                    sessionId,
                    message: JSON.stringify({ id, method, params }),
                }).catch(reject);
            });
        // Reports every script already loaded (scriptParsed) before it replies
        await call('Debugger.enable');
        if (!scriptId) throw new Error(`${url} not loaded in the service worker`);
        const { scriptSource } = await call<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId });
        await call('Debugger.disable');
        return scriptSource;
    } finally {
        await cdp.detach().catch(() => {});
    }
}

let tones: ToneServer;

test.beforeAll(async () => {
    // First run: builds each release (pnpm install + build, ~1 min each); later runs use the cache
    test.setTimeout(RELEASES.length * 300_000);
    for (const tag of RELEASES) {
        const out = execFileSync('bash', [path.join(REPO, 'scripts/build-release-tag.sh'), tag], {
            cwd: REPO,
            stdio: ['ignore', 'pipe', 'inherit'],
        });
        releaseBuilds.set(tag, out.toString().trim());
    }
    tones = await startToneServer();
});

test.afterAll(async () => {
    await tones?.close();
});

for (const tag of RELEASES) {
    test(`update from ${tag}: settings survive, the new version runs without errors`, async () => {
        test.setTimeout(240_000);
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cave-upgrade-'));
        const extensionPath = path.join(work, 'extension');
        const userDataDir = path.join(work, 'profile');
        const install = (build: string) => {
            fs.rmSync(extensionPath, { recursive: true, force: true });
            fs.cpSync(build, extensionPath, { recursive: true });
        };
        // The app's own default scene (Butterchurn), as for a real user
        const launch = () => launchWithExtension([], { extensionPath, userDataDir, startScene: null });
        const manifestVersion = (dir: string) =>
            JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version as string;
        const releaseBuild = releaseBuilds.get(tag) as string;
        let b: ExtensionBrowser | undefined;
        try {
            // --- The old version: a user sets things up through its panel ---------------------------
            install(releaseBuild);
            b = await launch();
            const oldId = b.extensionId;
            const oldSw = await b.sw();
            expect(await oldSw.evaluate(() => chrome.runtime.getManifest().version)).toBe(tag.slice(1));
            await b.ctx.addInitScript(recordSceneSwitches);
            let tone = await openTonePage(b, tones, 440, b.ctx.pages()[0]);
            let visualizer = await waitForVisualizer(b, () => clickIcon(b as ExtensionBrowser, tone.page));
            let panel = visualizer.frameLocator('#theFrame');
            await expect(guiRow(panel, LABEL.selectScene).locator('select')).toHaveValue(sceneNames.Butterchurn);

            await guiRow(panel, LABEL.showFps).locator('input[type=checkbox]').setChecked(true);

            // Butterchurn: the three settings changed and another preset, saved as a custom scene. Cycling
            // off first, so the preset picked last is still the one playing when the scene is saved
            await guiRow(panel, LABEL.cyclePresets).locator('input[type=checkbox]').setChecked(false);
            await typeInto(panel, LABEL.blendLength, BUTTERCHURN_CHANGES.blendLength);
            await typeInto(panel, LABEL.cycleSeconds, BUTTERCHURN_CHANGES.cycleSeconds);
            const presetSelect = guiRow(panel, LABEL.preset).locator('select');
            const preset = await presetSelect.locator('option').nth(PRESET_INDEX).getAttribute('value');
            if (!preset) throw new Error('no preset option');
            await presetSelect.selectOption(preset);
            await saveAsNewScene(panel, MY_BUTTERCHURN);

            // A 2D scene: slider and colour changed, saved as a second custom scene
            await selectScene(panel, sceneNames.SynthBars);
            await typeInto(panel, LABEL.numberOfbars, BARS_CHANGES.numberOfbars);
            await typeInto(panel, LABEL.topColor, BARS_CHANGES.topColor);
            await saveAsNewScene(panel, MY_BARS);

            // Back to the custom Butterchurn: the scene the user had open when the update came
            await selectScene(panel, `custom:${MY_BUTTERCHURN}`);
            // Every scene's default settings in this version, for the comparison after the update
            const oldShapes = await defaultSettingsShapes(visualizer);
            // The walk's ~22 selectedScene writes reach localStorage through postMessages to this page.
            // It picks only built-in scenes, then this one: wait until this one is stored
            await expect
                .poll(async () => (await storedSettings(visualizer))['audio-visualizer-settings-selectedScene'], {
                    message: 'the scene walk restored the selected scene',
                })
                .toBe(`custom:${MY_BUTTERCHURN}`);

            // What the old version saved: the changes above, as it wrote them
            const saved = await storedSettings(visualizer);
            expect(saved, `settings ${tag} saved`).toMatchObject({
                'audio-visualizer-settings-selectedScene': `custom:${MY_BUTTERCHURN}`,
                'audio-visualizer-settings-showFps': true,
                'audio-visualizer-settings-customPresets': {
                    [MY_BUTTERCHURN]: {
                        baseScene: sceneNames.Butterchurn,
                        settings: { ...BUTTERCHURN_CHANGES, preset },
                    },
                    [MY_BARS]: { baseScene: sceneNames.SynthBars, settings: BARS_CHANGES },
                },
            });
            const savedPresets = saved['audio-visualizer-settings-customPresets'] as Record<string, SavedPreset>;
            const savedScene = (name: string) => savedPresets[name].settings;
            await b.ctx.close();
            b = undefined;

            // --- The update: this build in the same directory, the same profile reopened ------------
            install(EXTENSION_PATH);
            b = await launch();
            expect(b.extensionId, 'same extension id').toBe(oldId);
            // Started on replaced files, Chrome keeps the service worker it registered for the old
            // version. Extensions.loadUnpacked on the same directory unloads the old version and loads the
            // new one, which registers the new worker (same id and storage). Unlike a store update,
            // onInstalled then reports the new version as previousVersion (see TESTING.md).
            const newWorker = b.ctx.waitForEvent('serviceworker', { timeout: 15_000 });
            const cdp = await b.ctx.browser()?.newBrowserCDPSession();
            if (!cdp) throw new Error('no Browser for this context');
            const { id } = await cdp.send('Extensions.loadUnpacked', { path: extensionPath });
            await cdp.detach();
            expect(id, 'same extension id after the update').toBe(oldId);
            const sw = await newWorker;
            await expect.poll(() => b?.ctx.serviceWorkers(), { message: 'only the new worker runs' }).toEqual([sw]);

            // The new version runs: its manifest, and its background script in the service worker
            expect(await sw.evaluate(() => chrome.runtime.getManifest().version)).toBe(manifestVersion(EXTENSION_PATH));
            const newBackground = fs.readFileSync(path.join(EXTENSION_PATH, 'background.js'), 'utf8');
            expect(newBackground, 'this build differs from the release').not.toBe(
                fs.readFileSync(path.join(releaseBuild, 'background.js'), 'utf8'),
            );
            expect((await runningBackgroundScript(b)) === newBackground, 'worker runs the new background.js').toBe(
                true,
            );

            // --- The user opens the visualizer after the update ----------------------------------
            const background = await watchBackgroundErrors(b);
            await b.ctx.addInitScript(recordSceneSwitches);
            let visualizerErrors: string[] = [];
            tone = await openTonePage(b, tones, 440, b.ctx.pages()[0]);
            visualizer = await waitForVisualizer(
                b,
                () => clickIcon(b as ExtensionBrowser, tone.page),
                (p) => {
                    visualizerErrors = collectPageErrors(p);
                },
            );
            panel = visualizer.frameLocator('#theFrame');

            // Same scene, same settings: in the panel, and what the scene was built with
            await expect(guiRow(panel, LABEL.selectScene).locator('select')).toHaveValue(`custom:${MY_BUTTERCHURN}`);
            await expect(guiRow(panel, LABEL.preset).locator('select')).toHaveValue(preset);
            await expect(guiRow(panel, LABEL.blendLength).locator('input')).toHaveValue(
                String(BUTTERCHURN_CHANGES.blendLength),
            );
            await expect(guiRow(panel, LABEL.cycleSeconds).locator('input')).toHaveValue(
                String(BUTTERCHURN_CHANGES.cycleSeconds),
            );
            await expect(guiRow(panel, LABEL.cyclePresets).locator('input[type=checkbox]')).not.toBeChecked();
            await expect
                .poll(() => lastSceneSwitch(visualizer), { message: 'the scene built with the saved settings' })
                .toMatchObject({ sceneName: sceneNames.Butterchurn, sceneSettings: savedScene(MY_BUTTERCHURN) });
            await expect(guiRow(panel, LABEL.showFps).locator('input[type=checkbox]')).toBeChecked();
            await expect(panel.locator('#fps-overlay')).toBeVisible();
            // Settings new since 12.2.4 start at their defaults for an updated user
            await expect(guiRow(panel, /^Cycle scenes$/).locator('input[type=checkbox]')).not.toBeChecked();
            await expect(guiRow(panel, /^Seconds per scene$/).locator('input')).toHaveValue('60');
            await expect(guiRow(panel, /^Auto-hide controls$/).locator('input[type=checkbox]')).not.toBeChecked();
            await expect(guiRow(panel, /^Only Favourites$/).locator('input[type=checkbox]')).not.toBeChecked();
            await expect(guiRow(panel, /^Favourites$/).locator('input')).toHaveValue('0');

            // Nothing the old version saved was dropped or changed by opening the new one
            expect(await storedSettings(visualizer), 'saved settings after the update').toMatchObject(saved);

            // The second custom scene
            await selectScene(panel, `custom:${MY_BARS}`);
            await expect(guiRow(panel, LABEL.numberOfbars).locator('input')).toHaveValue(
                String(BARS_CHANGES.numberOfbars),
            );
            await expect(guiRow(panel, LABEL.topColor).locator('input')).toHaveValue(BARS_CHANGES.topColor);
            await expect
                .poll(() => lastSceneSwitch(visualizer), { message: 'the scene built with the saved settings' })
                .toMatchObject({ sceneName: sceneNames.SynthBars, sceneSettings: savedScene(MY_BARS) });

            // The pop-out settings window builds with the same scene and settings
            let popupErrors: string[] = [];
            const popupOpened = b.ctx.waitForEvent('page', {
                predicate: (p) => {
                    if (!p.url().includes('/settingsWindow.html')) return false;
                    popupErrors = collectPageErrors(p);
                    return true;
                },
                timeout: 15_000,
            });
            await guiRow(panel, LABEL.openInWindow).locator('.property-name').click();
            const popup = await popupOpened;
            await expect(guiRow(popup, LABEL.selectScene).locator('select')).toHaveValue(`custom:${MY_BARS}`);
            await expect(guiRow(popup, LABEL.numberOfbars).locator('input')).toHaveValue(
                String(BARS_CHANGES.numberOfbars),
            );
            await expect(guiRow(popup, LABEL.topColor).locator('input')).toHaveValue(BARS_CHANGES.topColor);
            await popup.close();
            await expect(panel.locator('.dg.main')).toHaveCount(1);

            // Default settings: same names and value types for every scene the old version had. A
            // rename, type change or new setting would break users' custom scenes of that scene (a
            // setting missing from a stored custom scene throws in dat.gui), for the scenes above too
            const newShapes = await defaultSettingsShapes(visualizer);
            expect(Object.keys(newShapes), 'scenes still there').toEqual(
                expect.arrayContaining(Object.keys(oldShapes)),
            );
            expect(
                Object.fromEntries(Object.keys(oldShapes).map((scene) => [scene, newShapes[scene]])),
                `default settings (names and types) vs ${tag}`,
            ).toEqual(oldShapes);

            await visualizer.close();
            await background.flush();
            expect(background.errors, 'service worker / offscreen document errors').toEqual([]);
            expect(visualizerErrors, 'visualizer and sandbox errors').toEqual([]);
            expect(popupErrors, 'settings window errors').toEqual([]);
        } finally {
            await b?.ctx.close();
            fs.rmSync(work, { recursive: true, force: true });
        }
    });
}
