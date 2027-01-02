// Verdict logic for crossos/throughput.mjs sessions, shared by the measuring script (which adds 2 sessions per build
// when anything fails) and crossos/throughput-compare.mjs (which prints the summary). Builds are named in the sessions:
//   candidate  the build under test
//   baseline   the latest published release (or baseline_ref). Judged both ways; missing scenes and canvas counts
//              are hard failures
//   anchor     optional fixed older release (v12.2.4), so small drops cannot add up across releases. Judged only for
//              a drop in fresh-audio frames/s; missing scenes and canvas counts only warn (scenes may change on purpose)
// Sessions carry round 'main' (3 per build), 'extra' (2 more per build, only when main failed) or 'warmup' (ignored).
// With extra sessions the verdict is the median of all 5. A scene that failed in main fails only if the median of all 5
// fails the same check (reference, kind, metric); a scene that passed in main fails on any check all 5 fail (12.3.0's
// Butterchurn starved only from the third session on).

// Noise on windows-latest (WARP, 1920x1080, 2027-01-02, 21 scenes per job): v12.2.4 against itself 0.96-1.07 in both
// metrics (3 jobs); earlier on a 1024x768 screen heavy scenes ranged 0.81-1.07, light ones 0.97-1.03. 12.3.0 fell to
// 0.49-0.51 of v12.2.4's fresh-audio frames/s in DancingHorizon. See TESTING.md "Audio throughput guard".
export const LIMITS = {
    light: 45, // a scene whose reference median is at least this many audio frames/s is light
    lightFail: 0.85,
    heavyFail: 0.7,
    heavyWarn: 0.85,
    high: 1.25, // baseline only; a warning unless duplicate audio frames rise too
    minDiff: (ref) => Math.max(2, 0.1 * ref), // frames/s: a ratio only counts with at least this absolute difference
    minRender: 5, // frames/s, absolute, every build
    minBest: 20, // a reference whose best scene stays below this measured nothing
};

// audioPerS: distinct audio frames reaching the render frame. freshPerS: rendered frames that had newer audio than the
// frame before (audio arrived before the frame; whether the scene drew it is e2e's job).
export const METRICS = [
    { key: 'audioPerS', label: 'audio frames/s' },
    { key: 'freshPerS', label: 'fresh-audio frames/s' },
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

// One scene against one reference over the given rounds. fails: [{ key, kind, text }] ('lower' | 'higher' | 'error').
function relative(rowsOf, scene, ref, rounds) {
    const out = { fails: [], warns: [], cells: {} };
    const refRows = rowsOf(ref.name, scene, rounds);
    const candRows = rowsOf('candidate', scene, rounds);
    const refAudio = median(refRows.map((r) => r.audioPerS));
    out.light = refAudio !== null && refAudio >= LIMITS.light;
    const failAt = out.light ? LIMITS.lightFail : LIMITS.heavyFail;
    const state = {};
    for (const { key, label } of METRICS) {
        const b = refRows.map((r) => r[key]);
        const c = candRows.map((r) => r[key]);
        const bm = median(b);
        const cm = median(c);
        out.cells[key] = { b, c, bm, cm, ratio: bm && cm !== null ? cm / bm : null };
        if (bm === null || cm === null) continue;
        if (bm === 0) {
            out.fails.push({ key: `${ref.name} error ${key}`, kind: 'error', text: `${ref.name} measured 0 ${label}: the measurement is broken` });
            continue;
        }
        const d = LIMITS.minDiff(bm);
        state[key] = {
            what: `${label} ${f1(cm)} vs ${f1(bm)} in ${ref.name} (${pct(cm / bm)})`,
            low: cm < failAt * bm && bm - cm >= d,
            warn: !out.light && cm < LIMITS.heavyWarn * bm && bm - cm >= d,
            high: cm > LIMITS.high * bm && cm - bm >= d,
        };
    }
    const { audioPerS: a, freshPerS: f } = state;
    if (f?.low) out.fails.push({ key: `${ref.name} lower freshPerS`, kind: 'lower', text: `${f.what}, below ${pct(failAt)}` });
    else if (f?.warn) out.warns.push(f.what);
    if (ref.twoSided) {
        if (a?.low && !f?.low) out.warns.push(`${a.what}, below ${pct(failAt)}, while fresh-audio frames/s held`);
        else if (a?.warn && !f?.low) out.warns.push(a.what);
        const dupB = median(refRows.map((r) => r.duplicates ?? 0)) ?? 0;
        const dupC = median(candRows.map((r) => r.duplicates ?? 0)) ?? 0;
        for (const [key, s] of [
            ['audioPerS', a],
            ['freshPerS', f],
        ]) {
            if (!s?.high) continue;
            if (dupC > dupB)
                out.fails.push({
                    key: `${ref.name} higher ${key}`,
                    kind: 'higher',
                    text: `${s.what}, above ${pct(LIMITS.high)}, with more duplicate audio frames (median ${dupC} vs ${dupB} per scene)`,
                });
            else out.warns.push(`${s.what}, above ${pct(LIMITS.high)}`);
        }
    }
    for (const [name, rows] of [
        ['candidate', candRows],
        [ref.name, refRows],
    ]) {
        const low = rows.filter((r) => r.renderFps < LIMITS.minRender);
        if (low.length)
            out.fails.push({
                key: `${name} render`,
                kind: name === 'candidate' ? 'lower' : 'error',
                text: `${name} renders at ${low.map((r) => f1(r.renderFps)).join(', ')} fps (under ${LIMITS.minRender})`,
            });
    }
    return out;
}

// problems: [{ kind: 'lower' | 'higher' | 'error', text }]; any problem fails the job.
// remeasure: true when a relative or render-rate check failed in the main round (crossos/throughput.mjs then adds 2
// sessions per build and the verdict uses all of them).
export function judge(sessions, { expectBackend = '' } = {}) {
    const measured = sessions.filter((s) => s.round !== 'warmup');
    const problems = [];
    const warnings = [];
    const err = (text) => problems.push({ kind: 'error', text });
    const roundOf = (s) => s.round ?? 'main';
    const rowsOf = (build, scene, rounds) =>
        measured
            .filter((s) => s.build === build && rounds.includes(roundOf(s)))
            .flatMap((s) => s.scenes.filter((r) => r.scene === scene && !r.error));
    const builds = new Set(measured.map((s) => s.build));
    const refs = REFS.filter((r) => builds.has(r.name));
    if (!builds.has('candidate')) err('no candidate session');
    if (!refs.length) err('no baseline session');
    const hasExtra = measured.some((s) => roundOf(s) === 'extra');
    const ALL = ['main', 'extra'];

    for (const s of measured) {
        const tag = `${s.build} ${roundOf(s)} r${s.rep}`;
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

    const scenesOf = (build) => new Set(measured.filter((s) => s.build === build).flatMap((s) => s.scenes.map((r) => r.scene)));
    const candScenes = scenesOf('candidate');
    const rows = [];
    let remeasure = false;
    for (const ref of refs) {
        // Differences in the scene list or canvas count are hard against the baseline, warnings against the anchor.
        const structural = (text) => (ref.twoSided ? err(text) : warnings.push(text));
        const refScenes = scenesOf(ref.name);
        let best = 0;
        for (const scene of refScenes) {
            if (!candScenes.has(scene)) {
                structural(`${scene}: measured in ${ref.name} but missing from the candidate`);
                continue;
            }
            best = Math.max(best, median(rowsOf(ref.name, scene, ['main']).map((r) => r.audioPerS)) ?? 0);
            const refCanvases = mode(rowsOf(ref.name, scene, ALL).map((r) => r.canvases));
            const candCanvases = mode(rowsOf('candidate', scene, ALL).map((r) => r.canvases));
            if (refCanvases !== undefined && candCanvases !== undefined && refCanvases !== candCanvases)
                structural(`${scene}: ${candCanvases} canvases in the candidate, ${refCanvases} in ${ref.name}`);
            const main = relative(rowsOf, scene, ref, ['main']);
            const all = hasExtra ? relative(rowsOf, scene, ref, ALL) : null;
            const shown = all ?? main;
            let verdict = 'ok';
            if (main.fails.length) remeasure = true;
            if (!all) {
                if (main.fails.length) verdict = 'FAIL';
                for (const f of main.fails) problems.push({ kind: f.kind, text: `${scene}: ${f.text} (3 sessions each, no extra sessions)` });
            } else {
                const mainKeys = new Set(main.fails.map((f) => f.key));
                const held = all.fails.filter((f) => !main.fails.length || mainKeys.has(f.key));
                if (held.length) {
                    verdict = 'FAIL';
                    const note = main.fails.length ? 'median of all 5 sessions, as in the first 3' : 'median of all 5 sessions; passed in the first 3';
                    for (const f of held) problems.push({ kind: f.kind, text: `${scene}: ${f.text} (${note})` });
                } else if (main.fails.length) {
                    verdict = 'warn';
                    warnings.push(`${scene}: ${main.fails.map((f) => f.text).join('; ')} in the first 3 sessions, not over all 5`);
                }
            }
            if (shown.warns.length) {
                if (verdict === 'ok') verdict = 'warn';
                warnings.push(`${scene}: ${shown.warns.join('; ')}`);
            }
            rows.push({ ref: ref.name, scene, light: shown.light, cells: shown.cells, verdict });
        }
        for (const scene of candScenes)
            if (!refScenes.has(scene)) warnings.push(`${scene}: new in the candidate, not in ${ref.name}; only the absolute checks apply`);
        if (refScenes.size && best < LIMITS.minBest)
            err(`${ref.name} reaches at most ${f1(best)} audio frames/s in any scene: the measurement is broken`);
    }
    // Render-rate floor for scenes only the candidate has.
    for (const scene of candScenes) {
        if (refs.some((ref) => scenesOf(ref.name).has(scene))) continue;
        for (const r of rowsOf('candidate', scene, ALL))
            if (r.renderFps < LIMITS.minRender) problems.push({ kind: 'lower', text: `${scene}: candidate renders at ${f1(r.renderFps)} fps` });
    }
    return { problems, warnings, rows, remeasure, refs, hasExtra };
}
