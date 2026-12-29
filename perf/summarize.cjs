// node summarize.cjs <outdir>  -> markdown table on stdout
const fs = require('fs'); const path = require('path');
const dir = process.argv[2];
const all = JSON.parse(fs.readFileSync(path.join(dir, 'all.json'), 'utf8'));
const med = (a) => { a = a.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((x, y) => x - y); if (!a.length) return '-'; const m = a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2; const f = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(1)); return a.length > 1 ? `${f(m)} (${f(a[0])}-${f(a[a.length - 1])})` : f(m); };
const rend = (g) => { if (!g || typeof g !== 'object') return String(g); const x = g.webgl2 || g.webgl; const o = g.offscreenWebgl2; return `${x ? x.renderer : 'NO WebGL'}${o && o.renderer !== x?.renderer ? ` / offscreen: ${o.renderer}` : !o ? ' / offscreen: none' : ''}`; };
const groups = new Map();
for (const r of all) { const k = `${r.version}|${r.scene}|${r.accel}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
const lines = [];
const b = all.find((r) => r.browserVersion); lines.push(`Browser: ${b?.browserVersion} (launch: ${b?.launch})`, '');
lines.push('| version | scene | accel | n ok | audio frames/s | latency p50 ms | latency p95 ms | render fps | rAF callback p50 ms | audio age at render p50 ms | age p95 ms | offscreen timer late p50 ms | ack ms | eval rtt ms | lit fraction | console err/warn (median) | unsafe-swiftshader flags | WebGL renderer (render frame) | ui scene / preset |');
lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const [k, rs] of groups) {
  const [v, s, a] = k.split('|');
  const ok = rs.filter((r) => r.summary);
  const rf = ok[0] && ok[0].frames.find((f) => f.url === ok[0].summary.renderFrame);
  const renderers = [...new Set(ok.map((r) => rend(r.frames.find((f) => f.url === r.summary.renderFrame)?.gl)))].join(' ; ');
  const ui = [...new Set(ok.flatMap((r) => r.frames.map((f) => f.ui).filter((u) => u && u.selectedScene).map((u) => `${u.selectedScene}${u.preset ? ' / ' + u.preset : ''}`)))].join(' ; ');
  lines.push(`| ${v} | ${s} | ${a} | ${ok.length}/${rs.length} | ${med(ok.map((r) => r.summary.audioPerS))} | ${med(ok.map((r) => r.summary.latP50))} | ${med(ok.map((r) => r.summary.latP95))} | ${med(ok.map((r) => r.summary.renderFps))} | ${med(ok.map((r) => r.summary.rafCbP50))} | ${med(ok.map((r) => r.summary.ageAtRenderP50))} | ${med(ok.map((r) => r.summary.ageAtRenderP95))} | ${med(ok.map((r) => r.offscreenTimerLateP50))} | ${med(ok.map((r) => r.ackMs))} | ${med(ok.map((r) => r.evalRttP50))} | ${med(ok.map((r) => r.litFraction))} | ${med(rs.map((r) => (r.logs || []).length))} | ${[...new Set(rs.map((r) => r.unsafeSwiftshaderFlags))].join(',')} | ${renderers} | ${ui} |`);
  void rf;
}
lines.push('', '### Other frames (12.2.3: animation window top frame vs sandbox iframe)', '');
for (const [k, rs] of groups) {
  const r = rs.find((x) => x.summary); if (!r) continue;
  for (const f of r.frames) lines.push(`- ${k} r${r.rep} ${f.url}: rt=${JSON.stringify(f.rt || null)} pm=${JSON.stringify(f.pm || null)} raf/s=${f.rafPerS ?? '-'} drawImage/s=${f.drawPerS ?? '-'} drawImageP50=${f.drawImageP50 ?? '-'} gl=${rend(f.gl)}`);
}
lines.push('', '### GPU info per accel mode (CDP SystemInfo.getInfo, first ok run)', '');
for (const a of [...new Set(all.map((r) => r.accel))]) { const r = all.find((x) => x.accel === a && x.gpuInfo); if (r) lines.push(`- ${a}: \`${JSON.stringify(r.gpuInfo)}\``); }
lines.push('', '### chrome://gpu per version x accel', '');
for (const r of all) if (r.gpuPageFeatureStatus || r.gpuPageProblems) lines.push(`- ${r.version} ${r.accel}: cmdline unsafe-swiftshader count=${(r.gpuPageCmdline || '').split('enable-unsafe-swiftshader').length - 1}`, '```', (r.gpuPageFeatureStatus || '').slice(0, 900), (r.gpuPageProblems || '').slice(0, 700), '```');
const pol = all.find((r) => r.policyPage); if (pol) lines.push('', '### chrome://policy (first capture)', '```', pol.policyPage.slice(0, 800), '```');
lines.push('', '### Console errors/warnings (distinct, first 25)', '');
const errs = new Map(); for (const r of all) for (const l of r.logs || []) { const k = `${r.version} ${r.scene}: ${l.slice(0, 220)}`; errs.set(k, (errs.get(k) || 0) + 1); }
[...errs].slice(0, 25).forEach(([k, n]) => lines.push(`- (${n}x) ${k.replace(/\|/g, '/')}`));
lines.push('', '### Restart-capture ack breakdown (ms after the harness sends it; first run of each Butterchurn cell)', '');
for (const [k, rs] of groups) { if (!k.includes('Butterchurn')) continue; for (const r of rs) if (r.ackSteps) lines.push(`- ${k} r${r.rep} ack=${r.ackMs}: ${r.ackSteps.join(' | ')}`); }
lines.push('', '### Errors / failed runs', '');
for (const r of all) if (r.errors?.length || !r.summary || r.ack?.timeout || r.ack?.activeSource !== 'microphone') lines.push(`- ${r.id}: ack=${JSON.stringify(r.ack)} errors=${JSON.stringify(r.errors).slice(0, 500)}`);
console.log(lines.join('\n'));
