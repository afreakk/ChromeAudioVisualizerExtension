#!/usr/bin/env bash
# Usage: crossos/prepare-build.sh <out dir> <ref>
# Puts the built extension for <ref> (a tag or branch of this repo; a full commit SHA only with ALLOW_SHA=1, for the
# workflow's hard-coded canary) in <out dir>/chrome-mv3, and where it came from in <out dir>/source.txt. A published
# release's zip is used as is: it is what users installed. Otherwise (no release, or a draft, which the workflow's
# read-only token cannot see) it builds <ref> from source, fetched as refs/tags/<ref>, else refs/heads/<ref>.
# Exits 3 when <ref> cannot be fetched. Run from the repo checkout, with pnpm and gh on PATH (GH_TOKEN, GH_REPO set).
set -euo pipefail
out=$1
ref=$2
mkdir -p "$out"
if gh release download "$ref" --pattern '*-chrome.zip' --pattern '*-chrome.zip.sha256' --dir "$out/zip" 2>"$out/gh.err"; then
    sums=("$out"/zip/*.sha256)
    if [ -e "${sums[0]}" ]; then
        (cd "$out/zip" && sha256sum --check --strict ./*.sha256)
    else
        echo "$ref: the release publishes no .sha256; zip not verified"
    fi
    zip=$(echo "$out"/zip/*-chrome.zip)
    # Git Bash on Windows may lack unzip; the runner image has 7-Zip.
    if command -v unzip >/dev/null; then
        echo "$ref: unpacking with unzip"
        unzip -q "$zip" -d "$out/chrome-mv3"
    else
        echo "$ref: unpacking with 7z (no unzip)"
        7z x -y -o"$out/chrome-mv3" "$zip" >/dev/null
    fi
    echo "release zip $(basename "$zip")" >"$out/source.txt"
else
    echo "$ref: no release zip ($(tr '\n' ' ' <"$out/gh.err")); building from source"
    if [ "${ALLOW_SHA:-}" = 1 ] && [[ $ref =~ ^[0-9a-f]{40}$ ]]; then
        wants=("$ref")
    else
        wants=("refs/tags/$ref" "refs/heads/$ref")
    fi
    fetched=
    for want in "${wants[@]}"; do
        if git fetch --quiet --no-tags --depth=1 origin "$want" 2>/dev/null; then
            fetched=$want
            break
        fi
    done
    if [ -z "$fetched" ]; then
        echo "::error::$ref cannot be fetched from origin (tried ${wants[*]})"
        exit 3
    fi
    sha=$(git rev-parse "FETCH_HEAD^{commit}")
    git worktree add --quiet --detach "$out/src" "$sha"
    (cd "$out/src" && pnpm install --frozen-lockfile && pnpm run build)
    mv "$out/src/.output/chrome-mv3" "$out/chrome-mv3"
    echo "source at ${sha:0:7} ($fetched)" >"$out/source.txt"
fi
echo "$ref: $(cat "$out/source.txt")"
