#!/usr/bin/env bash
# Release version checks, used by .github/workflows/release.yml.
#   VERSION  package.json version
#   TAG      the pushed tag, empty for a dry run
#   STRICT   true: problems are errors; otherwise they are warnings (dry runs)
# Needs GH_TOKEN and GITHUB_REPOSITORY. Drafts are only listed for tokens with push access,
# so the build job (read-only) compares against published releases and the publish job
# (contents: write) checks again including drafts.
set -euo pipefail

fail() {
    if [ "${STRICT:-false}" = true ]; then echo "::error::$1"; exit 1; fi
    echo "::warning::$1"
}

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Version $VERSION is not X.Y.Z"
if [ -n "${TAG:-}" ] && [ "$TAG" != "v$VERSION" ]; then
    fail "Tag $TAG does not match package.json version $VERSION"
fi

# Highest non-prerelease GitHub Release (a bare tag doesn't count), other than this tag's own.
# A failed API call must fail the check, so it isn't part of the `|| true` pipeline.
tags=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '.[] | select(.prerelease | not) | .tag_name')
latest=$(grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' <<< "$tags" | grep -vxF "${TAG:-}" | sed 's/^v//' | sort -V | tail -n1 || true)
if [ -n "$latest" ]; then
    highest=$(printf '%s\n%s\n' "$latest" "$VERSION" | sort -V | tail -n1)
    if [ "$VERSION" = "$latest" ] || [ "$highest" != "$VERSION" ]; then
        fail "Version $VERSION is not greater than the latest GitHub Release v$latest"
    fi
fi
echo "Version $VERSION (latest other release: v${latest:-none})"
