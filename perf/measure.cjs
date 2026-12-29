// One measurement run. Prints one JSON line prefixed with "RESULT ".
// Env: EXT=<.output/chrome-mv3 dir> LAUNCH=chrome-cdp|chrome-flag|cft CHROME_PATH=<exe, for cft>
//      ACCEL=default|off|disable-gpu SCENE=<sceneName> PRESET=<butterchurn preset> DUR=ms VW VH
//      SHOT=<jpg path> GPUPAGE=<path prefix for chrome://gpu text+jpg> PROBE=1 (only check extension loads)
const path = require('path'); const fs = require('fs'); const os = require('os');
const { chromium } = require('playwright-core');
const { CDP } = require('./cdp.cjs');

const EXT = path.resolve(process.env.EXT || '.');
const LAUNCH = process.env.LAUNCH || 'chrome-cdp';
const ACCEL = process.env.ACCEL || 'default';
const SCENE = process.env.SCENE || '';
const PRESET = process.env.PRESET || '';
const DUR = +(process.env.DUR || 8000);
const VW = +(process.env.VW || 1600), VH = +(process.env.VH || 900);
const PROBE = process.env.PROBE === '1';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const q = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2); };

const initLs = SCENE ? { 'audio-visualizer-settings-selectedScene': JSON.stringify(SCENE) } : {};
const initScript = `(() => {
  if (!location.href.startsWith('chrome-extension://')) return;
  try { const ls = ${JSON.stringify(JSON.stringify(initLs))}; for (const [k, v] of Object.entries(JSON.parse(ls))) localStorage.setItem(k, v); } catch {}
  const W = window; W.__m = { raf: [], audio: [], draw: [], age: [] }; W.__lastTs = 0;
  const origRAF = W.requestAnimationFrame.bind(W);
  // age: how old the newest audio frame is when a rAF callback (render) starts
  W.requestAnimationFrame = (cb) => origRAF((t) => { const s = performance.now(); if (W.__lastTs) W.__m.age.push(Date.now() - W.__lastTs); try { cb(t); } finally { W.__m.raf.push([s, performance.now() - s]); } });
  const di = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (...a) { const s = performance.now(); const r = di.apply(this, a); if (typeof OffscreenCanvas !== 'undefined' && a[0] instanceof OffscreenCanvas) W.__m.draw.push(performance.now() - s); return r; };
  try { if (W.chrome && chrome.runtime && chrome.runtime.onMessage) chrome.runtime.onMessage.addListener((m) => { if (m && m.action === 'update-audio-data' && m.audioData) { W.__m.audio.push([Date.now(), Date.now() - m.audioData.timestamp, 'rt']); W.__lastTs = m.audioData.timestamp; } }); } catch {}
  // ack breakdown: getUserMedia calls and non-audio runtime messages, wall-clock ms
  W.__steps = [];
  try { if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) { const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (c) => { const s = Date.now(); W.__steps.push(['anim gUM start', s]); try { return await g(c); } finally { W.__steps.push(['anim gUM done', Date.now()]); } }; } } catch {}
  try { if (W.chrome && chrome.runtime && chrome.runtime.onMessage) chrome.runtime.onMessage.addListener((m) => { if (m && m.action && m.action !== 'update-audio-data') W.__steps.push(['anim recv ' + m.action, Date.now()]); }); } catch {}
  W.addEventListener('message', (e) => { const m = e.data; if (m && m.action === 'update-audio-data' && m.audioData) { W.__m.audio.push([Date.now(), Date.now() - m.audioData.timestamp, 'pm']); W.__lastTs = m.audioData.timestamp; } });
})();`;

// Runs in a page/frame: which WebGL contexts can be created and what renderer they report.
const glProbe = () => {
  const out = {};
  const mk = {
    webgl2: () => document.createElement('canvas').getContext('webgl2'),
    webgl: () => document.createElement('canvas').getContext('webgl'),
    offscreenWebgl2: () => new OffscreenCanvas(4, 4).getContext('webgl2'),
  };
  for (const [k, f] of Object.entries(mk)) {
    try {
      const gl = f();
      if (!gl) { out[k] = null; continue; }
      const d = gl.getExtension('WEBGL_debug_renderer_info');
      out[k] = { renderer: gl.getParameter(d ? d.UNMASKED_RENDERER_WEBGL : gl.RENDERER), vendor: d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR) };
      const lc = gl.getExtension('WEBGL_lose_context'); if (lc) lc.loseContext();
    } catch (e) { out[k] = 'error: ' + e.message; }
  }
  return out;
};

const uiState = () => {
  const row = (name) => Array.from(document.querySelectorAll('.dg li.cr')).find((r) => r.querySelector('.property-name')?.textContent?.trim() === name);
  const sel = (name) => row(name)?.querySelector('select')?.value ?? null;
  return { selectedScene: sel('Select Scene'), preset: sel('preset'), canvases: document.querySelectorAll('canvas').length };
};

let cmdline = null;
async function launch(udd) {
  const args = ['--no-first-run', '--disable-default-apps', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0', `--window-size=${VW},${VH + 140}`];
  if (ACCEL === 'disable-gpu') args.push('--disable-gpu');
  if (ACCEL === 'off') fs.writeFileSync(path.join(udd, 'Local State'), JSON.stringify({ hardware_acceleration_mode: { enabled: false } }));
  // Playwright adds --enable-unsafe-swiftshader by default; real users' Chrome does not have it.
  const ignore = ['--disable-extensions'];
  if (process.env.KEEP_UNSAFE_SWIFTSHADER !== '1') ignore.push('--enable-unsafe-swiftshader');
  const opts = { headless: false, args, ignoreDefaultArgs: ignore, viewport: null };
  if (LAUNCH === 'chrome-cdp') { opts.channel = 'chrome'; args.push('--enable-unsafe-extension-debugging'); }
  else if (LAUNCH === 'chrome-flag') { opts.channel = 'chrome'; args.push(`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`); }
  else if (LAUNCH === 'cft') { opts.executablePath = process.env.CHROME_PATH; args.push(`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`); }
  else throw new Error('bad LAUNCH ' + LAUNCH);
  const ctx = await chromium.launchPersistentContext(udd, opts);
  let extId = null;
  const bs = await ctx.browser().newBrowserCDPSession();
  try { cmdline = (await bs.send('Browser.getBrowserCommandLine')).arguments; } catch (e) { cmdline = ['error: ' + e.message]; }
  if (LAUNCH === 'chrome-cdp') {
    const r = await bs.send('Extensions.loadUnpacked', { path: EXT });
    extId = r.id;
  }
  return { ctx, extId };
}

(async () => {
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'cave-perf-'));
  const out = { ext: EXT, launch: LAUNCH, accel: ACCEL, scene: SCENE, preset: PRESET, viewport: `${VW}x${VH}`, durMs: DUR, errors: [] };
  let ctx;
  try {
    const l = await launch(udd); ctx = l.ctx;
    out.browserVersion = ctx.browser()?.version();
    out.cmdline = cmdline;
    out.unsafeSwiftshaderFlags = (cmdline || []).filter((a) => a.includes('enable-unsafe-swiftshader')).length;
    const logs = []; out.logs = logs;
    ctx.on('page', (p) => p.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && logs.length < 40) logs.push(`${m.type()}: ${m.text().slice(0, 300)}`); }));
    await ctx.addInitScript(initScript);
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 20000 });
    out.extId = sw.url().split('/')[2];
    out.manifestVersion = await sw.evaluate(() => chrome.runtime.getManifest().version);
    if (PROBE) { out.ok = true; return; }
    const seed = ctx.pages()[0] || await ctx.newPage(); await seed.goto('about:blank');
    const animP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/animationWindow.html'), timeout: 20000 });
    await sw.evaluate(async () => { const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); chrome.action.onClicked.dispatch(tab); });
    const anim = await animP;
    await anim.setViewportSize({ width: VW, height: VH });
    await anim.waitForLoadState('load');
    await sleep(3000);
    if (PRESET) {
      // Pick the preset the way a user does: through the settings UI (whichever frame hosts it).
      out.presetSet = [];
      for (const f of anim.frames()) {
        const r = await f.evaluate((preset) => {
          const row = (name) => Array.from(document.querySelectorAll('.dg li.cr')).find((r) => r.querySelector('.property-name')?.textContent?.trim() === name);
          const sel = row('preset')?.querySelector('select'); if (!sel) return null;
          const cyc = row('cyclePresets')?.querySelector('input[type=checkbox]'); if (cyc && cyc.checked) cyc.click();
          const bl = row('blendLength')?.querySelector('input'); if (bl) { bl.value = '0'; bl.dispatchEvent(new Event('change')); bl.dispatchEvent(new Event('blur')); }
          sel.value = preset; sel.dispatchEvent(new Event('change'));
          return { preset: sel.value, cycle: cyc ? cyc.checked : 'none', blend: bl ? bl.value : 'none' };
        }, PRESET).catch((e) => 'error: ' + e.message);
        if (r) out.presetSet.push(r);
      }
      await sleep(2000);
    }
    // ack breakdown: what the service worker and the offscreen document see, and when
    await sw.evaluate(() => { self.__steps = []; chrome.runtime.onMessage.addListener((m) => { if (m && m.action && m.action !== 'update-audio-data') self.__steps.push(['sw recv ' + m.action, Date.now()]); }); }).catch(() => {});
    let cdpA = null, offA = null;
    try {
      cdpA = await CDP.fromUserDataDir(udd);
      const off0 = (await cdpA.send('Target.getTargets')).targetInfos.find(t => t.url.includes('offscreen'));
      if (off0) { offA = (await cdpA.send('Target.attachToTarget', { targetId: off0.targetId, flatten: true })).sessionId;
        await cdpA.evalIn(offA, `(() => { const W = window; W.__steps = []; const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (c) => { W.__steps.push(['off gUM start', Date.now()]); try { return await g(c); } finally { W.__steps.push(['off gUM done', Date.now()]); } }; const sm = chrome.runtime.sendMessage.bind(chrome.runtime); chrome.runtime.sendMessage = (m, ...r) => { if (m && m.action && m.action !== 'update-audio-data') W.__steps.push(['off send ' + m.action, Date.now()]); return sm(m, ...r); }; chrome.runtime.onMessage.addListener((m) => { if (m && m.action && m.action !== 'update-audio-data') W.__steps.push(['off recv ' + m.action, Date.now()]); }); return 1; })()`); }
    } catch (e) { out.errors.push('ack-instrument: ' + e.message); }
    await anim.evaluate(() => { window.__steps = []; }).catch(() => {});
    const t0 = Date.now();
    const ack = await anim.evaluate(() => new Promise((res) => {
      const l = (m) => { if (m && m.action === 'restart-capture-ack') { chrome.runtime.onMessage.removeListener(l); res(m); } };
      chrome.runtime.onMessage.addListener(l);
      chrome.runtime.sendMessage({ target: 'background', action: 'restart-capture', nonce: 'perf', source: 'microphone' });
      setTimeout(() => res({ timeout: true }), 15000);
    }));
    out.ackMs = Date.now() - t0; out.ack = { success: ack.success, activeSource: ack.activeSource, timeout: ack.timeout };
    try {
      const steps = [['t0 (harness sends restart-capture)', t0]];
      steps.push(...((await anim.evaluate(() => window.__steps || []).catch(() => [])) || []));
      steps.push(...((await sw.evaluate(() => self.__steps || []).catch(() => [])) || []));
      if (offA) steps.push(...((await cdpA.evalIn(offA, `JSON.stringify(window.__steps || [])`).then(JSON.parse).catch(() => [])) || []));
      out.ackSteps = steps.sort((x, y) => x[1] - y[1]).map(([k, t]) => `${t - t0} ${k}`);
    } catch (e) { out.errors.push('ack-steps: ' + e.message); }
    if (cdpA) cdpA.close();

    const cdp = await CDP.fromUserDataDir(udd);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      out.targets = targetInfos.filter(t => t.url.startsWith('chrome-extension://')).map(t => `${t.type}:${t.url.split('/').pop()}`);
      const off = targetInfos.find(t => t.url.includes('offscreen'));
      let offS = null;
      if (off) {
        offS = (await cdp.send('Target.attachToTarget', { targetId: off.targetId, flatten: true })).sessionId;
        await cdp.evalIn(offS, `(() => { const W = window; W.__o = { sends: [], to: [] }; if (!W.__oPatched) { W.__oPatched = 1; const sm = chrome.runtime.sendMessage.bind(chrome.runtime); chrome.runtime.sendMessage = (m, ...r) => { if (m && m.action === 'update-audio-data') W.__o.sends.push(Date.now()); return sm(m, ...r); }; const st = W.setTimeout; let last = performance.now(); (function tick(){ const n = performance.now(); W.__o.to.push(n - last - 10); last = n; st(tick, 10); })(); } return 1; })()`);
      } else out.errors.push('no offscreen target');
      await sleep(2000);
      for (const f of anim.frames()) await f.evaluate(() => { const m = window.__m; if (m) { m.raf = []; m.audio = []; m.draw = []; } }).catch(() => {});
      if (offS) await cdp.evalIn(offS, `(window.__o.sends = [], window.__o.to = [], 1)`);
      const tStart = Date.now();
      await sleep(DUR);
      const el = (Date.now() - tStart) / 1000;
      const per = [];
      for (const f of anim.frames()) { const m = await f.evaluate(() => window.__m && JSON.parse(JSON.stringify(window.__m))).catch(() => null); if (m) per.push({ f, url: f.url().split('/').pop(), m }); }
      let offStats = null;
      if (offS) { const o = await cdp.evalIn(offS, `JSON.stringify(window.__o)`).then(JSON.parse); offStats = o; out.offscreenSendsPerS = +(o.sends.length / el).toFixed(1); out.offscreenTimerLateP50 = q(o.to, 0.5); out.offscreenTimerLateP95 = q(o.to, 0.95); }
      out.frames = [];
      for (const { f, url, m } of per) {
        const r = { url };
        for (const kind of ['rt', 'pm']) {
          const a = m.audio.filter(x => x[2] === kind);
          if (a.length) r[kind] = { audioPerS: +(a.length / el).toFixed(1), latP50: q(a.map(x => x[1]), 0.5), latP95: q(a.map(x => x[1]), 0.95) };
        }
        if (m.raf.length) { r.rafPerS = +(m.raf.length / el).toFixed(1); r.rafCbP50 = q(m.raf.map(a => a[1]), 0.5); r.rafCbP95 = q(m.raf.map(a => a[1]), 0.95); }
        if (m.age.length) { r.ageAtRenderP50 = q(m.age, 0.5); r.ageAtRenderP95 = q(m.age, 0.95); }
        if (m.draw.length) { r.drawPerS = +(m.draw.length / el).toFixed(1); r.drawImageP50 = q(m.draw, 0.5); r.drawImageP95 = q(m.draw, 0.95); }
        r.ui = await f.evaluate(uiState).catch((e) => 'error: ' + e.message);
        r.gl = await f.evaluate(glProbe).catch((e) => 'error: ' + e.message);
        out.frames.push(r);
      }
      // The frame scenes render in: the one with the render loop (most rAF callbacks).
      const rf = [...out.frames].sort((a, b) => (b.rafPerS || 0) - (a.rafPerS || 0))[0];
      if (rf) {
        const aud = rf.pm || rf.rt || {};
        out.summary = { renderFrame: rf.url, audioPerS: aud.audioPerS ?? 0, latP50: aud.latP50 ?? null, latP95: aud.latP95 ?? null, renderFps: rf.rafPerS ?? 0, rafCbP50: rf.rafCbP50 ?? null, ageAtRenderP50: rf.ageAtRenderP50 ?? null, ageAtRenderP95: rf.ageAtRenderP95 ?? null };
      }
      if (process.env.SHOT) await anim.screenshot({ path: process.env.SHOT, type: 'jpeg', quality: 70 }).catch((e) => out.errors.push('shot: ' + e.message));
      // Does the scene draw anything? Fraction of sampled pixels brighter than near-black, settings panel excluded.
      try {
        const png = await anim.screenshot({ type: 'png' });
        out.litFraction = await seed.evaluate(async (b64) => {
          const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
          const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const x = c.getContext('2d'); x.drawImage(img, 0, 0);
          const d = x.getImageData(0, 0, img.width, img.height).data; let lit = 0, n = 0;
          for (let y = 0; y < img.height; y += 4) for (let xx = 0; xx < img.width; xx += 4) { if (xx > img.width - 300 && y < 460) continue; const i = (y * img.width + xx) * 4; n++; if (0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2] > 24) lit++; }
          return +(lit / n).toFixed(3);
        }, png.toString('base64'));
      } catch (e) { out.errors.push('lit: ' + e.message); }
      const rtts = []; for (let i = 0; i < 10; i++) { const s = performance.now(); await anim.evaluate(() => 1); rtts.push(performance.now() - s); }
      out.evalRttP50 = q(rtts, 0.5);
      const si = await cdp.send('SystemInfo.getInfo').catch((e) => ({ error: e.message }));
      if (si.gpu) out.gpuInfo = { devices: si.gpu.devices?.map(d => `${d.vendorString || d.vendorId} ${d.deviceString || d.deviceId} driver=${d.driverVendor} ${d.driverVersion}`), featureStatus: si.gpu.featureStatus, aux: { gl_renderer: si.gpu.auxAttributes?.glRenderer, gl_vendor: si.gpu.auxAttributes?.glVendor, gl_implementation_parts: si.gpu.auxAttributes?.glImplementationParts, displayType: si.gpu.auxAttributes?.displayType, software_rendering: si.gpu.auxAttributes?.softwareRendering, in_process_gpu: si.gpu.auxAttributes?.inProcessGpu }, driverBugWorkarounds: si.gpu.driverBugWorkarounds?.length };
      else out.gpuInfo = si;
      const pi = await cdp.send('SystemInfo.getProcessInfo').catch(() => null);
      if (pi) out.procs = pi.processInfo.map(p => `${p.type}:${p.cpuTime?.toFixed?.(1)}`).join(',');
    } finally { cdp.close(); }
    if (process.env.GPUPAGE) {
      try {
        const g = await ctx.newPage(); await g.goto('chrome://gpu'); await sleep(2500);
        const text = await g.evaluate(() => { const walk = (n) => { let s = ''; if (n.shadowRoot) s += walk(n.shadowRoot); for (const c of n.childNodes) { if (c.nodeType === 3) s += c.textContent; else if (c.nodeType === 1 || c.nodeType === 11) { s += walk(c); if (c.nodeType === 1 && /^(DIV|P|TR|LI|H\d|TABLE|SPAN)$/.test(c.tagName)) s += c.tagName === 'SPAN' ? ' ' : '\n'; } } return s; }; return walk(document.body).replace(/\n\s*\n+/g, '\n'); });
        fs.writeFileSync(process.env.GPUPAGE + '.txt', text);
        await g.screenshot({ path: process.env.GPUPAGE + '.jpg', type: 'jpeg', quality: 60, fullPage: true }).catch(() => {});
        const m = text.match(/Graphics Feature Status[\s\S]{0,1500}/); out.gpuPageFeatureStatus = m ? m[0].slice(0, 1500) : null;
        const pm = text.match(/Problems Detected[\s\S]{0,1500}/); out.gpuPageProblems = pm ? pm[0].slice(0, 1500) : null;
        const cl = text.match(/Command Line[^\n]*/); out.gpuPageCmdline = cl ? cl[0] : null;
        await g.goto('chrome://policy'); await sleep(1500);
        out.policyPage = (await g.evaluate(() => document.body.innerText)).slice(0, 1500);
        await g.close();
      } catch (e) { out.errors.push('gpupage: ' + e.message); }
    }
  } catch (e) { out.errors.push(String(e && e.stack || e).slice(0, 800)); }
  finally {
    console.log('RESULT ' + JSON.stringify(out));
    if (ctx) await Promise.race([ctx.close().catch(() => {}), sleep(10000)]);
    try { fs.rmSync(udd, { recursive: true, force: true }); } catch {}
  }
})();
