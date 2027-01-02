// Audio throughput per scene: how many audio frames per second reach the frame the scene renders in, with
// real capture (fake microphone -> offscreen document -> chrome.runtime -> animation window [-> sandbox iframe]).
// Built from the perf/windows-warp harness. Catches the 12.3.0 class of bug: without a GPU, rendering starved
// the offscreen document's capture loop, and audio reached the scene ~3x less often.
//
// One session = one fresh browser profile, one build: open the visualizer the way the toolbar button does, switch
// capture to the (fake) microphone, then pick every scene in the settings UI and count audio frames for DUR ms.
// Sessions alternate builds (A B B A A B ...) so drift on the runner hits both.
//
// Env: BUILDS="baseline=<.output/chrome-mv3 dir>,candidate=<dir>"  REPS (3)  DUR ms (5000)  SETTLE ms (6000)
//      SCENES (comma list, default: every scene in the dropdown)  OUTDIR (crossos-results/throughput)
//      KEEP_UNSAFE_SWIFTSHADER=1 keeps Playwright's --enable-unsafe-swiftshader (default: dropped, as users run)
// Writes <OUTDIR>/sessions.json (and one JSON per session). crossos/throughput-compare.mjs judges it.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const OUTDIR = path.resolve(process.env.OUTDIR || 'crossos-results/throughput');
const BUILDS = (process.env.BUILDS || '').split(',').filter(Boolean).map((b) => {
    const i = b.indexOf('=');
    return { name: b.slice(0, i), ext: path.resolve(b.slice(i + 1)) };
});
const REPS = +(process.env.REPS || 3);
const DUR = +(process.env.DUR || 5000);
// The render loop reports its frame rate every 2 s over its last 120 frames, and the offscreen document paces capture
// by it, so a scene needs a few seconds after the switch before its audio rate is steady.
const SETTLE = +(process.env.SETTLE || 6000);
const ONLY = (process.env.SCENES || '').split(',').filter(Boolean);
// Butterchurn picks a random preset per build; measure one fixed preset, cycling off, no blending.
const BUTTERCHURN_PRESET = process.env.BUTTERCHURN_PRESET || '_Geiss - Artifact 01';
const playwrightVersion = createRequire(import.meta.url)('@playwright/test/package.json').version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (a, p) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1);
};
if (BUILDS.length === 0) throw new Error('set BUILDS="name=<dir>,name=<dir>"');
fs.mkdirSync(OUTDIR, { recursive: true });

// Runs in every frame of every extension page, the sandbox iframe included: counts rAF callbacks and audio frames
// arriving over chrome.runtime ('rt', animation window) or postMessage ('pm', the sandbox relay in 12.2.x).
const initScript = () => {
    if (!location.href.startsWith('chrome-extension://')) return;
    const W = window;
    if (W.__m) return; // once per document
    W.__m = { raf: 0, audio: { rt: [], pm: [] } };
    const origRAF = W.requestAnimationFrame.bind(W);
    W.requestAnimationFrame = (cb) =>
        origRAF((t) => {
            W.__m.raf++;
            cb(t);
        });
    const record = (kind, m) => {
        if (m && m.action === 'update-audio-data' && m.audioData) W.__m.audio[kind].push(m.audioData.timestamp, Date.now());
    };
    try {
        W.chrome?.runtime?.onMessage?.addListener((m) => {
            record('rt', m);
        });
    } catch {}
    W.addEventListener('message', (e) => record('pm', e.data));
};

// Page-side helper, prepended to string expressions (CDP evaluation, so extension-page CSP does not apply):
// the input of the dat.gui row with one of these labels, lower case (labels differ between versions).
const FIND = `const find = (labels) => {
    const row = Array.from(document.querySelectorAll('.dg li.cr')).find((r) =>
        labels.includes(r.querySelector('.property-name')?.textContent?.trim().toLowerCase()));
    return row ? row.querySelector('select, input') : null;
};`;
const inFrame = (frame, body, arg) => frame.evaluate(`(() => { ${FIND} const arg = ${JSON.stringify(arg ?? null)}; ${body} })()`);

async function uiFrame(page) {
    for (let i = 0; i < 100; i++) {
        for (const f of page.frames()) {
            if (await inFrame(f, `return find(['select scene']) !== null;`).catch(() => false)) return f;
        }
        await sleep(200);
    }
    throw new Error('no frame with the Select Scene dropdown');
}

const pickScene = (ui, scene) =>
    inFrame(ui, `const sel = find(['select scene']); sel.value = arg; sel.dispatchEvent(new Event('change')); return sel.value === arg;`, scene);
const sceneOptions = (ui) => inFrame(ui, `return [...find(['select scene']).options].map((o) => o.value);`);
const selectedScene = (ui) => inFrame(ui, `return find(['select scene']).value;`);

const fixButterchurnPreset = (ui) =>
    inFrame(
        ui,
        `const out = {};
        const cycle = find(['cyclepresets', 'cycle presets']);
        if (cycle && cycle.checked) cycle.click();
        out.cycle = cycle ? cycle.checked : 'none';
        const blend = find(['blendlength', 'blend seconds']);
        if (blend) { blend.value = '0'; blend.dispatchEvent(new Event('change')); blend.dispatchEvent(new Event('blur')); }
        out.blend = blend ? blend.value : 'none';
        const sel = find(['preset']);
        if (sel) {
            const preset = [...sel.options].some((o) => o.value === arg) ? arg : sel.options[0]?.value;
            sel.value = preset;
            sel.dispatchEvent(new Event('change'));
        }
        out.preset = sel ? sel.value : 'none';
        return out;`,
        BUTTERCHURN_PRESET,
    );

async function session(build, rep) {
    const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'cave-tp-'));
    const out = { build: build.name, rep, ext: build.ext, durMs: DUR, settleMs: SETTLE, playwrightVersion, scenes: [], errors: [] };
    let ctx;
    const t0 = Date.now();
    try {
        ctx = await chromium.launchPersistentContext(udd, {
            headless: false,
            viewport: null,
            args: [
                `--disable-extensions-except=${build.ext}`,
                `--load-extension=${build.ext}`,
                '--no-first-run',
                '--use-fake-device-for-media-stream',
                '--use-fake-ui-for-media-stream',
                '--autoplay-policy=no-user-gesture-required',
            ],
            ignoreDefaultArgs: process.env.KEEP_UNSAFE_SWIFTSHADER === '1' ? [] : ['--enable-unsafe-swiftshader'],
        });
        out.browserVersion = ctx.browser()?.version() ?? null;
        await ctx.addInitScript(initScript);
        const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20000 }));
        out.extensionVersion = await sw.evaluate(() => chrome.runtime.getManifest().version);
        const seed = ctx.pages()[0] ?? (await ctx.newPage());
        await seed.goto('about:blank');
        // Open the visualizer as a toolbar click does. Its tab capture fails (no activeTab grant in automation);
        // the microphone switch below starts the real capture path.
        const animP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/animationWindow.html'), timeout: 20000 });
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            chrome.action.onClicked.dispatch(tab);
        });
        const anim = await animP;
        await anim.waitForLoadState('load');
        const ui = await uiFrame(anim);
        // Switch capture to the microphone once startup has settled (the window's own failed tab capture). If a
        // restart is still in flight the background rejects ours, so match the ack by nonce and retry.
        await sleep(3000);
        for (let attempt = 1; attempt <= 5; attempt++) {
            const ack = await anim.evaluate(
                (nonce) =>
                    new Promise((res) => {
                        const l = (m) => {
                            if (m && m.action === 'restart-capture-ack' && m.nonce === nonce) {
                                chrome.runtime.onMessage.removeListener(l);
                                res(m);
                            }
                        };
                        chrome.runtime.onMessage.addListener(l);
                        chrome.runtime.sendMessage({ target: 'background', action: 'restart-capture', nonce, source: 'microphone' });
                        setTimeout(() => res({ timeout: true }), 15000);
                    }),
                `throughput-${attempt}`,
            );
            out.ack = { attempt, success: ack.success, activeSource: ack.activeSource, timeout: ack.timeout };
            if (ack.success && ack.activeSource === 'microphone') break;
            await sleep(2000);
        }
        if (out.ack.activeSource !== 'microphone') throw new Error(`capture did not switch to the microphone: ${JSON.stringify(out.ack)}`);

        const options = await sceneOptions(ui);
        const scenes = ONLY.length ? options.filter((s) => ONLY.includes(s)) : options;
        for (const scene of scenes) {
            const r = { scene };
            try {
                if (!(await pickScene(ui, scene))) throw new Error('not in the dropdown');
                if (scene === 'Butterchurn') {
                    await sleep(2500); // the scene and its settings rows rebuild first
                    r.butterchurn = await fixButterchurnPreset(ui);
                }
                await sleep(SETTLE);
                for (const f of anim.frames())
                    await f.evaluate(() => window.__m && ((window.__m.raf = 0), (window.__m.audio = { rt: [], pm: [] }))).catch(() => {});
                const start = Date.now();
                await sleep(DUR);
                const secs = (Date.now() - start) / 1000;
                const frames = [];
                for (const f of anim.frames()) {
                    const m = await f
                        .evaluate(() => window.__m && { ...JSON.parse(JSON.stringify(window.__m)), visibility: document.visibilityState, canvases: document.querySelectorAll('canvas').length })
                        .catch(() => null);
                    if (m) frames.push({ url: f.url().split('/').pop(), m });
                }
                // The scene renders in the frame with the render loop (most rAF callbacks): the sandbox iframe in
                // 12.2.x, the animation window itself in 12.3.0. Audio reaches it by postMessage or chrome.runtime.
                const rf = frames.sort((a, b) => b.m.raf - a.m.raf)[0];
                // Pairs of [capture timestamp, arrival time]. Frames are counted once: 12.3.0's window got every
                // frame twice after a scene switch, which is not more audio.
                const pairs = rf.m.audio.pm.length ? rf.m.audio.pm : rf.m.audio.rt;
                const stamps = pairs.filter((_, i) => i % 2 === 0);
                const latency = stamps.map((t, i) => pairs[2 * i + 1] - t);
                r.duplicates = stamps.length - new Set(stamps).size;
                Object.assign(r, {
                    audioPerS: +(new Set(stamps).size / secs).toFixed(1),
                    renderFps: +(rf.m.raf / secs).toFixed(1), // every rAF callback in the frame, UI loops included
                    latencyP50: q(latency, 0.5),
                    renderFrame: rf.url,
                    visibility: rf.m.visibility,
                    canvases: rf.m.canvases,
                    selected: await selectedScene(ui),
                    frames: frames.map((f) => `${f.url}: raf ${f.m.raf}, rt ${f.m.audio.rt.length / 2}, pm ${f.m.audio.pm.length / 2}`),
                });
                if (r.selected !== scene) r.error = `dropdown shows ${r.selected}`;
            } catch (e) {
                r.error = String(e?.message || e).slice(0, 300);
            }
            out.scenes.push(r);
            console.log(`${build.name} r${rep} ${scene.padEnd(20)} audio/s=${r.audioPerS} raf/s=${r.renderFps} lat=${r.latencyP50} dup=${r.duplicates} ${r.visibility ?? ''} ${r.error ?? ''}`);
        }
        const cdp = await ctx.browser().newBrowserCDPSession();
        const gpu = (await cdp.send('SystemInfo.getInfo').catch(() => null))?.gpu;
        out.backend = {
            glImplementationParts: gpu?.auxAttributes?.glImplementationParts ?? null,
            displayType: gpu?.auxAttributes?.displayType ?? null,
            glRenderer: gpu?.auxAttributes?.glRenderer ?? null,
        };
    } catch (e) {
        out.errors.push(String(e?.stack || e).slice(0, 1000));
    } finally {
        out.wallS = Math.round((Date.now() - t0) / 1000);
        if (ctx) await Promise.race([ctx.close().catch(() => {}), sleep(10000)]);
        fs.rmSync(udd, { recursive: true, force: true, maxRetries: 3 });
    }
    return out;
}

const sessions = [];
for (let rep = 0; rep < REPS; rep++) {
    const order = rep % 2 === 0 ? BUILDS : [...BUILDS].reverse();
    for (const build of order) {
        const s = await session(build, rep);
        sessions.push(s);
        fs.writeFileSync(path.join(OUTDIR, `${build.name}-r${rep}.json`), JSON.stringify(s, null, 1));
        console.log(`session ${build.name} r${rep}: ${s.wallS} s, ${s.extensionVersion}, ${s.browserVersion}, backend ${s.backend?.glImplementationParts}, errors ${s.errors.length}`);
        for (const e of s.errors) console.log(`  error: ${e}`);
    }
}
fs.writeFileSync(path.join(OUTDIR, 'sessions.json'), JSON.stringify(sessions, null, 1));
