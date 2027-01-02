#!/usr/bin/env bash
# plan.sh: decides what this release run builds and where it publishes from
# the dispatch inputs, ref, and existing v* tags, writing outputs to
# $GITHUB_OUTPUT.
#
#   check   builds, signs, and verifies all 3 platforms; publishes and tags nothing.
#   dev     publishes <next>-dev.<run_number> to the dev channel only.
#   stable  publishes to the stable channel (explicit VERSION_INPUT or latest
#           v* tag bumped by BUMP: alpha, patch, minor, major), then tags
#           v<version>, creates the GitHub release, and updates Homebrew.
#
# Environment: EVENT, REF, CHANNEL, BUMP, VERSION_INPUT, SHA, GITHUB_SHA,
# GITHUB_RUN_NUMBER, GITHUB_REPOSITORY, GITHUB_OUTPUT.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

[ -n "${SHA:-}" ] && [ "$SHA" = "${GITHUB_SHA:-}" ] ||
  die "Checked-out commit '${SHA:-}' is not GITHUB_SHA '${GITHUB_SHA:-}'."
[ "${EVENT:-}" = "workflow_dispatch" ] || die "Releases run via workflow_dispatch, not '${EVENT:-}'."
[ "${REF:-}" = "refs/heads/main" ] || die "Releases run from refs/heads/main, not '${REF:-}'."
[[ "${GITHUB_RUN_NUMBER:-}" =~ ^[1-9][0-9]*$ ]] || die "Invalid GITHUB_RUN_NUMBER '${GITHUB_RUN_NUMBER:-}'."
[ -n "${GITHUB_REPOSITORY:-}" ] || die "GITHUB_REPOSITORY is required."

channel="${CHANNEL:-check}"
case "$channel" in
  check | dev | stable) ;;
  *) die "Unsupported channel '$channel' (expected check, dev, or stable)." ;;
esac

bump="${BUMP:-alpha}"
case "$bump" in
  alpha | patch | minor | major) ;;
  *) die "Unsupported bump '$bump' (expected alpha, patch, minor, or major)." ;;
esac

explicit="${VERSION_INPUT:-}"
explicit="${explicit//[[:space:]]/}"
if [ -n "$explicit" ]; then
  [[ "$explicit" =~ $SEMVER_RE ]] ||
    die "Invalid version '$explicit' (expected strict SemVer 2.0.0 without leading v or build metadata)."
fi

# Read remote v* tags directly (works on shallow clones, hooks disabled).
tags_raw=$(git -c core.hooksPath=/dev/null ls-remote --tags --refs origin 'refs/tags/v*')
# Also capture peeled annotated-tag targets if any exist.
peeled_raw=$(git -c core.hooksPath=/dev/null ls-remote --tags origin 'refs/tags/v*^{}')

if [ -n "$explicit" ] && [ "$channel" = "dev" ]; then
  die "Do not pass an explicit version for the dev channel; dev uses <next>-dev.<run_number>."
fi

if [ -n "$explicit" ]; then
  version="$explicit"
else
  version=$(TAGS_RAW="$tags_raw" CHANNEL="$channel" BUMP="$bump" RUN_NUM="$GITHUB_RUN_NUMBER" python3 - <<'PY'
import os, re

finals = []
alphas = []
for line in os.environ.get("TAGS_RAW", "").splitlines():
    parts = line.split()
    if len(parts) != 2 or not parts[1].startswith("refs/tags/v"):
        continue
    v = parts[1][len("refs/tags/v"):]
    mf = re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", v)
    if mf:
        finals.append(tuple(int(x) for x in mf.groups()))
        continue
    ma = re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-alpha\.(0|[1-9]\d*)", v)
    if ma:
        alphas.append(tuple(int(x) for x in ma.groups()))

best_final = max(finals) if finals else None
best_alpha = max(alphas) if alphas else None
channel = os.environ["CHANNEL"]
bump = os.environ["BUMP"]
run_num = os.environ["RUN_NUM"]

if channel in ("dev", "check"):
    if best_final is None:
        base = "0.1.0"
    else:
        base = f"{best_final[0]}.{best_final[1]}.{best_final[2] + 1}"
    print(f"{base}-dev.{run_num}")
elif bump == "alpha":
    if best_alpha is not None and (best_final is None or best_alpha[:3] > best_final):
        print(f"{best_alpha[0]}.{best_alpha[1]}.{best_alpha[2]}-alpha.{best_alpha[3] + 1}")
    elif best_final is not None:
        print(f"{best_final[0]}.{best_final[1]}.{best_final[2] + 1}-alpha.1")
    else:
        print("0.1.0-alpha.1")
elif bump == "patch":
    if best_final is None:
        print("0.1.0")
    else:
        print(f"{best_final[0]}.{best_final[1]}.{best_final[2] + 1}")
elif bump == "minor":
    if best_final is None:
        print("0.1.0")
    else:
        print(f"{best_final[0]}.{best_final[1] + 1}.0")
elif bump == "major":
    if best_final is None:
        print("1.0.0")
    else:
        print(f"{best_final[0] + 1}.0.0")
PY
)
fi

[[ "$version" =~ $SEMVER_RE ]] || die "Computed invalid version '$version'."
tag="v$version"

if [ "$channel" = "stable" ]; then
  existing=$(printf '%s\n' "$peeled_raw" | awk -v ref="refs/tags/${tag}^{}" '$2 == ref { print $1; exit }')
  if [ -z "$existing" ]; then
    existing=$(printf '%s\n' "$tags_raw" | awk -v ref="refs/tags/${tag}" '$2 == ref { print $1; exit }')
  fi
  if [ -n "$existing" ] && [ "$existing" != "$SHA" ]; then
    die "Tag $tag already exists at $existing (this run is $SHA)."
  fi
fi

release_channel="dev"
notes_url=""
if [ "$channel" = "stable" ]; then
  release_channel="stable"
  notes_url="https://github.com/${GITHUB_REPOSITORY}/releases/tag/${tag}"
fi

prerelease="false"
if [[ "$version" == *-* ]]; then
  prerelease="true"
fi

# Offset past manual v0.1.0-alpha.11 (CFBundleVersion 11) so macOS build numbers stay monotonic.
build_number=$((100 + GITHUB_RUN_NUMBER))

{
  echo "channel=$channel"
  echo "release-channel=$release_channel"
  echo "version=$version"
  echo "build-number=$build_number"
  echo "tag=$tag"
  echo "prerelease=$prerelease"
  echo "notes-url=$notes_url"
  echo "service=https://anoma.ly/release"
} >> "$GITHUB_OUTPUT"

echo "Planned Bleed $version (build $build_number) for channel=$channel (feed=$release_channel, prerelease=$prerelease) at $SHA."
