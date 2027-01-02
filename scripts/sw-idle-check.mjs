#!/usr/bin/env node
// Real service-worker idle check (local, Linux). See TESTING.md.
//
// Runs a built extension in Chrome for Testing on a private Xvfb display with openbox, starts a
// capture the way a user does (Ctrl+Q on a tab playing a tone), and checks that the background
// service worker stays alive while the visualizer window is visible, then minimized, and that
// closing the window stops the capture.
//
// Playwright can't test this: it attaches DevTools to every service worker, and a worker with
// DevTools attached never idles. This script launches Chrome itself and talks raw CDP to page
// targets only (the tone page, the visualizer window, and the extension's options page in a
// background tab, used to call chrome.tabCapture/chrome.runtime). It never attaches to the
// service worker; it sees whether the worker runs by polling the HTTP /json/list endpoint, and
// checks Target.getTargets' `attached` flag to show that no client attached to it.
//
//   pnpm run build
//   nix develop --command nix shell nixpkgs#xvfb nixpkgs#openbox nixpkgs#xdotool nixpkgs#wmctrl nixpkgs#xprop \
//       --command nice -n19 node scripts/sw-idle-check.mjs [--ext .output/chrome-mv3] [--visible 300] [--minimized 300]
//
// Exit code: 0 PASS, 1 FAIL, 2 no verdict: bad arguments, no build, a missing tool, or the harness failed.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

function usageError(msg) {
    console.error(`sw-idle-check: ${msg} (--help for usage)`);
    process.exit(2); // 1 means FAIL
}
let opt;
try {
    ({ values: opt } = parseArgs({
        options: {
            ext: { type: 'string', default: '.output/chrome-mv3' },
            visible: { type: 'string', default: '300' }, // seconds the visualizer window stays visible
            minimized: { type: 'string', default: '300' }, // then seconds minimized, then it is closed
            'after-close': { type: 'string', default: '45' }, // seconds watched after the close
            'stop-deadline': { type: 'string', default: '10' }, // capture must stop this soon after the close
            trigger: { type: 'string', default: 'xdotool' }, // xdotool | cdp-key
            silent: { type: 'boolean', default: false }, // tone page plays silence (music paused)
            'real-audio': { type: 'boolean', default: false }, // let Chrome play to the system's sound device
            chrome: { type: 'string' },
            display: { type: 'string' }, // private X display number; default: first free from 99
            json: { type: 'string' }, // write the full timeline here
            label: { type: 'string', default: '' },
            'keep-profile': { type: 'boolean', default: false },
            help: { type: 'boolean', default: false },
        },
    }));
} catch (e) {
    usageError(e.message);
}
if (opt.help) {
    console.log(
        fs
            .readFileSync(new URL(import.meta.url), 'utf8')
            .split('\n')
            .slice(1, 20)
            .join('\n'),
    );
    process.exit(0);
}
const secs = (name, min = 0) => {
    const v = Number(opt[name]);
    if (!Number.isFinite(v) || v < min) usageError(`--${name} must be a number of seconds, at least ${min}`);
    return v * 1000;
};
// Each phase needs at least one 5 s audio poll
const VISIBLE_MS = secs('visible', 10);
const MINIMIZED_MS = secs('minimized', 10);
const AFTER_CLOSE_MS = secs('after-close');
const STOP_DEADLINE_MS = secs('stop-deadline');
if (!['xdotool', 'cdp-key'].includes(opt.trigger)) usageError('--trigger must be xdotool or cdp-key');
const EXT = path.resolve(opt.ext);
if (!fs.existsSync(path.join(EXT, 'manifest.json'))) usageError(`no built extension at ${EXT} (pnpm run build)`);
// An unpacked extension's id: sha256 of its absolute path, first 32 hex digits mapped 0-f -> a-p.
// Chrome runs service workers of its own component extensions too, so match this id exactly.
const EXT_ID = [...crypto.createHash('sha256').update(fs.realpathSync(EXT)).digest('hex').slice(0, 32)]
    .map((c) => String.fromCharCode(97 + Number.parseInt(c, 16)))
    .join('');
const SW_URL = `chrome-extension://${EXT_ID}/background.js`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const now = () => Date.now() - T0;
const fmt = (ms) => `${(ms / 1000).toFixed(1)}s`;
const events = [];
function log(msg) {
    events.push({ t: now(), msg });
    console.log(`[${fmt(now()).padStart(7)}] ${msg}`);
}

// ---- processes and cleanup ----
const children = [];
const sockets = [];
let udd = null;
let chromeTmp = null; // Chrome's TMPDIR: its org.chromium.Chromium.* singleton directory goes here
let chromeLog = null;
let server = null;
let xvfbDisplay = null; // { n, pid }
let cleaning = null;
const cleanup = () => {
    cleaning ??= (async () => {
        for (const s of sockets) s.close();
        for (const c of [...children].reverse()) {
            if (c.exitCode === null && c.signalCode === null) c.kill('SIGTERM');
        }
        await sleep(1500);
        for (const c of children) {
            if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
        }
        await sleep(200);
        server?.close();
        // A killed Xvfb leaves its lock file and socket; remove them if they are still ours
        if (xvfbDisplay) {
            const lock = `/tmp/.X${xvfbDisplay.n}-lock`;
            try {
                if (Number(fs.readFileSync(lock, 'utf8').trim()) === xvfbDisplay.pid) {
                    fs.rmSync(lock, { force: true });
                    fs.rmSync(`/tmp/.X11-unix/X${xvfbDisplay.n}`, { force: true });
                }
            } catch {}
        }
        if (chromeTmp) fs.rmSync(chromeTmp, { recursive: true, force: true, maxRetries: 5 });
        if (udd && !opt['keep-profile']) fs.rmSync(udd, { recursive: true, force: true, maxRetries: 5 });
    })();
    return cleaning;
};
// A closed terminal sends SIGHUP and then fails writes to it: clean up anyway
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, async () => {
        try {
            console.log(`\n${sig}: cleaning up`);
        } catch {}
        await cleanup();
        process.exit(2);
    });
}

function onPath(tool) {
    return (process.env.PATH ?? '').split(':').some((d) => d && fs.existsSync(path.join(d, tool)));
}
function findChrome() {
    if (opt.chrome) return opt.chrome;
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (!root) throw new Error('PLAYWRIGHT_BROWSERS_PATH is not set: run inside `nix develop`, or pass --chrome');
    for (const dir of fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d))) {
        const bin = path.join(root, dir, 'chrome-linux64', 'chrome');
        if (fs.existsSync(bin)) return bin;
    }
    throw new Error(`No chromium-*/chrome-linux64/chrome under ${root}`);
}

// ---- private X display: never the user's ----
let xenv = null;
const x = (cmd, args) => {
    if (!xenv) throw new Error(`${cmd} called before the private display was up`);
    return execFileSync(cmd, args, {
        env: xenv,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        killSignal: 'SIGKILL',
    })
        .toString()
        .trim();
};
async function startDisplay() {
    const candidates = opt.display ? [Number(opt.display)] : Array.from({ length: 100 }, (_, i) => 99 + i);
    for (const n of candidates) {
        const theUsers = !Number.isInteger(n) || n <= 0 || `:${n}` === process.env.DISPLAY;
        if (theUsers && opt.display)
            throw new Error(`Refusing display :${n}: use a private display, not :0 or $DISPLAY`);
        if (theUsers) continue;
        if (fs.existsSync(`/tmp/.X${n}-lock`) || fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
        const xvfb = spawn('Xvfb', [`:${n}`, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
        children.push(xvfb);
        for (let i = 0; i < 50 && xvfb.exitCode === null; i++) {
            await sleep(100);
            let lockPid = null;
            try {
                lockPid = Number(fs.readFileSync(`/tmp/.X${n}-lock`, 'utf8').trim());
            } catch {}
            if (lockPid === xvfb.pid && fs.existsSync(`/tmp/.X11-unix/X${n}`)) {
                xvfbDisplay = { n, pid: xvfb.pid };
                // Only the private X display: no inherited Wayland session to fall back to
                const { WAYLAND_DISPLAY: _wayland, ...inherited } = process.env;
                xenv = { ...inherited, DISPLAY: `:${n}` };
                const wm = spawn('openbox', ['--sm-disable'], { env: xenv, stdio: 'ignore' });
                children.push(wm);
                for (let j = 0; j < 50; j++) {
                    await sleep(100);
                    try {
                        if (x('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK']).includes('window id')) return n;
                    } catch {}
                }
                throw new Error('openbox did not start');
            }
        }
        if (opt.display) throw new Error(`Xvfb could not start on :${n}`);
    }
    throw new Error('No free X display found');
}

// ---- Chrome DevTools Protocol, raw ----
const port = { value: 0 };
const getJson = async (p) => (await fetch(`http://127.0.0.1:${port.value}${p}`)).json();
class Cdp {
    static connect(url) {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            ws.onopen = () => resolve(new Cdp(ws));
            ws.onerror = () => reject(new Error(`CDP connect failed: ${url}`));
        });
    }
    constructor(ws) {
        this.ws = ws;
        this.id = 0;
        this.pending = new Map();
        sockets.push(this);
        ws.onmessage = (ev) => {
            const msg = JSON.parse(ev.data);
            const p = this.pending.get(msg.id);
            if (!p) return; // events: none enabled
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
            else p.resolve(msg.result);
        };
        ws.onclose = () => {
            for (const p of this.pending.values()) p.reject(new Error(`${p.method}: socket closed`));
            this.pending.clear();
        };
    }
    send(method, params = {}) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method}: timeout`));
            }, 10_000);
            this.pending.set(id, { resolve, reject, timer, method });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    async evaluate(expression, awaitPromise = false) {
        const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
    }
    close() {
        try {
            this.ws.close();
        } catch {}
    }
}
async function waitForTarget(pred, timeoutMs, what) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const t = (await getJson('/json/list')).find(pred);
        if (t) return t;
        await sleep(200);
    }
    throw new Error(`Timed out waiting for ${what}`);
}

// ---- recorded state ----
const phases = []; // { name, start, end }
let phase = 'startup';
function enterPhase(name) {
    const t = now();
    if (phases.length) phases[phases.length - 1].end = t;
    phases.push({ name, start: t, end: null });
    phase = name;
}
const phaseStart = (name) => phases.find((p) => p.name === name)?.start;
const rel = (t) => {
    const p = [...phases].reverse().find((q) => t >= q.start);
    return p ? `${p.name} +${fmt(t - p.start)}` : fmt(t);
};

const sw = { id: null, samples: 0, transitions: [] }; // from /json/list
const swPolledAt = []; // times of successful /json/list polls
const attach = { checks: 0, attached: 0, firstAttachedAt: null };
const attachCheckedAt = [];
const pollFailures = []; // { name, t, phase, msg }
const bg = { id: undefined, transitions: [] }; // BACKGROUND context from chrome.runtime.getContexts (probe page)
const audio = []; // 5 s buckets from the visualizer window
const capture = { status: null, transitions: [] };

async function pollWorker() {
    const list = await getJson('/json/list');
    const t = list.find((x) => x.type === 'service_worker' && x.url === SW_URL);
    sw.samples++;
    swPolledAt.push(now());
    const id = t?.id ?? null;
    if (id !== sw.id) {
        sw.transitions.push({ t: now(), phase, id });
        if (id === null) log(`WORKER GONE from /json/list (${rel(now())})`);
        else if (sw.id === null && sw.transitions.length > 1)
            log(`worker running again, target ${id.slice(0, 8)} (${rel(now())})`);
        else if (sw.id === null) log(`worker running, target ${id.slice(0, 8)}`);
        else log(`WORKER TARGET CHANGED ${sw.id.slice(0, 8)} -> ${id.slice(0, 8)} (${rel(now())})`);
        sw.id = id;
    }
}
async function pollAttached(browser) {
    const { targetInfos } = await browser.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'service_worker' && x.url === SW_URL);
    if (!t) return;
    attach.checks++;
    attachCheckedAt.push(now());
    if (t.attached) {
        attach.attached++;
        if (attach.firstAttachedAt === null) {
            attach.firstAttachedAt = now();
            log('SERVICE WORKER HAS AN ATTACHED DEVTOOLS CLIENT: this run cannot show idle behaviour');
        }
    }
}
async function pollProbe(probe) {
    const r = await probe.evaluate(
        `Promise.all([chrome.tabCapture.getCapturedTabs(), chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] })])
            .then(([tabs, ctx]) => ({ tabs: tabs.map((c) => c.tabId + ':' + c.status).join(',') || 'none', bg: ctx[0]?.contextId ?? null }))`,
        true,
    );
    if (r.tabs !== capture.status) {
        capture.transitions.push({ t: now(), phase, status: r.tabs });
        log(`capture (chrome.tabCapture.getCapturedTabs): ${r.tabs}`);
        capture.status = r.tabs;
    }
    if (r.bg !== bg.id) {
        bg.transitions.push({ t: now(), phase, id: r.bg });
        if (bg.id !== undefined)
            log(
                `background context ${r.bg === null ? 'GONE' : `now ${r.bg.slice(0, 8)}`} (chrome.runtime.getContexts, ${rel(now())})`,
            );
        bg.id = r.bg;
    }
}
const AUDIO_PROBE = `(() => {
    if (window.__swIdle) return 'already installed';
    const s = (window.__swIdle = { frames: 0, loud: 0, maxSignal: 0, raf: 0 });
    // Normal scenes get frequency bins (silence = 0), Butterchurn time-domain samples (silence = 128)
    const count = (a) => {
        if (!a?.timeByteArray) return;
        const stereo = !!a.timeByteArrayLeft;
        let m = 0;
        for (const v of a.timeByteArray) m = Math.max(m, stereo ? Math.abs(v - 128) : v);
        s.frames++;
        if (m > 8) s.loud++;
        s.maxSignal = Math.max(s.maxSignal, m);
    };
    const onMsg = (m) => { if (m?.action === 'update-audio-data' && m.target === 'animation') count(m.audioData); };
    chrome.runtime.onMessage.addListener(onMsg); // audio over chrome.runtime (before #59)
    new BroadcastChannel('cave-audio').onmessage = (e) => onMsg(e.data); // audio over a BroadcastChannel (#59)
    (function f() { s.raf++; requestAnimationFrame(f); })();
    return 'installed';
})()`;
const AUDIO_READ = `(() => { const s = window.__swIdle; const r = { ...s, vis: document.visibilityState };
    s.frames = 0; s.loud = 0; s.maxSignal = 0; s.raf = 0; return r; })()`;
async function pollAudio(anim) {
    const r = await anim.evaluate(AUDIO_READ);
    audio.push({ t: now(), phase, ...r });
    const prev = audio[audio.length - 2];
    if (r.frames === 0) log(`NO AUDIO reached the visualizer window in the last 5 s (${rel(now())})`);
    if (prev && prev.vis !== r.vis) log(`visualizer window visibility: ${r.vis}`);
    const inThisPhase = audio.filter((a) => a.phase === phase);
    if (inThisPhase.length % 12 === 0) {
        const last = inThisPhase.slice(-12);
        const f = last.map((a) => a.frames);
        log(
            `audio, last minute: ${Math.min(...f)}-${Math.max(...f)} frames/5s, sound in ${last.filter((a) => a.loud > 0).length}/12, rAF ${Math.round(last.reduce((n, a) => n + a.raf, 0) / 60)}/s, ${r.vis}`,
        );
    }
}

// Runs fn every ms until stopped; a failed poll is logged once per kind and retried.
function every(ms, fn, name) {
    let busy = false;
    let stopped = false;
    let lastErr = '';
    const id = setInterval(async () => {
        if (busy || stopped || cleaning) return;
        busy = true;
        try {
            await fn();
            lastErr = '';
        } catch (e) {
            if (stopped || cleaning) return;
            pollFailures.push({ name, t: now(), phase, msg: e.message });
            if (e.message !== lastErr) log(`(${name} poll failed: ${e.message})`);
            lastErr = e.message;
        } finally {
            busy = false;
        }
    }, ms);
    return () => {
        stopped = true;
        clearInterval(id);
    };
}

async function main() {
    const missing = ['Xvfb', 'openbox', 'xdotool', 'wmctrl', 'xprop'].filter((t) => !onPath(t));
    if (missing.length) {
        throw new Error(
            `Missing on PATH: ${missing.join(', ')}. Run under: nix shell nixpkgs#xvfb nixpkgs#openbox nixpkgs#xdotool nixpkgs#wmctrl nixpkgs#xprop --command ...`,
        );
    }
    const chromeBin = findChrome();
    const display = await startDisplay();

    const silent = opt.silent;
    const toneHtml = `<!doctype html><title>sw-idle-tone</title><body style="background:#124">sw-idle-check tone page
<script>
const ac = new AudioContext();
const o = ac.createOscillator(); o.frequency.value = 440;
const g = ac.createGain(); g.gain.value = ${silent ? 0 : 0.5};
o.connect(g).connect(ac.destination); o.start();
setInterval(() => { document.title = 'sw-idle-tone ' + ac.state; }, 500);
</script>`;
    server = http.createServer((_q, r) => {
        r.setHeader('content-type', 'text/html');
        r.end(toneHtml);
    });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const toneUrl = `http://127.0.0.1:${server.address().port}/`;

    udd = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-idle-check-'));
    const args = [
        `--user-data-dir=${udd}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-default-apps',
        '--password-store=basic',
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        '--autoplay-policy=no-user-gesture-required', // the tone page starts without a click
        '--enable-unsafe-swiftshader', // WebGL without a GPU, as users with a GPU have it
        '--ozone-platform=x11', // the private X display, never a Wayland session
        '--window-position=0,0',
        '--window-size=1280,800',
    ];
    // Keep the tone off the speakers: Chrome plays to ALSA's null device (--mute-audio would also silence
    // what tab capture gets). Pulse is pointed nowhere so Chrome can't pick it instead.
    const audioEnv = {};
    if (!opt['real-audio']) {
        const alsaConf = path.join(udd, 'asound-null.conf');
        fs.writeFileSync(alsaConf, 'pcm.!default { type null }\n');
        Object.assign(audioEnv, { ALSA_CONFIG_PATH: alsaConf, PULSE_SERVER: 'unix:/nonexistent-sw-idle-check' });
    }
    chromeLog = path.join(udd, 'chrome-stderr.log');
    // Chrome puts its singleton socket in a directory under TMPDIR and may leave it behind. Give it a short one
    // of its own (a long path, as in nested nix shells, exceeds the socket path limit) and remove it after.
    chromeTmp = fs.mkdtempSync(path.join(os.tmpdir().length > 40 ? '/tmp' : os.tmpdir(), 'swic-'));
    const env = { ...xenv, ...audioEnv, TMPDIR: chromeTmp };
    const chrome = spawn(chromeBin, [...args, toneUrl], {
        env,
        stdio: ['ignore', 'ignore', fs.openSync(chromeLog, 'w')],
    });
    children.push(chrome);
    for (let i = 0; i < 300 && !port.value && chrome.exitCode === null; i++) {
        await sleep(100);
        try {
            port.value = Number(fs.readFileSync(path.join(udd, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
        } catch {}
    }
    if (!port.value) throw new Error('Chrome did not open its DevTools port');
    const version = await getJson('/json/version');
    log(
        `${version.Browser} on private display :${display} (openbox), extension ${EXT}${opt.label ? `, ${opt.label}` : ''}`,
    );
    const browser = await Cdp.connect(version.webSocketDebuggerUrl);

    enterPhase('startup');
    const stopWorkerPoll = every(250, pollWorker, 'worker');
    await waitForTarget(
        (t) => t.type === 'service_worker' && t.url === SW_URL,
        15_000,
        `the extension's service worker (${SW_URL})`,
    );
    const extId = EXT_ID;
    const stopAttachPoll = every(2000, () => pollAttached(browser), 'attached');

    // An extension page to call chrome.tabCapture / chrome.runtime.getContexts from: the debug options page,
    // which only reads localStorage (no chrome.* calls, no messages), in a background tab so the tone tab
    // stays active. (An image or JSON file from the extension gets no chrome.* APIs.)
    const { targetId: probeId } = await browser.send('Target.createTarget', { url: 'about:blank', background: true });
    const probeT = await waitForTarget((t) => t.id === probeId, 10_000, 'the probe tab');
    const probe = await Cdp.connect(probeT.webSocketDebuggerUrl);
    const nav = await probe.send('Page.navigate', {
        url: `chrome-extension://${extId}/options.html`,
        transitionType: 'typed',
    });
    if (nav.errorText) throw new Error(`Could not open the options page: ${nav.errorText}`);
    for (let i = 0; i < 40; i++) {
        const apis = await probe.evaluate(
            'location.href + " " + typeof chrome?.tabCapture?.getCapturedTabs + " " + typeof chrome?.runtime?.getContexts',
        );
        if (apis.endsWith('function function')) break;
        if (i === 39) throw new Error(`The probe tab has no chrome.tabCapture / chrome.runtime.getContexts: ${apis}`);
        await sleep(250);
    }
    await pollProbe(probe);
    let stopProbePoll = every(5000, () => pollProbe(probe), 'capture');

    // Start the visualizer like a user: Ctrl+Q on the playing tab
    const tone = await waitForTarget(
        (t) => t.type === 'page' && t.url === toneUrl && t.title.includes('running'),
        15_000,
        'the tone page to play',
    );
    const isAnim = (t) => t.type === 'page' && t.url.startsWith(`chrome-extension://${extId}/animationWindow.html`);
    let animT = null;
    for (let attempt = 1; attempt <= 2 && !animT; attempt++) {
        if (opt.trigger === 'xdotool') {
            const wid = x('xdotool', ['search', '--onlyvisible', '--name', '^sw-idle-tone']).split('\n').pop();
            x('xdotool', ['windowactivate', '--sync', wid]);
            await sleep(500);
            x('xdotool', ['key', '--clearmodifiers', 'ctrl+q']);
            log(`Ctrl+Q sent with xdotool to the tone tab's window on :${display}${attempt > 1 ? ' (again)' : ''}`);
        } else {
            const page = await Cdp.connect(tone.webSocketDebuggerUrl);
            for (const type of ['rawKeyDown', 'keyUp']) {
                await page.send('Input.dispatchKeyEvent', {
                    type,
                    modifiers: 2,
                    windowsVirtualKeyCode: 81,
                    nativeVirtualKeyCode: 81,
                    code: 'KeyQ',
                    key: 'q',
                });
            }
            page.close();
            log(`Ctrl+Q sent with CDP Input.dispatchKeyEvent to the tone page${attempt > 1 ? ' (again)' : ''}`);
        }
        animT = await waitForTarget(isAnim, 6000, 'the visualizer window').catch(() => null);
    }
    if (!animT) throw new Error('Ctrl+Q did not open the visualizer window');
    enterPhase('visible');
    log('visualizer window open');
    const anim = await Cdp.connect(animT.webSocketDebuggerUrl);
    for (let i = 0; i < 100; i++) {
        const ready = await anim
            .evaluate(`location.href.includes('animationWindow') && typeof chrome?.runtime?.onMessage === 'object'`)
            .catch(() => false);
        if (ready) break;
        if (i === 99) throw new Error('The visualizer window did not load');
        await sleep(100);
    }
    log(`audio counter in the visualizer window: ${await anim.evaluate(AUDIO_PROBE)}`);
    const stopAudioPoll = every(5000, () => pollAudio(anim), 'audio');

    let visWid = null;
    for (let i = 0; i < 25 && !visWid; i++) {
        try {
            visWid = x('xdotool', ['search', '--onlyvisible', '--name', '^Audio Visualizer']).split('\n').pop();
        } catch {
            await sleep(200);
        }
    }
    if (!visWid) throw new Error('Could not find the visualizer X window');
    const wmState = () => x('xprop', ['-id', visWid, 'WM_STATE']).match(/window state: (\w+)/)?.[1] ?? '?';
    log(`visualizer X window ${visWid}, WM_STATE ${wmState()}`);

    await sleep(VISIBLE_MS);
    x('xdotool', ['windowminimize', '--sync', visWid]);
    enterPhase('minimized');
    log(`minimized the visualizer window (xdotool), WM_STATE ${wmState()}`);

    await sleep(MINIMIZED_MS);
    stopAudioPoll();
    // Close it like the title bar's X: the WM asks Chrome to close the window (_NET_CLOSE_WINDOW)
    x('wmctrl', ['-i', '-c', `0x${Number(visWid).toString(16)}`]);
    const closedAt = now();
    enterPhase('closed');
    log('closed the visualizer window (wmctrl, through openbox)');
    anim.close();
    for (let i = 0; i < 50 && (await getJson('/json/list')).some(isAnim); i++) await sleep(200);
    if ((await getJson('/json/list')).some(isAnim)) throw new Error('The visualizer window did not close');
    log('visualizer window gone from /json/list');

    stopProbePoll();
    stopProbePoll = every(1000, () => pollProbe(probe), 'capture');
    await sleep(AFTER_CLOSE_MS);
    stopProbePoll();
    await pollProbe(probe).catch(() => {});

    // The offscreen document's own view, read once at the end
    let offscreenActive = 'no offscreen document';
    const off = (await getJson('/json/list')).find((t) =>
        t.url.startsWith(`chrome-extension://${extId}/offscreenWindow.html`),
    );
    if (off) {
        const o = await Cdp.connect(off.webSocketDebuggerUrl);
        offscreenActive = String(await o.evaluate('window.captureIsActive'));
        o.close();
    }
    stopWorkerPoll();
    stopAttachPoll();
    await pollAttached(browser).catch(() => {});

    // ---- verdict ----
    const capStart = phaseStart('visible');
    const failures = [];
    const gone = sw.transitions.filter((s) => s.id === null && s.t >= capStart && s.t < closedAt);
    const changed = sw.transitions.filter((s, i) => i > 0 && s.id !== null && s.t >= capStart && s.t < closedAt);
    const bgLost = bg.transitions.filter((s) => s.t >= capStart && s.t < closedAt);
    const workerLine = gone.length
        ? `GONE while the window was open at ${gone.map((s) => rel(s.t)).join(', ')}`
        : changed.length || bgLost.length
          ? `RESTARTED while the window was open (${[...changed, ...bgLost].map((s) => rel(s.t)).join(', ')})`
          : `stayed alive while the window was open (in /json/list at every 250 ms poll from open to close; background context id unchanged)`;
    if (gone.length || changed.length || bgLost.length) failures.push('worker stopped while the visualizer was open');

    // Every poll the verdict rests on must have run: a phase with too few polls, or failed polls, is a FAIL
    const coverage = [];
    for (const name of ['visible', 'minimized']) {
        const p = phases.find((q) => q.name === name);
        const len = p.end - p.start;
        const inP = (t) => t >= p.start && t < p.end;
        const polls = swPolledAt.filter(inP);
        let maxGap = 0;
        let last = p.start;
        for (const t of [...polls, p.end]) {
            maxGap = Math.max(maxGap, t - last);
            last = t;
        }
        const wantPolls = Math.floor(len / 250);
        if (polls.length < wantPolls * 0.8 || maxGap > 2000) {
            failures.push(
                `worker polled ${polls.length} of ~${wantPolls} times in ${name}, longest gap ${fmt(maxGap)}`,
            );
        }
        const buckets = audio.filter((a) => a.phase === name).length;
        // 80% of the expected count, as for worker polls: one skipped poll under load is not a FAIL
        const wantBuckets = Math.floor(len / 5000);
        if (buckets < Math.max(1, Math.floor(wantBuckets * 0.8)))
            failures.push(`${buckets} of ~${wantBuckets} audio polls ran in ${name}`);
        const checks = attachCheckedAt.filter(inP).length;
        const wantChecks = Math.floor(len / 2000);
        if (!gone.length && checks < Math.floor(wantChecks * 0.8))
            failures.push(`${checks} of ~${wantChecks} attach checks ran in ${name}`);
        coverage.push(
            `${name} ${polls.length} worker polls (longest gap ${fmt(maxGap)}), ${buckets} audio, ${checks} attach`,
        );
    }
    const openFailures = pollFailures.filter((f) => f.phase === 'visible' || f.phase === 'minimized');
    if (openFailures.length) {
        const counts = {};
        for (const f of openFailures) counts[f.name] = (counts[f.name] ?? 0) + 1;
        const byName = Object.entries(counts).map(([n, c]) => `${n} ${c}`);
        failures.push(`${openFailures.length} polls failed while the window was open (${byName.join(', ')})`);
    }

    const audioLines = [];
    for (const name of ['visible', 'minimized']) {
        const b = audio.filter((a) => a.phase === name);
        if (!b.length) continue;
        const f = b.map((a) => a.frames);
        const empty = b.filter((a) => a.frames === 0).length;
        const loud = b.filter((a) => a.loud > 0).length;
        const vis = [...new Set(b.map((a) => a.vis))].join('/');
        audioLines.push(
            `${name}: ${b.length} x 5 s, ${Math.min(...f)}-${Math.max(...f)} frames/5s, ${empty} empty, sound in ${loud}, ${vis}, rAF ~${Math.round(b.reduce((n, a) => n + a.raf, 0) / (b.length * 5))}/s`,
        );
        if (empty) failures.push(`no audio reached the visualizer in ${empty} of ${b.length} ${name} buckets`);
        if (!silent && loud < b.length) failures.push(`audio without sound in ${b.length - loud} ${name} buckets`);
    }
    if (audio.filter((a) => a.phase === 'minimized').some((a) => a.vis !== 'hidden'))
        failures.push('minimized window was not hidden');

    const activeBeforeClose = capture.transitions.some((c) => c.t < closedAt && /:active/.test(c.status));
    if (!activeBeforeClose) failures.push('capture never became active');
    const stopped = capture.transitions.find((c) => c.t >= closedAt && !/:(active|pending)/.test(c.status));
    const stillActive = /:(active|pending)/.test(capture.status ?? '');
    const captureLine =
        stopped && !stillActive
            ? `stopped ${fmt(stopped.t - closedAt)} after the close (${stopped.status}); offscreen captureIsActive=${offscreenActive}`
            : `STILL ACTIVE ${fmt(now() - closedAt)} after the close (${capture.status}); offscreen captureIsActive=${offscreenActive}`;
    if (!stopped || stillActive || stopped.t - closedAt > STOP_DEADLINE_MS)
        failures.push(`capture did not stop within ${opt['stop-deadline']} s of the close`);

    if (attach.checks === 0) failures.push('could not check whether the worker had a DevTools client');
    if (attach.attached) failures.push('a DevTools client attached to the worker');
    const idleAfterClose = sw.transitions.find((s) => s.t > closedAt && s.id === null);

    const verdict = failures.length ? `FAIL: ${failures.join('; ')}` : 'PASS';
    console.log('\n=== sw-idle-check summary ===');
    console.log(`build:    ${EXT} (${extId})${opt.label ? ` [${opt.label}]` : ''}`);
    console.log(
        `chrome:   ${version.Browser}, phases visible ${opt.visible} s, minimized ${opt.minimized} s, watched ${opt['after-close']} s after close${silent ? ', SILENT tab' : ''}`,
    );
    console.log(`worker:   ${workerLine}`);
    console.log(`polls:    ${coverage.join('; ')}; ${openFailures.length} failed while open`);
    console.log(`audio:    ${audioLines.join('\n          ')}`);
    console.log(`capture:  ${captureLine}`);
    console.log(
        `attached: service worker had a DevTools client in ${attach.attached} of ${attach.checks} Target.getTargets checks`,
    );
    console.log(
        `check:    ${idleAfterClose ? `worker idled out ${fmt(idleAfterClose.t - closedAt)} after the close (the harness can see an idle stop)` : `worker still running ${opt['after-close']} s after the close`}`,
    );
    console.log(`RESULT: ${verdict}`);

    if (opt.json) {
        fs.writeFileSync(
            opt.json,
            JSON.stringify(
                {
                    opt,
                    chrome: version.Browser,
                    extId,
                    phases,
                    events,
                    worker: sw,
                    pollFailures,
                    backgroundContext: bg,
                    attach,
                    audio,
                    capture,
                    offscreenActive,
                    verdict,
                },
                null,
                1,
            ),
        );
    }
    return failures.length ? 1 : 0;
}

let code = 2;
try {
    code = await main();
} catch (e) {
    log(`HARNESS ERROR: ${e.stack ?? e}`);
    if (chromeLog && fs.existsSync(chromeLog)) {
        console.log(
            `--- last lines of Chrome's stderr ---\n${fs.readFileSync(chromeLog, 'utf8').split('\n').slice(-15).join('\n')}`,
        );
    }
    console.log('RESULT: ERROR (harness)');
}
await cleanup();
process.exit(code);
