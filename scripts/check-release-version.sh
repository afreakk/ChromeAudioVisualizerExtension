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

[[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail "Version $VERSION is not X.Y.Z (no leading zeros)"
if [ -n "${TAG:-}" ] && [ "$TAG" != "v$VERSION" ]; then
    fail "Tag $TAG does not match package.json version $VERSION"
fi

# Non-prerelease GitHub Releases as "<tag> <draft>" (a bare tag doesn't count).
# A failed API call must fail the check, so it isn't part of the `|| true` pipeline.
releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '.[] | select(.prerelease | not) | "\(.tag_name) \(.draft)"')

# This tag's own release: published means this version already shipped (fail before the long
# build); a draft is skipped so the publish job can refill it after a half-failed run.
if [ -n "${TAG:-}" ] && grep -qxF "$TAG false" <<< "$releases"; then
    fail "Release $TAG is already published; bump the version"
fi
latest=$(awk -v tag="${TAG:-}" '!($1 == tag && $2 == "true") { print $1 }' <<< "$releases" |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^v//' | sort -V | tail -n1 || true)
if [ -n "$latest" ]; then
    highest=$(printf '%s\n%s\n' "$latest" "$VERSION" | sort -V | tail -n1)
    if [ "$VERSION" = "$latest" ] || [ "$highest" != "$VERSION" ]; then
        fail "Version $VERSION is not greater than the latest GitHub Release v$latest"
    fi
fi
echo "Version $VERSION (highest release it is compared with: v${latest:-none})"
