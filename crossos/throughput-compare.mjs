// Judges crossos/throughput.mjs output: per scene, the median audio frames/s of the candidate against the
// baseline measured in the same job. Prints a markdown table (for $GITHUB_STEP_SUMMARY) and exits 1 when:
//   - a scene's candidate median is below THRESHOLD x the baseline median and at least MIN_DROP frames/s lower,
//   - a session failed, a scene could not be measured, or the window was not visible,
//   - the baseline itself looks broken (best scene under MIN_BASELINE frames/s: no audio reaches any scene),
//   - EXPECT_BACKEND is set and the GPU backend does not contain it (e.g. d3d11-warp on Windows).
// Usage: node crossos/throughput-compare.mjs <sessions.json>
//   Env: BASELINE (baseline), CANDIDATE (candidate), THRESHOLD, MIN_DROP, MIN_BASELINE, EXPECT_BACKEND
import fs from 'node:fs';

// From run-to-run noise on windows-latest (2027-01-02, 21 scenes per job): v12.2.4 against itself (4 jobs) gave
// candidate/baseline 0.97-1.07; this branch against v12.2.4 (4 jobs) 0.97-1.03 except one DancingHorizon at 0.81.
// 12.3.0 fell to 0.44-0.58 on Butterchurn and CosmicAurora (2 jobs). See TESTING.md "Audio throughput guard".
const THRESHOLD = +(process.env.THRESHOLD || 0.7);
const MIN_DROP = +(process.env.MIN_DROP || 4);
const MIN_BASELINE = +(process.env.MIN_BASELINE || 20);
const BASE = process.env.BASELINE || 'baseline';
const CAND = process.env.CANDIDATE || 'candidate';
const EXPECT_BACKEND = process.env.EXPECT_BACKEND || '';

const sessions = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const problems = [];
const median = (a) => {
    const s = a.filter((x) => typeof x === 'number').sort((x, y) => x - y);
    if (!s.length) return null;
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const f1 = (x) => (x === null || x === undefined ? '-' : x.toFixed(1));

for (const s of sessions) {
    for (const e of s.errors) problems.push(`session ${s.build} r${s.rep} failed: ${e.split('\n')[0]}`);
    for (const r of s.scenes) {
        if (r.error) problems.push(`${s.build} r${s.rep} ${r.scene}: ${r.error}`);
        else if (r.visibility !== 'visible') problems.push(`${s.build} r${s.rep} ${r.scene}: window ${r.visibility}`);
    }
    const backend = s.backend?.glImplementationParts ?? '';
    if (EXPECT_BACKEND && s.errors.length === 0 && !backend.includes(EXPECT_BACKEND))
        problems.push(`${s.build} r${s.rep}: GPU backend ${backend || 'unknown'}, expected ${EXPECT_BACKEND}`);
}

const byBuild = (name) => sessions.filter((s) => s.build === name);
const values = (name, scene, key) =>
    byBuild(name).flatMap((s) => s.scenes.filter((r) => r.scene === scene && !r.error).map((r) => r[key]));
const scenesOf = (name) => new Set(byBuild(name).flatMap((s) => s.scenes.map((r) => r.scene)));
const candScenes = scenesOf(CAND);
const scenes = [...scenesOf(BASE)].filter((s) => candScenes.has(s));
if (!scenes.length) problems.push(`no scene measured for both ${BASE} and ${CAND}`);

const rows = [];
let bestBaseline = 0;
for (const scene of scenes) {
    const b = values(BASE, scene, 'audioPerS');
    const c = values(CAND, scene, 'audioPerS');
    const bm = median(b);
    const cm = median(c);
    const ratio = bm ? cm / bm : null;
    bestBaseline = Math.max(bestBaseline, bm ?? 0);
    const regressed = bm !== null && cm !== null && cm < THRESHOLD * bm && bm - cm >= MIN_DROP;
    if (regressed) problems.push(`${scene}: ${f1(cm)} audio frames/s vs ${f1(bm)} in ${BASE} (${(ratio * 100).toFixed(0)}%)`);
    const range = (a) => (a.length > 1 ? ` (${f1(Math.min(...a))}-${f1(Math.max(...a))})` : '');
    rows.push(
        `| ${scene} | ${f1(bm)}${range(b)} | ${f1(cm)}${range(c)} | ${ratio === null ? '-' : `${(ratio * 100).toFixed(0)}%`} | ${f1(median(values(BASE, scene, 'renderFps')))} / ${f1(median(values(CAND, scene, 'renderFps')))} | ${regressed ? '**FAIL**' : 'ok'} |`,
    );
}
if (scenes.length && bestBaseline < MIN_BASELINE)
    problems.push(`${BASE} reaches at most ${f1(bestBaseline)} audio frames/s in any scene: the measurement is broken`);

const first = (name) => byBuild(name).find((s) => s.errors.length === 0) ?? byBuild(name)[0];
const describe = (name) => {
    const s = first(name);
    return s ? `${name} ${s.extensionVersion ?? '?'}` : `${name} (no session)`;
};
const any = sessions.find((s) => s.browserVersion) ?? {};
const lines = [
    `### Audio throughput guard: ${problems.length ? 'FAIL' : 'pass'}`,
    '',
    `${describe(CAND)} vs ${describe(BASE)}, ${Math.max(byBuild(BASE).length, byBuild(CAND).length)} sessions each, ${any.durMs / 1000} s per scene. Chromium ${any.browserVersion ?? '?'}, backend \`${any.backend?.glImplementationParts ?? '?'}\`.`,
    `Fails when a scene's median falls below ${THRESHOLD * 100}% of ${BASE} and at least ${MIN_DROP} frames/s lower.`,
    '',
    `| scene | ${BASE} audio frames/s, median (min-max) | ${CAND} | ${CAND} / ${BASE} | rAF callbacks/s ${BASE} / ${CAND} | verdict |`,
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    'rAF callbacks/s counts every requestAnimationFrame callback in the frame the scene renders in (the scene loop plus any UI loops): a hint, not judged.',
    '',
];
if (problems.length) lines.push('**Problems**', '', ...problems.map((p) => `- ${p}`), '');
console.log(lines.join('\n'));
process.exitCode = problems.length ? 1 : 0;
