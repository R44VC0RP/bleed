#!/usr/bin/env bash
# write-checksums.sh <dir>: writes <dir>/SHA256SUMS for every regular file
# under <dir> (rejecting symlinks) and prints that manifest's SHA-256 digest.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

cd "$(posix "$1")"
links=$(find . -type l)
[ -z "$links" ] || die "Refusing to upload symlinks in $1: $links"
manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT
find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r file; do
  sha256 "$file"
done > "$manifest"
[ -s "$manifest" ] || die "Nothing to upload in $1"
mv "$manifest" SHA256SUMS
cat SHA256SUMS >&2
sha256 SHA256SUMS | cut -c1-64
