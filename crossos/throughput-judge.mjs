// Verdict logic for crossos/throughput.mjs sessions, shared by the measuring script (which re-measures failing scenes
// once) and crossos/throughput-compare.mjs (which prints the summary). Builds are named in the sessions:
//   candidate  the build under test
//   baseline   judged both ways: too low is a regression, too high means the pipeline or the measurement changed
//   anchor     optional fixed older release (v12.2.4), judged for regressions only, so small drops cannot add up
//              across baseline bumps
// Sessions carry round 'main', 'retry' (re-measure of the scenes that failed in main) or 'warmup' (ignored).

// Noise on windows-latest (WARP, 2027-01-02, 21 scenes per job): v12.2.4 against itself gave 0.97-1.03 in light scenes
// and 0.81-1.07 in heavy ones (Butterchurn, DancingHorizon, CosmicAurora: the capture loop is starved there). 12.3.0
// fell to 0.44-0.58 in Butterchurn and CosmicAurora. See TESTING.md "Audio throughput guard".
export const LIMITS = {
    light: 45, // a scene whose reference median is at least this many audio frames/s is light
    lightFail: 0.85,
    heavyFail: 0.7,
    heavyWarn: 0.85,
    high: 1.25, // baseline only
    minDiff: 4, // frames/s: a ratio only counts with at least this absolute difference
    minRender: 5, // frames/s, absolute, every build
    minBest: 20, // a reference whose best scene stays below this measured nothing
};

// Judged relative to the references. audioPerS: distinct audio frames reaching the render frame. freshPerS: rendered
// frames that had new audio since the previous frame (what the user sees move; capped by the render rate).
export const METRICS = [
    { key: 'audioPerS', label: 'audio frames/s' },
    { key: 'freshPerS', label: 'frames with fresh audio/s' },
];

export const median = (a) => {
    const s = a.filter((x) => typeof x === 'number').sort((x, y) => x - y);
    if (!s.length) return null;
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const mode = (a) => {
    const n = new Map();
    for (const x of a) n.set(x, (n.get(x) ?? 0) + 1);
    return [...n.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
};
const f1 = (x) => (x === null || x === undefined ? '-' : x.toFixed(1));
const pct = (x) => `${Math.round(x * 100)}%`;

const REFS = [
    { name: 'baseline', twoSided: true },
    { name: 'anchor', twoSided: false },
];

// Relative check of one scene against one reference, from one round's rows. Returns { fails, warns, cells }.
function relative(rowsOf, scene, ref, round) {
    const out = { fails: [], warns: [], cells: {} };
    const refAudio = median(rowsOf(ref.name, scene, round).map((r) => r.audioPerS));
    const light = refAudio !== null && refAudio >= LIMITS.light;
    out.light = light;
    const failAt = light ? LIMITS.lightFail : LIMITS.heavyFail;
    for (const { key, label } of METRICS) {
        const b = rowsOf(ref.name, scene, round).map((r) => r[key]);
        const c = rowsOf('candidate', scene, round).map((r) => r[key]);
        const bm = median(b);
        const cm = median(c);
        out.cells[key] = { b, c, bm, cm, ratio: bm && cm !== null ? cm / bm : null };
        if (bm === null || cm === null) continue;
        const what = `${label} ${f1(cm)} vs ${f1(bm)} in ${ref.name} (${pct(cm / bm)})`;
        if (cm < failAt * bm && bm - cm >= LIMITS.minDiff) out.fails.push({ kind: 'lower', text: `${what}, below ${pct(failAt)}` });
        else if (!light && cm < LIMITS.heavyWarn * bm && bm - cm >= LIMITS.minDiff) out.warns.push(`${what}`);
        if (ref.twoSided && cm > LIMITS.high * bm && cm - bm >= LIMITS.minDiff)
            out.fails.push({ kind: 'higher', text: `${what}, above ${pct(LIMITS.high)}: the audio path or the measurement changed` });
    }
    for (const name of ['candidate', ref.name]) {
        for (const r of rowsOf(name, scene, round))
            if (r.renderFps < LIMITS.minRender)
                out.fails.push({ kind: name === 'candidate' ? 'lower' : 'error', text: `${name} renders at ${f1(r.renderFps)} fps (under ${LIMITS.minRender})` });
    }
    return out;
}

// problems: [{ kind: 'lower' | 'higher' | 'error', text }]; any problem fails the job.
// remeasure: scenes whose relative or render-rate checks failed in the main round (crossos/throughput.mjs re-measures
// them once; a scene only fails when the re-measure fails too).
export function judge(sessions, { expectBackend = '' } = {}) {
    const measured = sessions.filter((s) => s.round !== 'warmup');
    const problems = [];
    const warnings = [];
    const err = (text) => problems.push({ kind: 'error', text });
    const rowsOf = (build, scene, round) =>
        measured
            .filter((s) => s.build === build && (s.round ?? 'main') === round)
            .flatMap((s) => s.scenes.filter((r) => r.scene === scene && !r.error));
    const builds = new Set(measured.map((s) => s.build));
    const refs = REFS.filter((r) => builds.has(r.name));
    if (!builds.has('candidate')) err('no candidate session');
    if (!refs.length) err('no baseline session');

    for (const s of measured) {
        const tag = `${s.build} ${s.round ?? 'main'} r${s.rep}`;
        for (const e of s.errors) err(`session ${tag} failed: ${e.split('\n')[0]}`);
        for (const r of s.scenes) {
            if (r.error) err(`${tag} ${r.scene}: ${r.error}`);
            else if (r.visibility !== 'visible') err(`${tag} ${r.scene}: window ${r.visibility}`);
            else if (!r.canvases) err(`${tag} ${r.scene}: no canvas in the frame that renders`);
        }
        const backend = s.backend?.glImplementationParts ?? '';
        if (expectBackend && s.errors.length === 0 && !backend.includes(expectBackend))
            err(`${tag}: GPU backend ${backend || 'unknown'}, expected ${expectBackend}`);
    }

    const scenesOf = (build) =>
        new Set(measured.filter((s) => s.build === build && (s.round ?? 'main') === 'main').flatMap((s) => s.scenes.map((r) => r.scene)));
    const candScenes = scenesOf('candidate');
    const rows = [];
    const remeasure = new Set();
    for (const ref of refs) {
        const refScenes = scenesOf(ref.name);
        let best = 0;
        for (const scene of [...refScenes, ...[...candScenes].filter((s) => !refScenes.has(s))]) {
            if (!candScenes.has(scene)) {
                err(`${scene}: measured in ${ref.name} but missing from the candidate`);
                continue;
            }
            if (!refScenes.has(scene)) {
                warnings.push(`${scene}: new in the candidate, not in ${ref.name}; only the absolute checks apply`);
                continue;
            }
            const main = relative(rowsOf, scene, ref, 'main');
            best = Math.max(best, median(rowsOf(ref.name, scene, 'main').map((r) => r.audioPerS)) ?? 0);
            const refCanvases = mode(rowsOf(ref.name, scene, 'main').map((r) => r.canvases));
            const candCanvases = mode(rowsOf('candidate', scene, 'main').map((r) => r.canvases));
            if (refCanvases !== undefined && candCanvases !== undefined && refCanvases !== candCanvases)
                err(`${scene}: ${candCanvases} canvases in the candidate, ${refCanvases} in ${ref.name}`);
            let verdict = 'ok';
            let retry = null;
            if (main.fails.length) {
                remeasure.add(scene);
                const hasRetry = rowsOf('candidate', scene, 'retry').length && rowsOf(ref.name, scene, 'retry').length;
                if (!hasRetry) {
                    verdict = 'FAIL';
                    for (const f of main.fails) problems.push({ kind: f.kind, text: `${scene}: ${f.text} (not re-measured)` });
                } else {
                    retry = relative(rowsOf, scene, ref, 'retry');
                    if (retry.fails.length) {
                        verdict = 'FAIL';
                        for (const f of retry.fails) problems.push({ kind: f.kind, text: `${scene}: ${f.text}; failed in the main round too` });
                    } else {
                        verdict = 'ok on re-measure';
                        warnings.push(`${scene}: ${main.fails.map((f) => f.text).join('; ')} in the main round, ok when re-measured`);
                    }
                }
            } else if (main.warns.length) {
                verdict = 'warn';
                warnings.push(`${scene}: ${main.warns.join('; ')}`);
            }
            rows.push({ ref: ref.name, scene, light: main.light, cells: main.cells, retry, verdict });
        }
        if (refScenes.size && best < LIMITS.minBest)
            err(`${ref.name} reaches at most ${f1(best)} audio frames/s in any scene: the measurement is broken`);
    }
    // Absolute render-rate check for scenes only the candidate has.
    for (const scene of candScenes) {
        if (refs.some((ref) => scenesOf(ref.name).has(scene))) continue;
        for (const r of rowsOf('candidate', scene, 'main'))
            if (r.renderFps < LIMITS.minRender) problems.push({ kind: 'lower', text: `${scene}: candidate renders at ${f1(r.renderFps)} fps` });
    }
    return { problems, warnings, rows, remeasure, refs };
}
