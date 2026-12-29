#!/usr/bin/env node
// Fails when the security-relevant parts of the built manifest differ from the
// committed snapshot, so a permission/CSP/commands change needs a deliberate update.
//
//   node scripts/check-manifest.mjs            # check (run `pnpm run build` first)
//   node scripts/check-manifest.mjs --update   # rewrite the snapshot from the build
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BUILT = process.env.MANIFEST_PATH ?? '.output/chrome-mv3/manifest.json';
const SNAPSHOT = 'scripts/manifest-snapshot.json';
const KEYS = [
    'permissions',
    'optional_permissions',
    'host_permissions',
    'optional_host_permissions',
    'content_security_policy',
    'commands',
    'web_accessible_resources',
    'sandbox',
    'minimum_chrome_version',
    'content_scripts',
    'externally_connectable',
];

if (!existsSync(BUILT)) {
    console.error(`${BUILT} not found. Run \`pnpm run build\` first.`);
    process.exit(1);
}
const manifest = JSON.parse(readFileSync(BUILT, 'utf8'));
const built = Object.fromEntries(KEYS.filter((k) => k in manifest).map((k) => [k, manifest[k]]));
const pretty = (v) => JSON.stringify(v, null, 4);

if (process.argv.includes('--update')) {
    writeFileSync(SNAPSHOT, `${pretty(built)}\n`);
    console.log(`Updated ${SNAPSHOT}`);
    process.exit(0);
}

const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
const changed = KEYS.filter((k) => pretty(snapshot[k]) !== pretty(built[k]));
if (changed.length === 0) {
    console.log(`Manifest matches ${SNAPSHOT} (${Object.keys(built).join(', ')}).`);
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
