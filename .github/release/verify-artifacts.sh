#!/usr/bin/env bash
# verify-artifacts.sh <dir>: checks every artifact downloaded into <dir>/<name>.
# Its SHA256SUMS must match the digest reported by the job that created it
# (RELEASE_DIGESTS="name=digest ..."), every listed file must match, every
# expected artifact must be present, and no extra files or symlinks may exist.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

root=$(posix "$1")
[ -d "$root" ] || die "Missing artifact directory $root"
links=$(find "$root" -type l)
[ -z "$links" ] || die "Refusing symlinks in downloaded artifacts: $links"

# download-artifact unpacks a single matching artifact directly into <dir>;
# move it back under its name, matched by its reported manifest digest.
if [ -f "$root/SHA256SUMS" ]; then
  lone=$(sha256 "$root/SHA256SUMS" | cut -c1-64)
  name=""
  for pair in ${RELEASE_DIGESTS:-}; do
    if [ "${pair#*=}" = "$lone" ]; then name=${pair%%=*}; fi
  done
  [ -n "$name" ] || die "The downloaded artifact's SHA256SUMS has no reported digest"
  staging=$(mktemp -d)
  find "$root" -mindepth 1 -maxdepth 1 -exec mv {} "$staging/" \;
  mv "$staging" "$root/$name"
fi

expected=0
for pair in ${RELEASE_DIGESTS:-}; do
  name=${pair%%=*}
  digest=${pair#*=}
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "Invalid artifact name: $name"
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || die "Invalid digest reported for $name"
  [ -d "$root/$name" ] || die "Missing expected artifact $name"
  expected=$((expected + 1))
done
[ "$expected" -gt 0 ] || die "RELEASE_DIGESTS is empty"

stray=$(find "$root" -mindepth 1 -maxdepth 1 ! -type d)
[ -z "$stray" ] || die "Unexpected top-level files in $root: $stray"

shopt -s nullglob
found=0
for dir in "$root"/*/; do
  name=$(basename "$dir")
  digest=""
  for pair in ${RELEASE_DIGESTS:-}; do
    if [ "${pair%%=*}" = "$name" ]; then digest=${pair#*=}; fi
  done
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || die "No digest was reported for $name"
  (
    cd "$dir"
    [ -f SHA256SUMS ] || die "Missing SHA256SUMS in $name"
    [ "$(sha256 SHA256SUMS | cut -c1-64)" = "$digest" ] || die "SHA256SUMS of $name does not match reported digest"
    sha256 -c SHA256SUMS > /dev/null || die "Checksum mismatch in $name"
    diff -u \
      <(find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort) \
      <(cut -c67- SHA256SUMS | LC_ALL=C sort) ||
      die "Unexpected or missing files in $name"
  )
  echo "verified $name ($digest)"
  found=$((found + 1))
done
[ "$found" -eq "$expected" ] || die "Verified $found artifact(s), expected $expected"
