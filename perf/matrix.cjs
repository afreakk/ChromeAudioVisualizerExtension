// Runs the matrix. Env: EXT_1223, EXT_1230, EXT_CAND (optional), OUTDIR, REPS (3), ACCELS ("default,off,disable-gpu"), CHROME_PATH (CfT, optional)
const { spawn, execSync } = require('child_process');
const fs = require('fs'); const path = require('path');
const OUTDIR = path.resolve(process.env.OUTDIR || 'perf-results'); fs.mkdirSync(OUTDIR, { recursive: true });
const REPS = +(process.env.REPS || 3);
const ACCELS = (process.env.ACCELS || 'default,off,disable-gpu').split(',');
const VERSIONS = [['12.2.3', process.env.EXT_1223], ['12.3.0', process.env.EXT_1230]];
// perf/sandbox-iframe: the candidate (scenes back in the sandboxed iframe), if built.
if (process.env.EXT_PR38) VERSIONS.push(['pr38', process.env.EXT_PR38]);
if (process.env.EXT_CAND) VERSIONS.push(['candidate', process.env.EXT_CAND]);
// ChromaWave: WebGL. CosmicAurora, RoundSpectrum: pure 2D canvas. Butterchurn: WebGL2 (fixed preset).
const SCENES = [['ChromaWave', ''], ['CosmicAurora', ''], ['RoundSpectrum', ''], ['Butterchurn', '_Geiss - Artifact 01']].filter(
  ([s]) => !process.env.SCENES || process.env.SCENES.split(',').includes(s));

function run(env, timeoutMs = 150000) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [path.join(__dirname, 'measure.cjs')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = '';
    p.stdout.on('data', (d) => { so += d; }); p.stderr.on('data', (d) => { se += d; });
    const t = setTimeout(() => { se += '\nHARNESS TIMEOUT'; try { execSync(`taskkill /T /F /PID ${p.pid}`); } catch { p.kill('SIGKILL'); } }, timeoutMs);
    p.on('close', () => {
      clearTimeout(t);
      const line = so.split('\n').find((l) => l.startsWith('RESULT '));
      let r; try { r = line ? JSON.parse(line.slice(7)) : null; } catch { r = null; }
      if (!r) r = { errors: ['no RESULT line'] };
      if (se.trim()) r.stderr = se.slice(-2000);
      res(r);
    });
  });
}

(async () => {
  // 1. Which launch mode loads the extension in this Chrome?
  const probes = {};
  const modes = ['chrome-flag', 'chrome-cdp'].concat(process.env.CHROME_PATH ? ['cft'] : []);
  for (const m of modes) {
    probes[m] = await run({ PROBE: '1', LAUNCH: m, EXT: VERSIONS[1][1] }, 60000);
    console.log('probe', m, JSON.stringify({ ok: probes[m].ok, browserVersion: probes[m].browserVersion, extId: probes[m].extId, errors: probes[m].errors }));
  }
  fs.writeFileSync(path.join(OUTDIR, 'probes.json'), JSON.stringify(probes, null, 1));
  const LAUNCH = process.env.LAUNCH || (probes['chrome-flag'].ok ? 'chrome-flag' : probes['chrome-cdp'].ok ? 'chrome-cdp' : probes.cft?.ok ? 'cft' : null);
  if (!LAUNCH) { console.error('no launch mode loads the extension'); process.exit(1); }
  console.log('using launch mode', LAUNCH);

  // 2. Matrix, interleaved so slow drift on the runner spreads over all cells.
  const results = [];
  const gpuPageDone = new Set();
  for (let rep = 0; rep < REPS; rep++) {
    for (const accel of ACCELS) for (const [ver, ext] of VERSIONS) for (const [scene, preset] of SCENES) {
      const id = `${ver}_${scene}_${accel}_r${rep}`;
      const env = { LAUNCH, EXT: ext, ACCEL: accel, SCENE: scene, PRESET: preset, SHOT: path.join(OUTDIR, `${id}.jpg`) };
      if (!gpuPageDone.has(`${ver}_${accel}`)) { env.GPUPAGE = path.join(OUTDIR, `gpu_${ver}_${accel}`); gpuPageDone.add(`${ver}_${accel}`); }
      const t = Date.now();
      const r = await run(env);
      r.id = id; r.version = ver; r.rep = rep; r.wallMs = Date.now() - t;
      results.push(r);
      fs.writeFileSync(path.join(OUTDIR, `${id}.json`), JSON.stringify(r, null, 1));
      const s = r.summary || {};
      console.log(id.padEnd(40), `audio/s=${s.audioPerS} lat=${s.latP50}/${s.latP95} fps=${s.renderFps} rafCb=${s.rafCbP50} age=${s.ageAtRenderP50}/${s.ageAtRenderP95} offLate=${r.offscreenTimerLateP50} ack=${r.ackMs}(${r.ack?.activeSource}) rtt=${r.evalRttP50} lit=${r.litFraction} unsafeSS=${r.unsafeSwiftshaderFlags} gl=${JSON.stringify((r.frames || []).map((f) => f.gl && (f.gl.webgl2 ? f.gl.webgl2.renderer : f.gl.webgl ? 'webgl1:' + f.gl.webgl.renderer : 'none')))} frame=${s.renderFrame} errs=${r.errors?.length}`);
    }
  }
  fs.writeFileSync(path.join(OUTDIR, 'all.json'), JSON.stringify(results));
})();
