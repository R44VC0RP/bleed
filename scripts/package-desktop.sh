#!/usr/bin/env bash
# Package the native desktop editor and companion CLI for the current host.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
meta="$root/apps/desktop/packaging"
bin="$root/target/desktop"
out="$bin"
build=1
adhoc=0
platform=""
dist_src=""
dist_explicit=0

usage() {
    echo "usage: scripts/package-desktop.sh linux|macos [--skip-build] [--out-dir DIR] [--dist-dir DIR] [--adhoc]"
    echo "  macOS: set CODESIGN_IDENTITY to sign for distribution, or use --adhoc for local testing."
    echo "  --dist-dir: reuse a prebuilt web dist/ (app.html + editor.wasm) for the CLI browser renderer."
}
die() { echo "package-desktop: $*" >&2; exit 1; }
while (($#)); do
    case "$1" in
        linux|macos) platform="$1" ;;
        --skip-build) build=0 ;;
        --out-dir) out="${2:?expected output directory}"; shift ;;
        --dist-dir) dist_src="${2:?expected dist directory}"; dist_explicit=1; shift ;;
        --adhoc) adhoc=1 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done
case "$platform:$(uname -s):$(uname -m)" in
    linux:Linux:x86_64) (( ! adhoc )) || die "--adhoc is macOS only" ;;
    macos:Darwin:arm64)
        identity="${CODESIGN_IDENTITY:-}"
        if (( adhoc )); then identity="-"; fi
        [[ -n "$identity" ]] || die "set CODESIGN_IDENTITY or specify --adhoc"
        ;;
    :*) usage >&2; exit 2 ;;
    *) die "build on the matching host (Linux x86_64 or macOS arm64)" ;;
esac

if (( build )); then "$root/scripts/build-desktop.sh" --release --with-cli; fi
for exe in bleed-desktop bleed; do
    [[ -x "$bin/$exe" ]] || die "missing $bin/$exe; run scripts/build-desktop.sh --release --with-cli"
done
if [[ -z "$dist_src" ]]; then dist_src="$root/dist"; fi
if (( build && ! dist_explicit )); then
    (
        umask 022
        cd "$root"
        if [[ -z "${BLOOD_PKG_OFFICIAL_REPO:-}" && -d "$root/.blood/deps-cache/blood-v0.0.25/.git" ]]; then
            export BLOOD_PKG_OFFICIAL_REPO="$root/.blood/deps-cache/blood-v0.0.25"
            export BLOOD_PKG_ALLOW_LOCAL=1
        fi
        "$root/scripts/b" pkg fetch
        "$root/scripts/build.sh" --release --wasm-only --workers-only --site-only --dist "$dist_src"
    )
fi
for req in app.html editor.wasm css/tokens.css css/app.css css/photo.css css/vector.css css/develop.css css/library.css host/bd-boot.js \
    wasm/manifest.json wasm/photo-worker.wasm wasm/raw.wasm wasm/codecs.wasm \
    wasm/catalog.wasm wasm/vector-worker.wasm wasm/ml.wasm; do
    [[ -f "$dist_src/$req" ]] || die "missing $dist_src/$req; run scripts/build.sh --wasm-only --workers-only --site-only or pass --dist-dir"
done
dist_src="$(cd "$dist_src" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d "$out/.bleed-package.XXXXXX")"
trap 'rm -rf "$work"' EXIT

install_assets() {
    local dest="$1" rel
    while IFS= read -r rel; do
        mkdir -p "$dest/${rel%/*}"
        install -m 644 "$root/web/public/$rel" "$dest/$rel"
    done < "$meta/public-assets.txt"
}

# Slim web sidecar bundle for `bleed render --renderer browser` and `bleed mcp`.
# Shared fonts/icons/data/samples are served from the sibling `public/` directory
# with O_NOFOLLOW (no symlinks and no duplicated assets or landing-page files).
install_dist() {
    local dest="$1" f
    mkdir -p "$dest/css" "$dest/host" "$dest/wasm" "$dest/fonts"
    install -m 644 "$dist_src/app.html" "$dist_src/editor.wasm" "$dest/"
    for f in "$dist_src"/css/*.css; do
        [[ -f "$f" && "${f##*/}" != "landing.css" ]] && install -m 644 "$f" "$dest/css/"
    done
    for f in "$dist_src"/host/*.js; do
        [[ -f "$f" ]] && install -m 644 "$f" "$dest/host/"
    done
    for f in "$dist_src"/wasm/*.wasm; do
        [[ -f "$f" ]] && install -m 644 "$f" "$dest/wasm/"
    done
    install -m 644 "$dist_src/wasm/manifest.json" "$dest/wasm/"
    if [[ -f "$dist_src/js/bd-ml.js" ]]; then
        mkdir -p "$dest/js"
        install -m 644 "$dist_src/js/bd-ml.js" "$dest/js/"
    fi
    for f in InterVariable.woff2 InterVariable-Italic.woff2; do
        [[ -f "$dist_src/fonts/$f" ]] && install -m 644 "$dist_src/fonts/$f" "$dest/fonts/"
    done
}

if [[ "$platform" == linux ]]; then
    app="$work/Bleed.AppDir"
    share="$app/usr/share"
    mkdir -p "$app/usr/bin" "$share/applications" "$share/mime/packages" \
        "$share/icons/hicolor/512x512/apps" "$share/icons/hicolor/scalable/apps"
    install -m 755 "$bin/bleed-desktop" "$bin/bleed" "$app/usr/bin/"
    install -m 755 "$meta/linux/AppRun" "$app/AppRun"
    install -m 644 "$meta/linux/bleed.desktop" "$share/applications/"
    install -m 644 "$meta/linux/bleed-mime.xml" "$share/mime/packages/"
    install -m 644 "$root/web/public/brand/icon-512.png" "$share/icons/hicolor/512x512/apps/bleed.png"
    install -m 644 "$root/web/public/brand/app-icon.svg" "$share/icons/hicolor/scalable/apps/bleed.svg"
    install_assets "$share/bleed/public"
    install_dist "$share/bleed/dist"
    install -m 644 "$root/LICENSE" "$root/THIRD-PARTY-NOTICES.md" "$share/bleed/"
    ln -s ../share/bleed/public "$app/usr/bin/public"
    ln -s usr/share/applications/bleed.desktop "$app/bleed.desktop"
    ln -s usr/share/icons/hicolor/512x512/apps/bleed.png "$app/bleed.png"
    ln -s bleed.png "$app/.DirIcon"
    if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$app/bleed.desktop"; fi

    archive="Bleed-linux-x86_64.tar.gz"
    tar -C "$work" --owner=0 --group=0 -czf "$work/$archive" Bleed.AppDir
    if [[ -e "$out/Bleed.AppDir" ]]; then
        [[ -f "$out/Bleed.AppDir/bleed.desktop" ]] || die "unexpected directory at $out/Bleed.AppDir"
        mv "$out/Bleed.AppDir" "$work/previous"
    fi
    mv "$app" "$out/"
    mv -f "$work/$archive" "$out/$archive"
    echo "packaged $out/Bleed.AppDir and $out/$archive"
else
    app="$work/Bleed.app"
    contents="$app/Contents"
    res="$contents/Resources"
    icons="$work/AppIcon.iconset"
    mkdir -p "$contents/MacOS" "$contents/Helpers" "$res" "$icons"
    install -m 755 "$bin/bleed-desktop" "$contents/MacOS/Bleed"
    install -m 755 "$bin/bleed" "$contents/Helpers/bleed"
    install -m 644 "$meta/macos/Info.plist" "$contents/"
    if [[ -n "${BLEED_VERSION:-}" ]]; then
        short_ver="${BLEED_VERSION%%-*}"
        [[ "$short_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid BLEED_VERSION '$BLEED_VERSION'"
        /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $short_ver" "$contents/Info.plist"
        build_ver="${BLEED_BUILD_NUMBER:-$BLEED_VERSION}"
        [[ "$build_ver" =~ ^[0-9A-Za-z.-]{1,64}$ ]] || die "invalid BLEED_BUILD_NUMBER '$build_ver'"
        /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $build_ver" "$contents/Info.plist"
    fi
    plutil -lint "$contents/Info.plist"
    install_assets "$res/public"
    install_dist "$res/dist"
    install -m 644 "$root/LICENSE" "$root/THIRD-PARTY-NOTICES.md" "$res/"
    for size in 16 32 128 256 512; do
        for scale in 1 2; do
            px=$((size * scale))
            suffix=""
            if (( scale == 2 )); then suffix="@2x"; fi
            sips -z "$px" "$px" "$meta/macos/AppIcon.png" \
                --out "$icons/icon_${size}x${size}${suffix}.png" >/dev/null
        done
    done
    iconutil -c icns "$icons" -o "$res/AppIcon.icns"
    timestamp=--timestamp
    if [[ "$identity" == "-" ]]; then timestamp=--timestamp=none; fi
    codesign --force --options runtime "$timestamp" --identifier build.bleed.cli --sign "$identity" "$contents/Helpers/bleed"
    codesign --force --options runtime "$timestamp" --sign "$identity" "$app"
    codesign --verify --deep --strict "$app"
    if [[ -e "$out/Bleed.app" ]]; then
        [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$out/Bleed.app/Contents/Info.plist")" == build.bleed.desktop ]] \
            || die "unexpected bundle at $out/Bleed.app"
        mv "$out/Bleed.app" "$work/previous"
    fi
    mv "$app" "$out/"
    echo "packaged $out/Bleed.app"
fi
