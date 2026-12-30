#!/usr/bin/env bash
# push-homebrew.sh <cask> <version>: re-renders Casks/bleed.rb from the live
# anoma.ly/release stable manifest, verifies the audited artifact matches byte
# for byte (so an unprivileged brew job cannot alter the Ruby file), and pushes
# it to anomalyco/homebrew-tap using HOMEBREW_TAP_DEPLOY_KEY.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

cask=$(posix "$1")
version=$2
[[ "$version" =~ $SEMVER_RE ]] || die "Invalid version '$version'."
: "${HOMEBREW_TAP_DEPLOY_KEY:?Set HOMEBREW_TAP_DEPLOY_KEY to the tap deploy key}"
release_base="${RELEASE:-https://anoma.ly/release}"
[ "$release_base" = "https://anoma.ly/release" ] || die "Unexpected RELEASE '$release_base'."

temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT

curl --proto '=https' -fsSL --retry 3 "$release_base/bleed/desktop/stable.json" -o "$temporary/manifest.json"
live_ver=$(jq -er '.release.version' "$temporary/manifest.json")
[ "$live_ver" = "$version" ] || die "stable.json serves $live_ver, expected $version."
mac_rel=$(jq -er '.release.targets["macos-arm64"].url' "$temporary/manifest.json")
mac_sha=$(jq -er '.release.targets["macos-arm64"].sha256' "$temporary/manifest.json")
bash "$(dirname "$0")/render-homebrew.sh" "$version" "https://anoma.ly${mac_rel}" "$mac_sha" "$temporary/expected.rb"
cmp -s "$cask" "$temporary/expected.rb" || die "Audited bleed.rb does not match the canonical render for $version."

(umask 077 && printf '%s\n' "$HOMEBREW_TAP_DEPLOY_KEY" > "$temporary/key")
# github.com's published ED25519 host key.
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$temporary/known_hosts"
export GIT_SSH_COMMAND="ssh -i $temporary/key -o IdentitiesOnly=yes -o UserKnownHostsFile=$temporary/known_hosts -o StrictHostKeyChecking=yes"

git -c core.hooksPath=/dev/null clone -q --depth 1 git@github.com:anomalyco/homebrew-tap.git "$temporary/tap"
cp "$temporary/expected.rb" "$temporary/tap/Casks/bleed.rb"
cd "$temporary/tap"
git -c core.hooksPath=/dev/null add Casks/bleed.rb
if git -c core.hooksPath=/dev/null diff --cached --quiet; then
  echo "anomalyco/tap/bleed already serves $version." >&2
  exit 0
fi
git -c core.hooksPath=/dev/null -c user.name='Bleed release' -c user.email='bleed@anoma.ly' commit -qm "bleed $version"
git -c core.hooksPath=/dev/null push -q origin HEAD
echo "https://github.com/anomalyco/homebrew-tap/blob/$(git rev-parse HEAD)/Casks/bleed.rb"
