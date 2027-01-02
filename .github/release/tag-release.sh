#!/usr/bin/env bash
# tag-release.sh: pushes the lightweight tag BLEED_RELEASE_TAG at SHA with git
# hooks disabled. Runs only after anoma.ly/release has published the release,
# so a failed build never consumes a tag. Idempotent when the tag already
# points to SHA.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

tag="${BLEED_RELEASE_TAG:-}"
[[ "$tag" == v* ]] && [[ "${tag#v}" =~ $SEMVER_RE ]] || die "Unexpected release tag '$tag'."
[ "$(git -c core.hooksPath=/dev/null rev-parse HEAD)" = "${SHA:-}" ] ||
  die "Checkout HEAD does not match released commit '${SHA:-}'."

existing=$(git -c core.hooksPath=/dev/null ls-remote origin "refs/tags/${tag}^{}" | cut -f1)
if [ -z "$existing" ]; then
  existing=$(git -c core.hooksPath=/dev/null ls-remote --refs origin "refs/tags/$tag" | cut -f1)
fi
if [ -n "$existing" ]; then
  [ "$existing" = "$SHA" ] || die "Tag $tag already points to $existing, not $SHA."
  echo "Tag $tag already points to $SHA."
  exit 0
fi

git -c core.hooksPath=/dev/null push -q origin "$SHA:refs/tags/$tag"
landed=$(git -c core.hooksPath=/dev/null ls-remote --refs origin "refs/tags/$tag" | cut -f1)
[ "$landed" = "$SHA" ] || die "Tag $tag did not land at $SHA."
echo "Tagged $SHA as $tag."
