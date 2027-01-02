#!/usr/bin/env bash
# sign-macos.sh <unsigned Bleed.app.zip> <out dir>: verifies the bundle
# structure and strict Mach-O allowlist, signs Bleed.app inside-out with the
# Developer ID identity (hardened runtime, secure timestamp), notarizes and
# staples it, and writes Bleed-macos-arm64.zip plus its .sha256 sidecar.
# The app is treated strictly as data here and is never launched.
#
# Environment: BLEED_VERSION, BLEED_BUILD_NUMBER, BLEED_TEAM_ID,
# BLEED_SIGNING_IDENTITY, BLEED_KEYCHAIN, BLEED_NOTARY_KEY,
# BLEED_NOTARY_KEY_ID, BLEED_NOTARY_ISSUER.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

input=$1
out=$2
[[ "${BLEED_VERSION:-}" =~ $SEMVER_RE ]] || die "Invalid BLEED_VERSION '${BLEED_VERSION:-}'."
[[ "${BLEED_BUILD_NUMBER:-}" =~ ^[0-9]+$ ]] || die "Invalid BLEED_BUILD_NUMBER '${BLEED_BUILD_NUMBER:-}'."
[[ "${BLEED_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]] || die "Invalid BLEED_TEAM_ID '${BLEED_TEAM_ID:-}'."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
zip_name="Bleed-macos-arm64.zip"

/usr/bin/ditto -x -k "$input" "$work/unpacked"
links=$(find "$work/unpacked" -type l)
[ -z "$links" ] || die "Disallowed symlink(s) in macOS bundle: $links"

app="$work/unpacked/Bleed.app"
if [ ! -d "$app" ] || [ "$(find "$work/unpacked" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" != 1 ]; then
  die "The macOS build archive must contain exactly Bleed.app."
fi

plist="$app/Contents/Info.plist"
short_ver="${BLEED_VERSION%%-*}"
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")" = "build.bleed.desktop" ] ||
  die "Bleed.app has the wrong CFBundleIdentifier."
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")" = "$short_ver" ] ||
  die "Bleed.app CFBundleShortVersionString does not match $short_ver."
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")" = "$BLEED_BUILD_NUMBER" ] ||
  die "Bleed.app CFBundleVersion does not match $BLEED_BUILD_NUMBER."

# Strict Mach-O allowlist: only the desktop executable and the bundled CLI.
found=$(cd "$app" && find . -type f -exec sh -c 'file -b "$1" | grep -q Mach-O && printf "%s\n" "${1#./}"' _ {} \; | LC_ALL=C sort)
expected=$(printf '%s\n' "Contents/Helpers/bleed" "Contents/MacOS/Bleed")
[ "$found" = "$expected" ] || die "Unexpected Mach-O files in Bleed.app: $(printf '%s' "$found" | tr '\n' ' ')"
for rel in Contents/Helpers/bleed Contents/MacOS/Bleed; do
  [ "$(lipo -archs "$app/$rel")" = "arm64" ] || die "$rel is not an arm64 binary."
done

# Sign inside-out with hardened runtime and secure timestamp (no entitlements).
/usr/bin/codesign --force --timestamp --options runtime --keychain "$BLEED_KEYCHAIN" \
  --identifier build.bleed.cli --sign "$BLEED_SIGNING_IDENTITY" "$app/Contents/Helpers/bleed"
/usr/bin/codesign --force --timestamp --options runtime --keychain "$BLEED_KEYCHAIN" \
  --sign "$BLEED_SIGNING_IDENTITY" "$app"

req_app="=anchor apple generic and identifier \"build.bleed.desktop\" and certificate leaf[subject.OU] = \"$BLEED_TEAM_ID\""
req_cli="=anchor apple generic and identifier \"build.bleed.cli\" and certificate leaf[subject.OU] = \"$BLEED_TEAM_ID\""
/usr/bin/codesign --verify --deep --strict -R "$req_app" "$app"
/usr/bin/codesign --verify --strict -R "$req_cli" "$app/Contents/Helpers/bleed"

# Notarize and staple.
/usr/bin/ditto -c -k --norsrc --noextattr --keepParent "$app" "$work/notarize.zip"
notary_json="$work/notary.json"
xcrun notarytool submit "$work/notarize.zip" \
  --key "$BLEED_NOTARY_KEY" \
  --key-id "$BLEED_NOTARY_KEY_ID" \
  --issuer "$BLEED_NOTARY_ISSUER" \
  --wait --timeout 45m --output-format json > "$notary_json" || true
cat "$notary_json"
notary_status=$(jq -r '.status // empty' "$notary_json" 2>/dev/null || true)
if [ "$notary_status" != "Accepted" ]; then
  notary_id=$(jq -r '.id // empty' "$notary_json" 2>/dev/null || true)
  if [ -n "$notary_id" ]; then
    xcrun notarytool log "$notary_id" \
      --key "$BLEED_NOTARY_KEY" \
      --key-id "$BLEED_NOTARY_KEY_ID" \
      --issuer "$BLEED_NOTARY_ISSUER" || true
  fi
  die "Notarization of Bleed.app ended with status '${notary_status:-unknown}'."
fi

xcrun stapler staple "$app"
xcrun stapler validate "$app"

rm -f "$out/$zip_name" "$out/$zip_name.sha256"
/usr/bin/ditto -c -k --norsrc --noextattr --keepParent "$app" "$out/$zip_name"
(cd "$out" && shasum -a 256 "$zip_name" > "$zip_name.sha256")
echo "Signed, notarized, and stapled $out/$zip_name."
