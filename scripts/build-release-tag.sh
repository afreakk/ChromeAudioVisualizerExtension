#!/usr/bin/env bash
# Build a released version of the extension from its git tag, for the upgrade test
# (tests/real/upgrade.spec.ts). Same steps as CI: the tag's own lockfile, pnpm install
# --frozen-lockfile, pnpm run build. Needs the tag locally (CI fetches it), bash, git, jq and tar.
#
# usage: scripts/build-release-tag.sh <vX.Y.Z>
# Prints the build directory on stdout (everything else goes to stderr). Builds are cached in
# node_modules/.cache/release-builds/<tag>-<commit>; delete that directory to rebuild.
set -euo pipefail
exec 3>&1 1>&2

tag=${1:-}
if [[ ! $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "usage: $0 <vX.Y.Z> (got '$tag')"
    exit 2
fi
version=${tag#v}
repo=$(git rev-parse --show-toplevel)
commit=$(git -C "$repo" rev-parse --verify --quiet "refs/tags/$tag^{commit}") || {
    echo "$tag: no such tag here; fetch it first (git fetch origin tag $tag)"
    exit 1
}
cache=$repo/node_modules/.cache/release-builds
out=$cache/$tag-$commit

check_version() {
    local built
    built=$(jq -r .version "$out/manifest.json")
    if [ "$built" != "$version" ]; then
        echo "$tag: $out is version $built, not $version"
        exit 1
    fi
}

if [ -e "$out" ]; then
    if [ ! -f "$out/manifest.json" ]; then
        echo "$tag: $out exists but holds no build; delete it by hand"
        exit 1
    fi
    check_version
    echo "$tag: using cached build in $out"
    echo "$out" >&3
    exit 0
fi

mkdir -p "$cache"
src=$(mktemp -d)
partial=$(mktemp -d "$cache/.partial-XXXXXX")
trap 'rm -rf "$src" "$partial"' EXIT
git -C "$repo" archive "$commit" | tar -x -C "$src"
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
# Copy into a fresh scratch directory next to the target, then rename: an interrupted copy never
# looks like a finished build, and nothing but our own scratch directories is ever deleted
cp -r "$src/.output/chrome-mv3" "$partial/build"
mv "$partial/build" "$out"
check_version
echo "$tag: built $version into $out"
echo "$out" >&3
