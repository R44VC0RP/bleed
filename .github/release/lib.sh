# shellcheck shell=bash
# Shared helpers for the release scripts. Sourced, never executed.
#
# .github/release/ and .github/workflows/release.yml are the security
# boundary for releases. Jobs that hold a secret or an OIDC token check out
# only this directory (plus changelog/ as data in the GitHub release job) and
# run only these scripts, on digest-verified artifacts that they treat as
# data: they never build, install dependencies, or execute repository code or
# artifact contents. Every destination comes from the workflow environment.

set -euo pipefail

# Strict SemVer 2.0.0 without a leading `v` or build metadata.
# shellcheck disable=SC2034
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(((0|[1-9][0-9]*)|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.((0|[1-9][0-9]*)|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?$'

die() {
  echo "::error::$*" >&2
  exit 1
}

sha256() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$@"
  else
    shasum -a 256 "$@"
  fi
}

# Windows runners pass D:\a\_temp style paths; Git Bash tools want /d/a/_temp.
posix() {
  if command -v cygpath > /dev/null 2>&1; then
    cygpath -u "$1"
  else
    printf '%s' "$1"
  fi
}
