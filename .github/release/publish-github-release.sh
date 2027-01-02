#!/usr/bin/env bash
# publish-github-release.sh <dist>: writes SHA256SUMS.txt and mirrors a stable
# release's 3 desktop archives to the GitHub release titled v<version>, after
# tag-release.sh has tagged SHA. Reads changelog/<version>.md as data when
# present; otherwise writes a concise checksum/download summary.
#
# Environment: BLEED_VERSION, BLEED_RELEASE_TAG, SHA, GITHUB_REPOSITORY, GH_TOKEN.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

dist=$(posix "$1")
version="${BLEED_VERSION:-}"
tag="${BLEED_RELEASE_TAG:-}"
repo="${GITHUB_REPOSITORY:-}"
[[ "$version" =~ $SEMVER_RE ]] || die "Invalid BLEED_VERSION '$version'."
[ "$tag" = "v$version" ] || die "Release tag '$tag' does not match v$version."

ref_sha=$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.sha')
[ "$ref_sha" = "$SHA" ] || die "Tag $tag points to $ref_sha, not $SHA."

assets=(
  "Bleed-macos-arm64.zip"
  "Bleed-windows-x86_64.zip"
  "Bleed-linux-x86_64.tar.gz"
)
for name in "${assets[@]}"; do
  [ -f "$dist/$name" ] || die "Missing $dist/$name."
done
(
  cd "$dist"
  sha256 "${assets[@]}" > SHA256SUMS.txt
)

temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT

notes="$temporary/notes.md"
changelog="changelog/${version}.md"
if [ -f "$changelog" ] && [ ! -L "$changelog" ]; then
  cp "$changelog" "$notes"
else
  short_sha="${SHA:0:7}"
  # shellcheck disable=SC2016 # Literal Markdown backticks in release notes.
  {
    printf 'Native desktop build of Bleed `%s` from commit `%s`.\n\n' "$version" "$short_sha"
    printf '| Platform | Archive | Signing |\n'
    printf '|---|---|---|\n'
    printf '| macOS (Apple silicon) | `Bleed-macos-arm64.zip` | Signed with Developer ID, notarized, and stapled |\n'
    printf '| Windows (x64) | `Bleed-windows-x86_64.zip` | Authenticode-signed and timestamped (bundled DXC/CRT DLLs are Microsoft-signed) |\n'
    printf '| Linux (x64) | `Bleed-linux-x86_64.tar.gz` | Unsigned |\n\n'
    printf 'Always-current downloads: `https://bleed.build/download/{macos-arm64,windows-x86_64,linux-x86_64}`.\n\n'
    printf '```text\n'
    cat "$dist/SHA256SUMS.txt"
    printf '```\n'
  } > "$notes"
fi

flags=(--verify-tag --title "$tag" --notes-file "$notes")
if [[ "$version" == *-* ]]; then
  flags+=(--prerelease --latest=false)
else
  flags+=(--latest=true)
fi

if ! gh release view "$tag" -R "$repo" --json name > /dev/null 2>&1; then
  gh release create "$tag" -R "$repo" "${flags[@]}"
fi

gh release view "$tag" -R "$repo" --json assets > "$temporary/release.json"
for name in "${assets[@]}" "SHA256SUMS.txt"; do
  if ! jq -e --arg name "$name" '.assets | any(.name == $name)' "$temporary/release.json" > /dev/null; then
    gh release upload "$tag" "$dist/$name" -R "$repo"
  fi
  gh release download "$tag" -R "$repo" --pattern "$name" --dir "$temporary/mirror" --clobber
  cmp -s "$dist/$name" "$temporary/mirror/$name" || die "GitHub's $name differs from the published bytes."
done
echo "https://github.com/$repo/releases/tag/$tag" >> "$GITHUB_STEP_SUMMARY"
