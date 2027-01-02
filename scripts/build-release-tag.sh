#!/usr/bin/env bash
# Build a released version of the extension from its git tag, for the upgrade test
# (tests/real/upgrade.spec.ts). Same steps as CI: the tag's own lockfile, pnpm install
# --frozen-lockfile, pnpm run build. Needs the tag locally (CI fetches it).
#
# usage: scripts/build-release-tag.sh <tag> [out-dir]
# out-dir defaults to node_modules/.cache/release-builds/<tag>, where the test looks. An existing
# build there is kept: tags don't move. Delete the directory to rebuild.
set -euo pipefail

tag=$1
repo=$(git rev-parse --show-toplevel)
out=${2:-$repo/node_modules/.cache/release-builds/$tag}

if [ -f "$out/manifest.json" ]; then
    echo "$tag: using cached build in $out"
    exit 0
fi

src=$(mktemp -d)
trap 'rm -rf "$src"' EXIT
git -C "$repo" archive "$tag" | tar -x -C "$src"
# Tags before 12.2.4 have no packageManager pin: build them with the pnpm this repo pins. (In CI,
# pnpm/action-setup's launcher is pnpm 11 and only switches versions on a pin; pnpm 11 fails the
# install on the old lockfiles' unapproved build scripts.)
if [ -z "$(jq -r '.packageManager // empty' "$src/package.json")" ]; then
    jq --arg pm "$(jq -r .packageManager "$repo/package.json")" '.packageManager = $pm' \
        "$src/package.json" > "$src/package.json.pinned"
    mv "$src/package.json.pinned" "$src/package.json"
fi
(
    cd "$src"
    echo "$tag: pnpm $(pnpm --version)"
    pnpm install --frozen-lockfile
    pnpm run build
)
# Copy next to the target, then rename: an interrupted copy never looks like a finished build
mkdir -p "$(dirname "$out")"
rm -rf "$out" "$out.partial"
cp -r "$src/.output/chrome-mv3" "$out.partial"
mv "$out.partial" "$out"
echo "$tag: built $(jq -r .version "$out/manifest.json") into $out"
