#!/usr/bin/env node
// Fails when the built manifest differs from the committed snapshot, so a permission/CSP/
// commands (or any other manifest) change needs a deliberate snapshot update.
// Only the version is ignored; every other key is compared.
//
//   node scripts/check-manifest.mjs            # check (run `pnpm run build` first)
//   node scripts/check-manifest.mjs --update   # rewrite the snapshot from the build
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BUILT = process.env.MANIFEST_PATH ?? '.output/chrome-mv3/manifest.json';
const SNAPSHOT = 'scripts/manifest-snapshot.json';
const IGNORED = new Set(['version', 'version_name']);

if (!existsSync(BUILT)) {
    console.error(`${BUILT} not found. Run \`pnpm run build\` first.`);
    process.exit(1);
}
const manifest = JSON.parse(readFileSync(BUILT, 'utf8'));
const built = Object.fromEntries(Object.entries(manifest).filter(([k]) => !IGNORED.has(k)));
const pretty = (v) => JSON.stringify(v, null, 4);

if (process.argv.includes('--update')) {
    writeFileSync(SNAPSHOT, `${pretty(built)}\n`);
    console.log(`Updated ${SNAPSHOT}`);
    process.exit(0);
}

const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
const keys = [...new Set([...Object.keys(snapshot), ...Object.keys(built)])];
const changed = keys.filter((k) => pretty(snapshot[k]) !== pretty(built[k]));
if (changed.length === 0) {
    console.log(`Manifest matches ${SNAPSHOT} (${keys.length} keys, version ignored).`);
    process.exit(0);
}

console.error(`Built manifest differs from ${SNAPSHOT}:\n`);
for (const k of changed) {
    console.error(`${k}:`);
    console.error(`  snapshot: ${k in snapshot ? JSON.stringify(snapshot[k]) : '(absent)'}`);
    console.error(`  built:    ${k in built ? JSON.stringify(built[k]) : '(absent)'}\n`);
}
console.error(
    'If this change is intended (new permissions can disable the extension for existing users\n' +
        'until they accept them), run `pnpm run build && pnpm run check:manifest --update` and commit the snapshot.',
);
process.exit(1);
