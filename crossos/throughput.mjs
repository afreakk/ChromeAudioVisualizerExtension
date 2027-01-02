// Audio throughput per scene: how many audio frames per second reach the frame the scene renders in, with
// real capture (fake microphone -> offscreen document -> chrome.runtime -> animation window [-> sandbox iframe]).
// Built from the perf/windows-warp harness. Catches the 12.3.0 class of bug: without a GPU, rendering starved
// the offscreen document's capture loop, and audio reached the scene ~3x less often.
//
// One session = one fresh browser profile, one build: open the visualizer the way the toolbar button does, switch
// capture to the (fake) microphone, then pick every scene in the settings UI and measure for DUR ms, in the frame the
// scene renders in: distinct audio frames/s, render fps (distinct requestAnimationFrame timestamps) and rendered frames
// that had fresh audio. One short warm-up session (discarded), then 3 sessions per build in a rotating order (A B C,
// B C A, C A B; with 2 builds A B, A B), so no build has two sessions in a row. If a check fails or a single candidate
// session is off (crossos/throughput-judge.mjs), 2 more sessions per build the same way; the verdict uses all 5.
//
// Env: BUILDS="baseline=<chrome-mv3 dir>,candidate=<dir>[,anchor=<dir>]" (names: crossos/throughput-judge.mjs)
//      REPS (3)  DUR ms (5000)  SETTLE ms (6000)  SCENES (comma list, default: every scene in the dropdown)
//      OUTDIR (crossos-results/throughput)  EXPECT_BACKEND (passed to the judge for the extra-sessions decision)
//      MIN_INNER="1500x800": fail a session whose window is smaller (the screen was not set to 1920x1080)
//      KEEP_UNSAFE_SWIFTSHADER=1 keeps Playwright's --enable-unsafe-swiftshader (default: dropped, as users run)
//      DROP_SWITCHES="--a,--b" also drops these of Playwright's default Chromium switches
//      BUSY="<build>:<ms>[:<scene>,...[:<session>,...]]" busy-waits <ms> per rendered frame in those scenes of that
//      build, in those sessions only (0-based: 0-2 main, 3-4 extra; default all): a test of the guard itself
//      THROTTLE=<rate> slows the window's and the offscreen document's CPU by that factor (CDP, a trial knob)
// Writes <OUTDIR>/sessions.json (and one JSON per session). crossos/throughput-compare.mjs prints the verdict.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { judge } from './throughput-judge.mjs';

const OUTDIR = path.resolve(process.env.OUTDIR || 'crossos-results/throughput');
const BUILDS = (process.env.BUILDS || '').split(',').filter(Boolean).map((b) => {
    const i = b.indexOf('=');
    const ext = path.resolve(b.slice(i + 1));
    // crossos/prepare-build.sh notes next to the build where it came from (release zip or source at a commit).
    const note = path.join(ext, '..', 'source.txt');
    return { name: b.slice(0, i), ext, source: fs.existsSync(note) ? fs.readFileSync(note, 'utf8').trim() : undefined };
});
const REPS = +(process.env.REPS || 3);
const DUR = +(process.env.DUR || 5000);
// The render loop reports its frame rate every 2 s over its last 120 frames, and the offscreen document paces capture
// by it, so a scene needs a few seconds after the switch before its audio rate is steady.
const SETTLE = +(process.env.SETTLE || 6000);
const ONLY = (process.env.SCENES || '').split(',').filter(Boolean);
const [busyBuild, busyMs, busyScenes, busyReps] = (process.env.BUSY || '').split(':');
const list = (x) => (x || '').split(',').filter(Boolean);
const BUSY = busyBuild ? { build: busyBuild, ms: +busyMs, scenes: list(busyScenes), reps: list(busyReps).map(Number) } : null;
// Do not drop --disable-field-trial-config on Windows: Chromium then applies its testing field trials, the backend
// turned from d3d11-warp into plain d3d11 and the WebGL scenes built no canvas (trial run 53294653721).
const ignoreDefaultArgs = [
    ...(process.env.KEEP_UNSAFE_SWIFTSHADER === '1' ? [] : ['--enable-unsafe-swiftshader']),
    ...(process.env.DROP_SWITCHES || '').split(',').filter(Boolean),
];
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

// Runs in every frame of every extension page, the sandbox iframe included. Counts rAF callbacks, rendered frames
// (distinct rAF timestamps: every callback of one frame gets the same one), rendered frames that had a newer audio
// frame than the previous one, and audio frames arriving over chrome.runtime ('rt', animation window) or postMessage
// ('pm', the sandbox relay in 12.2.x).
const initScript = () => {
    if (!location.href.startsWith('chrome-extension://')) return;
    const W = window;
    if (W.__m) return; // once per document
    W.__m = { raf: 0, frames: 0, fresh: 0, busyMs: 0, audio: { rt: [], pm: [] } };
    let lastT = null;
    let newest = -Infinity;
    let newestAtLastFrame = -Infinity;
    const origRAF = W.requestAnimationFrame.bind(W);
    W.requestAnimationFrame = (cb) =>
        origRAF((t) => {
            const m = W.__m;
            m.raf++;
            if (t !== lastT) {
                lastT = t;
                m.frames++;
                if (newest > newestAtLastFrame) {
                    m.fresh++;
                    newestAtLastFrame = newest;
                }
                if (m.busyMs > 0) {
                    const end = performance.now() + m.busyMs;
                    while (performance.now() < end) {}
                }
            }
            cb(t);
        });
    const record = (kind, m) => {
        if (m && m.action === 'update-audio-data' && m.audioData) {
            W.__m.audio[kind].push(m.audioData.timestamp, Date.now());
            if (m.audioData.timestamp > newest) newest = m.audioData.timestamp;
        }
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
        out.found = !!sel && [...sel.options].some((o) => o.value === arg);
        if (out.found) {
            sel.value = arg;
            sel.dispatchEvent(new Event('change'));
        }
        out.preset = sel ? sel.value : 'none';
        return out;`,
        BUTTERCHURN_PRESET,
    );

// The offscreen document is no Playwright page: reach it over the browser's DevTools port (the profile's
// DevToolsActivePort file). evaluate(expr) returns the value; send(method, params) any CDP command.
async function cdpTo(udd, match) {
    for (let i = 0; i < 100; i++) {
        const portFile = path.join(udd, 'DevToolsActivePort');
        if (fs.existsSync(portFile)) {
            const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
            const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            const t = list.find((x) => x.url.includes(match));
            if (t) {
                const ws = new WebSocket(t.webSocketDebuggerUrl);
                await new Promise((res, rej) => {
                    ws.onopen = res;
                    ws.onerror = rej;
                });
                let id = 0;
                const pending = new Map();
                ws.onmessage = (ev) => {
                    const msg = JSON.parse(ev.data);
                    if (msg.id && pending.has(msg.id)) {
                        pending.get(msg.id).res(msg);
                        pending.delete(msg.id);
                    }
                };
                // A closed document or a stuck call fails the session instead of hanging it until the job timeout.
                ws.onclose = () => {
                    for (const p of pending.values()) p.rej(new Error(`DevTools connection to ${match} closed`));
                    pending.clear();
                };
                const send = (method, params = {}) =>
                    new Promise((res, rej) => {
                        const i2 = ++id;
                        const timer = setTimeout(() => {
                            pending.delete(i2);
                            rej(new Error(`${method} on ${match}: no answer in 10 s`));
                        }, 10000);
                        const done = (f) => (v) => {
                            clearTimeout(timer);
                            f(v);
                        };
                        pending.set(i2, { res: done(res), rej: done(rej) });
                        if (ws.readyState !== WebSocket.OPEN) return pending.get(i2).rej(new Error(`DevTools connection to ${match} closed`));
                        ws.send(JSON.stringify({ id: i2, method, params }));
                    });
                const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value;
                return { send, evaluate, close: () => ws.close() };
            }
        }
        await sleep(100);
    }
    throw new Error(`no DevTools target ${match}`);
}

// Installed in the offscreen document: the capture loop re-arms itself with setTimeout(fn, 8-33 ms), and every
// startStream() makes a new fn, so the distinct fns armed in the last second are the capture loops running.
const LOOPS_INSTR = `(() => {
    if (window.__loops) return true;
    const ids = new WeakMap();
    const last = new Map();
    let next = 1;
    const orig = window.setTimeout;
    window.setTimeout = function (cb, ms, ...rest) {
        if (typeof cb === 'function' && ms >= 8 && ms <= 33) {
            let id = ids.get(cb);
            if (!id) { id = next++; ids.set(cb, id); }
            last.set(id, performance.now());
        }
        return orig.call(this, cb, ms, ...rest);
    };
    window.__loops = () => { const now = performance.now(); return [...last.values()].filter((t) => now - t < 1000).length; };
    return true;
})()`;

const audioArrived = (page) => page.evaluate(() => (window.__m ? window.__m.audio.rt.length / 2 : 0));

const setBusy = (page, ms) =>
    Promise.all(page.frames().map((f) => f.evaluate((v) => window.__m && (window.__m.busyMs = v), ms).catch(() => {})));

async function session(build, rep, { round = 'main', only = ONLY, settle = SETTLE, dur = DUR } = {}) {
    const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'cave-tp-'));
    const out = { build: build.name, round, rep, ext: build.ext, source: build.source, durMs: dur, settleMs: settle, playwrightVersion, ignoreDefaultArgs, scenes: [], errors: [] };
    let ctx;
    let off;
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
                '--remote-debugging-port=0', // for the offscreen document (cdpTo)
            ],
            ignoreDefaultArgs,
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
        const THROTTLE = +(process.env.THROTTLE || 0);
        if (THROTTLE > 1) {
            out.throttle = THROTTLE;
            for (const f of anim.frames()) {
                // The window and any out-of-process frame (a same-process frame has no CDP session of its own).
                const s = await ctx.newCDPSession(f === anim.mainFrame() ? anim : f).catch(() => null);
                if (s) await s.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
            }
        }
        // The window asks for 1600x900; a smaller screen shrinks it (and the canvas, so the render cost).
        out.window = await anim.evaluate(() => ({
            screen: [screen.width, screen.height],
            avail: [screen.availWidth, screen.availHeight],
            outer: [outerWidth, outerHeight],
            inner: [innerWidth, innerHeight],
            dpr: devicePixelRatio,
        }));
        const [minW, minH] = (process.env.MIN_INNER || '0x0').split('x').map(Number);
        if (out.window.inner[0] < minW || out.window.inner[1] < minH)
            throw new Error(`window ${out.window.inner.join('x')} is smaller than ${process.env.MIN_INNER} (screen ${out.window.screen.join('x')})`);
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
        // The ack comes before the offscreen document has its stream. Picking a scene then raced getUserMedia and left
        // two capture loops running for the whole session (trial run 53321096128: duplicate audio frames). So wait
        // until audio arrives (20 frames), then check that exactly one capture loop runs.
        const base = await audioArrived(anim);
        const waitStart = Date.now();
        while ((await audioArrived(anim)) - base < 20) {
            if (Date.now() - waitStart > 30000) throw new Error('no audio reached the window within 30 s of the microphone switch');
            await sleep(100);
        }
        out.audioAfterMs = Date.now() - waitStart;
        off = await cdpTo(udd, 'offscreenWindow.html');
        await off.evaluate(LOOPS_INSTR);
        if (THROTTLE > 1) await off.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
        await sleep(1200);
        out.captureLoops = await off.evaluate('window.__loops()');
        if (out.captureLoops !== 1) throw new Error(`${out.captureLoops} capture loops in the offscreen document before the first scene`);

        const options = await sceneOptions(ui);
        const scenes = only.length ? options.filter((s) => only.includes(s)) : options;
        for (const s of only) if (!options.includes(s)) out.scenes.push({ scene: s, error: 'not in the dropdown' });
        for (const scene of scenes) {
            const r = { scene };
            let busy = 0;
            try {
                if (!(await pickScene(ui, scene))) throw new Error('not in the dropdown');
                if (scene === 'Butterchurn') {
                    await sleep(2500); // the scene and its settings rows rebuild first
                    r.butterchurn = await fixButterchurnPreset(ui);
                    if (!r.butterchurn.found) throw new Error(`preset ${BUTTERCHURN_PRESET} not in the dropdown`);
                    if (r.butterchurn.cycle === true) throw new Error('could not turn preset cycling off');
                }
                busy =
                    BUSY &&
                    BUSY.build === build.name &&
                    round !== 'warmup' &&
                    (!BUSY.scenes.length || BUSY.scenes.includes(scene)) &&
                    (!BUSY.reps.length || BUSY.reps.includes(rep))
                        ? BUSY.ms
                        : 0;
                if (busy) {
                    r.busyMs = busy;
                    await setBusy(anim, busy);
                }
                await sleep(settle);
                for (const f of anim.frames())
                    await f
                        .evaluate(() => window.__m && Object.assign(window.__m, { raf: 0, frames: 0, fresh: 0, audio: { rt: [], pm: [] } }))
                        .catch(() => {});
                const start = Date.now();
                await sleep(dur);
                const secs = (Date.now() - start) / 1000;
                const frames = [];
                for (const f of anim.frames()) {
                    const m = await f
                        .evaluate(
                            () =>
                                window.__m && {
                                    ...JSON.parse(JSON.stringify(window.__m)),
                                    visibility: document.visibilityState,
                                    canvases: document.querySelectorAll('canvas').length,
                                    inner: [innerWidth, innerHeight],
                                },
                        )
                        .catch(() => null);
                    if (m) frames.push({ url: f.url().split('/').pop(), m });
                }
                // The scene renders in the frame with a canvas and the most rendered frames: the sandbox iframe in
                // 12.2.x, the animation window itself in 12.3.0. Audio reaches it by postMessage or chrome.runtime.
                const looping = frames.filter((f) => f.m.frames > 0);
                if (!looping.length) throw new Error(`no requestAnimationFrame loop in any frame (${frames.map((f) => f.url).join(', ')})`);
                const rf = looping.sort((a, b) => (b.m.canvases > 0) - (a.m.canvases > 0) || b.m.frames - a.m.frames)[0];
                // Pairs of [capture timestamp, arrival time]. Frames are counted once: 12.3.0's window got every
                // frame twice after a scene switch, which is not more audio.
                const pairs = rf.m.audio.pm.length ? rf.m.audio.pm : rf.m.audio.rt;
                const stamps = pairs.filter((_, i) => i % 2 === 0);
                const latency = stamps.map((t, i) => pairs[2 * i + 1] - t);
                r.duplicates = stamps.length - new Set(stamps).size;
                Object.assign(r, {
                    audioPerS: +(new Set(stamps).size / secs).toFixed(1),
                    renderFps: +(rf.m.frames / secs).toFixed(1),
                    freshPerS: +(rf.m.fresh / secs).toFixed(1),
                    rafCallbacksPerS: +(rf.m.raf / secs).toFixed(1), // the scene loop plus any UI loops in that frame
                    latencyP50: q(latency, 0.5),
                    renderFrame: rf.url,
                    visibility: rf.m.visibility,
                    canvases: rf.m.canvases,
                    inner: rf.m.inner,
                    selected: await selectedScene(ui),
                    frames: frames.map(
                        (f) =>
                            `${f.url}: frames ${f.m.frames}, fresh ${f.m.fresh}, raf ${f.m.raf}, rt ${f.m.audio.rt.length / 2}, pm ${f.m.audio.pm.length / 2}, canvases ${f.m.canvases}`,
                    ),
                });
                if (r.selected !== scene) r.error = `dropdown shows ${r.selected}`;
            } catch (e) {
                r.error = String(e?.message || e).slice(0, 300);
            }
            if (busy) await setBusy(anim, 0);
            r.captureLoops = await off.evaluate('window.__loops ? window.__loops() : null').catch(() => null);
            out.scenes.push(r);
            console.log(
                `${build.name} ${round} r${rep} ${scene.padEnd(20)} audio/s=${r.audioPerS} fresh/s=${r.freshPerS} fps=${r.renderFps} lat=${r.latencyP50} dup=${r.duplicates} loops=${r.captureLoops}${busy ? ` busy=${busy}ms` : ''} ${r.visibility ?? ''} ${r.error ?? ''}`,
            );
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
        off?.close();
        if (ctx) await Promise.race([ctx.close().catch(() => {}), sleep(10000)]);
        fs.rmSync(udd, { recursive: true, force: true, maxRetries: 3 });
    }
    return out;
}

const sessions = [];
async function run(build, rep, opts) {
    const s = await session(build, rep, opts);
    sessions.push(s);
    fs.writeFileSync(path.join(OUTDIR, `${build.name}-${s.round}-r${rep}.json`), JSON.stringify(s, null, 1));
    console.log(
        `session ${build.name} ${s.round} r${rep}: ${s.wallS} s, ${s.extensionVersion}, ${s.browserVersion}, backend ${s.backend?.glImplementationParts}, window ${JSON.stringify(s.window)}, audio after ${s.audioAfterMs} ms, capture loops ${s.captureLoops}${s.throttle ? `, CPU throttle ${s.throttle}x` : ''}, errors ${s.errors.length}`,
    );
    for (const e of s.errors) console.log(`  error: ${e}`);
}
// The first browser start on a fresh runner is slower (cold disk cache, first scan of the files): a short pass
// through every scene, not judged.
// Rotate by one per round with 3 builds (A B C | B C A | C A B); with 2, rotating would put B twice in a row (A B | B A).
const order = (rep) => {
    const k = BUILDS.length > 2 ? rep % BUILDS.length : 0;
    return [...BUILDS.slice(k), ...BUILDS.slice(0, k)];
};
// The warm-up uses the build that goes last in round 0, so the first measured session follows another build.
await run(order(0).at(-1), 0, { round: 'warmup', settle: 1500, dur: 1000 });
for (let rep = 0; rep < REPS; rep++) for (const build of order(rep)) await run(build, rep, { round: 'main' });
if (judge(sessions, { expectBackend: process.env.EXPECT_BACKEND || '' }).remeasure) {
    console.log('a check failed or a candidate session was off: 2 more sessions per build');
    for (let rep = REPS; rep < REPS + 2; rep++) for (const build of order(rep)) await run(build, rep, { round: 'extra' });
}
fs.writeFileSync(path.join(OUTDIR, 'sessions.json'), JSON.stringify(sessions, null, 1));
