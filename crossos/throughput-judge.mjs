// Verdict logic for crossos/throughput.mjs sessions, shared by the measuring script (which adds 2 sessions per build
// when anything is off) and crossos/throughput-compare.mjs (which prints the summary). Builds are named in the sessions:
//   candidate  the build under test
//   baseline   the latest published release (or baseline_ref). Judged both ways; a missing scene or a different canvas
//              count fails unless the scene is listed in crossos/scene-changes.txt (then it warns)
//   anchor     optional fixed older release (v12.2.4), so small drops cannot add up across releases. Judged only for
//              drops in fresh-audio frames/s; missing scenes and canvas counts only warn
// Sessions carry round 'main' (3 per build), 'extra' (2 more per build) or 'warmup' (ignored). The extra sessions run
// when a check fails or when any single candidate session is below the line; the verdict then uses all 5. A scene that
// failed in main fails only if all 5 fail the same check (reference, kind); one that passed in main fails on any check
// all 5 fail. A regression in only some sessions never moves a median of 3, so a scene also fails when 2 of its
// candidate sessions are below the line and no reference session is. Duplicate audio frames mean the offscreen
// document runs two capture loops (the harness now waits for audio and checks for one loop before the first scene).

// Noise on windows-latest (WARP, 1920x1080, 2027-01-02): in 1,959 candidate scene-sessions of A/A and head jobs one
// session fell below the line (AudioTerrain, light, 0.84), never two in one scene and job; 3 of 1,959 reference
// sessions fell below their own median's line; none of 6,643 12.2.x scene-sessions had a duplicate audio frame, and
// with one capture loop checked none of 2,856 scene-sessions in any build (12.3.0 included).
// Per-scene medians: 0.95-1.07. See TESTING.md "Audio throughput guard".
export const LIMITS = {
    light: 45, // a scene whose reference median is at least this many audio frames/s is light
    lightFail: 0.85,
    heavyFail: 0.7,
    heavyWarn: 0.85,
    high: 1.25, // baseline only; a warning unless duplicate audio frames rise too
    minDiff: (ref) => Math.max(2, 0.1 * ref), // frames/s: a ratio only counts with at least this absolute difference
    minSessions: 2, // candidate sessions below the line (with no reference session below it) that fail a scene
    minRender: 5, // frames/s, median, every build
    minBest: 20, // a reference whose best scene stays below this measured nothing
};

// audioPerS: distinct audio frames reaching the render frame. freshPerS: rendered frames before which newer audio had
// arrived than before the frame before (it does not show that the scene used it; drawing is e2e's job).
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

// One scene against one reference over the given rounds.
// fails: [{ key, kind, text }] (kind 'lower' | 'higher' | 'duplicates' | 'error'); trigger: a single candidate session
// is off (below the line, or with duplicates the baseline never has), so the extra sessions should run.
function relative(rowsOf, scene, ref, rounds) {
    const out = { fails: [], warns: [], cells: {}, trigger: false };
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
            out.fails.push({ key: `${ref.name} error`, kind: 'error', text: `${ref.name} measured 0 ${label}: the measurement is broken` });
            continue;
        }
        const d = LIMITS.minDiff(bm);
        const below = (v) => v < failAt * bm && bm - v >= d;
        state[key] = {
            what: `${label} ${f1(cm)} vs ${f1(bm)} in ${ref.name} (${pct(cm / bm)})`,
            low: below(cm),
            warn: !out.light && cm < LIMITS.heavyWarn * bm && bm - cm >= d,
            high: cm > LIMITS.high * bm && cm - bm >= d,
            candBelow: c.filter((v) => typeof v === 'number' && below(v)),
            refBelow: b.filter((v) => typeof v === 'number' && below(v)).length,
        };
    }
    const { audioPerS: a, freshPerS: f } = state;
    const lowKey = { key: `${ref.name} lower`, kind: 'lower' };
    if (f?.candBelow.length) out.trigger = true;
    if (f?.low) out.fails.push({ ...lowKey, text: `${f.what}, below ${pct(failAt)}` });
    else if (f && f.candBelow.length >= LIMITS.minSessions && f.refBelow === 0)
        out.fails.push({
            ...lowKey,
            text: `fresh-audio frames/s below ${pct(failAt)} of ${ref.name}'s ${f1(out.cells.freshPerS.bm)} in ${f.candBelow.length} of ${candRows.length} candidate sessions (${f.candBelow.map(f1).join(', ')}) and in no ${ref.name} session`,
        });
    else if (f?.warn) out.warns.push(f.what);
    if (f?.candBelow.length && !out.fails.some((x) => x.key === lowKey.key))
        out.warns.push(
            `fresh-audio frames/s below ${pct(failAt)} of ${ref.name}'s ${f1(out.cells.freshPerS.bm)} in ${f.candBelow.length} of ${candRows.length} candidate sessions (${f.candBelow.map(f1).join(', ')})${f.refBelow ? ` and in ${f.refBelow} ${ref.name} session(s)` : ''}`,
        );
    if (ref.twoSided) {
        if (a?.low && !f?.low) out.warns.push(`${a.what}, below ${pct(failAt)}, while fresh-audio frames/s held`);
        else if (a?.warn && !f?.low) out.warns.push(a.what);
        const dups = (rows) => rows.map((r) => r.duplicates ?? 0);
        const dupC = dups(candRows);
        const dupB = dups(refRows);
        const dupSessions = dupC.filter((x) => x > 0).length;
        const high = [a, f].filter((s) => s?.high).map((s) => s.what);
        const rise = high.length ? `; ${high.join(', ')}` : '';
        if (dupSessions && !dupB.some((x) => x > 0)) out.trigger = true;
        if (dupSessions >= LIMITS.minSessions && !dupB.some((x) => x > 0))
            out.fails.push({
                key: `${ref.name} duplicates`,
                kind: 'duplicates',
                text: `duplicate audio frames in ${dupSessions} of ${candRows.length} candidate sessions (${dupC.join(', ')} per scene), none in ${ref.name}${rise}`,
            });
        else if (high.length && (median(dupC) ?? 0) > (median(dupB) ?? 0))
            out.fails.push({ key: `${ref.name} higher`, kind: 'higher', text: `${high.join(', ')}, above ${pct(LIMITS.high)}, with more duplicate audio frames (median ${median(dupC)} vs ${median(dupB)})` });
        else if (high.length) out.warns.push(`${high.join(', ')}, above ${pct(LIMITS.high)}`);
        if (dupSessions && dupSessions < LIMITS.minSessions && !dupB.some((x) => x > 0))
            out.warns.push(`duplicate audio frames in ${dupSessions} of ${candRows.length} candidate sessions (${dupC.join(', ')} per scene), none in ${ref.name}`);
    }
    const candFps = median(candRows.map((r) => r.renderFps));
    const refFps = median(refRows.map((r) => r.renderFps));
    if (candFps !== null && candFps < LIMITS.minRender)
        out.fails.push({ key: 'candidate render', kind: 'lower', text: `candidate renders at ${f1(candFps)} fps (median; under ${LIMITS.minRender})` });
    if (refFps !== null && refFps < LIMITS.minRender)
        out.fails.push({ key: `${ref.name} render`, kind: 'error', text: `${ref.name} renders at ${f1(refFps)} fps (median; under ${LIMITS.minRender}): the measurement is broken` });
    return out;
}

// problems: [{ kind: 'lower' | 'higher' | 'duplicates' | 'error', text }]; any problem fails the job.
// remeasure: true when a check failed or a single candidate session was off in the main round (crossos/throughput.mjs
// then adds 2 sessions per build and the verdict uses all of them).
// changedScenes: scenes listed in crossos/scene-changes.txt (removed, renamed or restructured on purpose).
export function judge(sessions, { expectBackend = '', changedScenes = [] } = {}) {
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
        // A missing scene or a different canvas count: hard against the baseline unless listed as changed on purpose;
        // a warning against the anchor. Shown either way.
        const structural = (scene, text) => {
            if (!ref.twoSided) warnings.push(text);
            else if (changedScenes.includes(scene)) warnings.push(`${text} (listed in crossos/scene-changes.txt)`);
            else err(`${text} (if on purpose, list ${scene} in crossos/scene-changes.txt)`);
        };
        const refScenes = scenesOf(ref.name);
        let best = 0;
        for (const scene of refScenes) {
            if (!candScenes.has(scene)) {
                structural(scene, `${scene}: measured in ${ref.name} but missing from the candidate`);
                continue;
            }
            best = Math.max(best, median(rowsOf(ref.name, scene, ['main']).map((r) => r.audioPerS)) ?? 0);
            const refCanvases = mode(rowsOf(ref.name, scene, ALL).map((r) => r.canvases));
            const candCanvases = mode(rowsOf('candidate', scene, ALL).map((r) => r.canvases));
            if (refCanvases !== undefined && candCanvases !== undefined && refCanvases !== candCanvases)
                structural(scene, `${scene}: ${candCanvases} canvases in the candidate, ${refCanvases} in ${ref.name}`);
            const main = relative(rowsOf, scene, ref, ['main']);
            const all = hasExtra ? relative(rowsOf, scene, ref, ALL) : null;
            const shown = all ?? main;
            let verdict = 'ok';
            if (main.fails.length || main.trigger) remeasure = true;
            if (!all) {
                if (main.fails.length) verdict = 'FAIL';
                for (const f of main.fails) problems.push({ kind: f.kind, text: `${scene}: ${f.text} (3 sessions each, no extra sessions)` });
            } else {
                const mainKeys = new Set(main.fails.map((f) => f.key));
                const held = all.fails.filter((f) => !main.fails.length || mainKeys.has(f.key));
                if (held.length) {
                    verdict = 'FAIL';
                    const note = main.fails.length ? 'all 5 sessions, as in the first 3' : 'all 5 sessions; passed in the first 3';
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
        const fps = median(rowsOf('candidate', scene, ALL).map((r) => r.renderFps));
        if (fps !== null && fps < LIMITS.minRender)
            problems.push({ kind: 'lower', text: `${scene}: candidate renders at ${f1(fps)} fps (median; under ${LIMITS.minRender})` });
    }
    return { problems, warnings, rows, remeasure, refs, hasExtra };
}
