// Prints the verdict on crossos/throughput.mjs output as markdown (for $GITHUB_STEP_SUMMARY) and exits 1 on any
// problem. Rules and limits: crossos/throughput-judge.mjs.
// CANARY=1 inverts it for a candidate known to be slow (12.3.0): exits 0 only when the guard caught a drop that held on
// re-measure, and nothing else went wrong (a broken measurement proves nothing).
// Usage: node crossos/throughput-compare.mjs <sessions.json>   Env: EXPECT_BACKEND (e.g. d3d11-warp), CANARY
import fs from 'node:fs';
import { judge, LIMITS, median } from './throughput-judge.mjs';

const sessions = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { problems, warnings, rows, refs } = judge(sessions, { expectBackend: process.env.EXPECT_BACKEND || '' });

const f1 = (x) => (x === null || x === undefined ? '-' : x.toFixed(1));
const pct = (x) => (x === null || x === undefined ? '-' : `${Math.round(x * 100)}%`);
const range = (a) => (a.length > 1 ? ` (${f1(Math.min(...a))}-${f1(Math.max(...a))})` : '');
const measured = sessions.filter((s) => s.round !== 'warmup');
const main = (build) => measured.filter((s) => s.build === build && (s.round ?? 'main') === 'main');
const renderFps = (build, scene) =>
    median(main(build).flatMap((s) => s.scenes.filter((r) => r.scene === scene && !r.error).map((r) => r.renderFps)));
const describe = (name) => {
    const s = main(name).find((x) => x.errors.length === 0) ?? main(name)[0];
    return s ? `${name} ${s.extensionVersion ?? '?'}${s.source ? ` (${s.source})` : ''}` : `${name} (no session)`;
};
const any = measured.find((s) => s.browserVersion) ?? {};
const win = any.window;
const lines = [
    `### Audio throughput guard: ${problems.length ? 'FAIL' : 'pass'}`,
    '',
    `${describe('candidate')} vs ${refs.map((r) => describe(r.name)).join(' and ')}; ${main('candidate').length} sessions each after one discarded warm-up, ${any.durMs / 1000} s per scene.`,
    `Chromium ${any.browserVersion ?? '?'}, backend \`${any.backend?.glImplementationParts ?? '?'}\`${win ? `, window ${win.inner.join('x')} at devicePixelRatio ${win.dpr} on a ${win.screen.join('x')} screen` : ''}.`,
    `Fails below ${pct(LIMITS.lightFail)} of the reference in light scenes (reference at least ${LIMITS.light} audio frames/s), below ${pct(LIMITS.heavyFail)} in heavy ones (warns below ${pct(LIMITS.heavyWarn)}), above ${pct(LIMITS.high)} of the baseline, each only with a difference of at least ${LIMITS.minDiff} frames/s, and when any build renders under ${LIMITS.minRender} fps. A scene that fails is re-measured once and fails only if it fails again.`,
    '',
];
for (const ref of refs) {
    const B = ref.name;
    lines.push(
        `| scene (vs ${B}) | audio frames/s ${B} | candidate | ratio | fresh-audio frames/s ${B} | candidate | ratio | render fps ${B} / candidate | verdict |`,
        '|---|---|---|---|---|---|---|---|---|',
    );
    for (const r of rows.filter((x) => x.ref === B)) {
        const a = r.cells.audioPerS;
        const f = r.cells.freshPerS;
        const v = r.verdict === 'FAIL' ? '**FAIL**' : r.verdict;
        lines.push(
            `| ${r.scene}${r.light ? '' : ' (heavy)'} | ${f1(a.bm)}${range(a.b)} | ${f1(a.cm)}${range(a.c)} | ${pct(a.ratio)} | ${f1(f.bm)}${range(f.b)} | ${f1(f.cm)}${range(f.c)} | ${pct(f.ratio)} | ${f1(renderFps(B, r.scene))} / ${f1(renderFps('candidate', r.scene))} | ${v} |`,
        );
    }
    lines.push('');
}
lines.push(
    'audio frames/s: distinct audio frames that reach the frame the scene renders in. fresh-audio frames/s: rendered frames that had new audio since the previous one. render fps: distinct requestAnimationFrame timestamps in that frame. Medians of the sessions, (min-max).',
    '',
);
if (problems.length) lines.push('**Problems**', '', ...problems.map((p) => `- ${p.text}`), '');
if (warnings.length) lines.push('**Warnings**', '', ...warnings.map((w) => `- ${w}`), '');
if (process.env.CANARY === '1') {
    const drops = problems.filter((p) => p.kind === 'lower').length;
    const broken = problems.filter((p) => p.kind === 'error').length;
    const ok = drops > 0 && broken === 0;
    lines.unshift(
        `### Canary: ${ok ? 'pass' : '**FAIL**'}`,
        '',
        ok
            ? `The guard caught the known-slow candidate (${drops} drops), as it must.`
            : broken
              ? `The measurement itself failed (${broken} errors), so the canary proves nothing.`
              : 'The known-slow candidate passed: the guard no longer catches the regression it exists for.',
        '',
    );
    process.exitCode = ok ? 0 : 1;
} else process.exitCode = problems.length ? 1 : 0;
console.log(lines.join('\n'));
