// Markdown summary of a Playwright JSON report: pass/fail/flaky/skipped counts and, per failed or flaky test,
// its first error line. Usage: node crossos/report-summary.mjs <report.json> <heading>
import fs from 'node:fs';

const [file, heading = 'Playwright'] = process.argv.slice(2);
if (!fs.existsSync(file)) {
    console.log(`### ${heading}\n\nNo report at ${file}: the run did not finish (timeout or crash). See the job log.\n`);
    process.exit(0);
}
const report = JSON.parse(fs.readFileSync(file, 'utf8'));
const strip = (s) => String(s ?? '').replace(/\u001b\[[0-9;]*m/g, '');
const tests = [];
const walk = (suite, titles) => {
    for (const s of suite.suites ?? []) walk(s, [...titles, s.title]);
    for (const spec of suite.specs ?? []) for (const t of spec.tests ?? []) tests.push({ title: spec.title, t });
};
for (const s of report.suites ?? []) walk(s, []);

const count = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
const bad = [];
for (const { title, t } of tests) {
    count[t.status] = (count[t.status] ?? 0) + 1;
    if (t.status === 'unexpected' || t.status === 'flaky') {
        const failed = t.results.find((r) => r.status !== 'passed' && r.status !== 'skipped') ?? t.results[0];
        const err = strip(failed?.error?.message ?? failed?.errors?.[0]?.message ?? failed?.status ?? '');
        const first = err.split('\n').find((l) => l.trim()) ?? '';
        const secs = Math.round((failed?.duration ?? 0) / 1000);
        bad.push(`| ${t.status === 'flaky' ? 'flaky' : 'fail'} | ${title.replace(/\|/g, '/')} | ${secs} s | ${first.trim().replace(/\|/g, '/').slice(0, 220)} |`);
    }
}
const mins = Math.round((report.stats?.duration ?? 0) / 60000);
const lines = [
    `### ${heading}`,
    '',
    `${tests.length} tests: **${count.expected} passed, ${count.unexpected} failed, ${count.flaky} flaky, ${count.skipped} skipped** (${mins} min).`,
    '',
];
if (bad.length) lines.push('| result | test | time | first error line |', '|---|---|---|---|', ...bad, '');
for (const e of report.errors ?? []) lines.push(`Run error: \`${strip(e.message).split('\n')[0].slice(0, 300)}\``, '');
console.log(lines.join('\n'));
