#!/usr/bin/env bash
# render-homebrew.sh <version> <url> <sha256> <out>: renders Casks/bleed.rb
# from strictly validated inputs.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

version=$1
url=$2
digest=$3
out=$(posix "$4")

[[ "$version" =~ $SEMVER_RE ]] || die "Invalid cask version '$version'."
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || die "Invalid cask sha256 '$digest'."
expected_url="https://anoma.ly/release/bleed/files/${digest}/Bleed-${version}-macos-arm64.zip"
[ "$url" = "$expected_url" ] || die "Unexpected cask URL '$url' (expected '$expected_url')."

mkdir -p "$(dirname "$out")"
cat > "$out" <<EOF
cask "bleed" do
  version "$version"
  sha256 "$digest"

  url "https://anoma.ly/release/bleed/files/${digest}/Bleed-#{version}-macos-arm64.zip"
  name "Bleed"
  desc "Design and image editor for layout, photos, shaders, and code"
  homepage "https://bleed.build/"

  livecheck do
    url "https://anoma.ly/release/bleed/desktop/stable.json"
    strategy :json do |json|
      json.dig("release", "version")
    end
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Bleed.app"
  binary "#{appdir}/Bleed.app/Contents/Helpers/bleed"

  uninstall quit: "build.bleed.desktop"

  zap trash: [
    "~/Library/Application Support/Bleed",
    "~/Library/Caches/build.bleed.desktop",
    "~/Library/HTTPStorages/build.bleed.desktop",
    "~/Library/Preferences/build.bleed.desktop.plist",
    "~/Library/Saved Application State/build.bleed.desktop.savedState",
  ]
end
EOF
