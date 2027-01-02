#!/usr/bin/env bash
# Usage: crossos/prepare-build.sh <out dir> <ref>
# Puts the built extension for <ref> (tag, branch or commit of this repo) in <out dir>/chrome-mv3, and where it came
# from in <out dir>/source.txt. A published release's zip is used as is: it is what users installed. Otherwise (no
# release, or a draft, which the workflow's read-only token cannot see) it builds <ref> from source.
# Run from the repo checkout, with pnpm and gh on PATH (GH_TOKEN set).
set -euo pipefail
out=$1
ref=$2
mkdir -p "$out"
if gh release download "$ref" --pattern '*-chrome.zip' --pattern '*-chrome.zip.sha256' --dir "$out/zip" 2>/dev/null; then
    sums=("$out"/zip/*.sha256)
    if [ -e "${sums[0]}" ]; then (cd "$out/zip" && sha256sum --check --strict ./*.sha256); fi
    zip=$(echo "$out"/zip/*-chrome.zip)
    if command -v unzip >/dev/null; then unzip -q "$zip" -d "$out/chrome-mv3"; else 7z x -y -o"$out/chrome-mv3" "$zip" >/dev/null; fi
    echo "release zip $(basename "$zip")" >"$out/source.txt"
else
    git fetch --quiet --no-tags --depth=1 origin "$ref"
    sha=$(git rev-parse "FETCH_HEAD^{commit}")
    git worktree add --quiet --detach "$out/src" "$sha"
    (cd "$out/src" && pnpm install --frozen-lockfile && pnpm run build)
    mv "$out/src/.output/chrome-mv3" "$out/chrome-mv3"
    echo "source at ${sha:0:7}" >"$out/source.txt"
fi
echo "$ref: $(cat "$out/source.txt")"
