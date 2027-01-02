#!/usr/bin/env bash
# Builds the native pure-Blood Bleed desktop binary (macOS ARM64 / Linux x86_64)
# inside a staged workspace so apps/editor, workspace.blood, and package.lock
# remain completely untouched for the WASM web build, and pkg/ui is fetched from
# Blood v0.0.25 with apps/desktop/patches/*.patch applied.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_TAG="v0.0.25"
BLOOD_COMMIT="427981f4d5a53da52eaa1f70b75170bd23c2de46"
BLOOD_REPO_URL="https://github.com/anomalyco/blood.git"

STAGE_DIR="${ROOT}/.blood/desktop-ws"
OUT_PATH="${ROOT}/target/desktop/bleed-desktop"
BLOOD_SRC="${BLOOD_SRC:-}"
PROFILE=(--release --opt 2)
SKIP_DEPS=0
CHECK_ONLY=0
WITH_CLI=0

while (($#)); do
    case "$1" in
        --dev) PROFILE=(--dev --opt 1 --lto off) ;;
        --release) PROFILE=(--release --opt 2) ;;
        --opt) PROFILE=(--release --opt "${2:?expected optimization level}"); shift ;;
        --stage-dir) STAGE_DIR="${2:?expected directory}"; shift ;;
        --blood-src) BLOOD_SRC="${2:?expected path to blood v0.0.25 git checkout}"; shift ;;
        --out|-o) OUT_PATH="${2:?expected output binary path}"; shift ;;
        --skip-deps) SKIP_DEPS=1 ;;
        --check) CHECK_ONLY=1 ;;
        --with-cli) WITH_CLI=1 ;;
        -h|--help)
            echo "usage: scripts/build-desktop.sh [--release|--dev|--opt N] [--stage-dir DIR] [--blood-src DIR] [--out PATH] [--skip-deps] [--check] [--with-cli]"
            exit 0
            ;;
        *) echo "error: unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

OS="$(uname -s)"
case "$OS" in
    Darwin)
        if [[ -x /opt/homebrew/opt/llvm@22/bin/clang ]]; then
            export PATH="/opt/homebrew/opt/llvm@22/bin:$PATH"
        fi
        ;;
    Linux) ;;
    *) echo "error: expected macOS or Linux (got $OS)" >&2; exit 1 ;;
esac

BLOOD="${BLOOD_BIN:-${ROOT}/.toolchain/blood-0.0.25/blood}"
if [[ ! -x "$BLOOD" && -z "${BLOOD_BIN:-}" ]]; then BLOOD="blood"; fi
BLOOD="$(command -v "$BLOOD")" || { echo "error: set BLOOD_BIN to Blood 0.0.25" >&2; exit 1; }
[[ "$BLOOD" == /* ]] || BLOOD="${PWD}/${BLOOD}"
[[ "$("$BLOOD" --version)" == 'blood 0.0.25 '* ]] || {
    echo "error: expected Blood 0.0.25, got: $("$BLOOD" --version)" >&2
    exit 1
}

export BLOOD_TOOLCHAIN=local
if [[ -z "${BLOOD_CC:-}" ]]; then
    if [[ "$OS" == "Darwin" && -x /usr/bin/clang ]]; then
        # Apple clang or Homebrew LLVM both work; prefer Homebrew LLVM 22 when present
        # if it can resolve the macOS SDK, otherwise /usr/bin/clang.
        if [[ -x /opt/homebrew/opt/llvm@22/bin/clang ]]; then
            export BLOOD_CC="/opt/homebrew/opt/llvm@22/bin/clang"
        else
            export BLOOD_CC="/usr/bin/clang"
        fi
    else
        BLOOD_CC="$(command -v clang)" || { echo "error: clang is required" >&2; exit 1; }
        export BLOOD_CC
    fi
fi

# 1. Ensure Dawn is staged (real files, no symlinks).
DAWN_DIR="${ROOT}/apps/desktop/bleed/third_party/dawn"
if (( ! SKIP_DEPS )); then
    "${ROOT}/scripts/fetch-desktop-deps.sh"
elif [[ ! -f "${DAWN_DIR}/lib/libwebgpu_dawn.a" ]]; then
    echo "error: missing ${DAWN_DIR}/lib/libwebgpu_dawn.a; run scripts/fetch-desktop-deps.sh" >&2
    exit 1
fi

# 2. Locate or shallow-clone Blood v0.0.25 for the staged packages.
if [[ -z "$BLOOD_SRC" ]]; then
    if [[ -n "${BLOOD_PKG_OFFICIAL_REPO:-}" && -d "${BLOOD_PKG_OFFICIAL_REPO}/.git" ]] && \
       git -C "$BLOOD_PKG_OFFICIAL_REPO" cat-file -e "${BLOOD_COMMIT}^{commit}" 2>/dev/null; then
        BLOOD_SRC="$BLOOD_PKG_OFFICIAL_REPO"
    else
        BLOOD_SRC="${ROOT}/.blood/deps-cache/blood-${BLOOD_TAG}"
        if [[ ! -d "${BLOOD_SRC}/.git" ]] || ! git -C "$BLOOD_SRC" cat-file -e "${BLOOD_COMMIT}^{commit}" 2>/dev/null; then
            rm -rf "$BLOOD_SRC"
            mkdir -p "$(dirname "$BLOOD_SRC")"
            echo "fetching ${BLOOD_REPO_URL} @ ${BLOOD_TAG} (${BLOOD_COMMIT})"
            git clone --depth 1 --branch "$BLOOD_TAG" "$BLOOD_REPO_URL" "$BLOOD_SRC"
        fi
    fi
fi
if ! git -C "$BLOOD_SRC" cat-file -e "${BLOOD_COMMIT}^{commit}" 2>/dev/null; then
    echo "error: BLOOD_SRC (${BLOOD_SRC}) does not contain commit ${BLOOD_COMMIT}" >&2
    exit 1
fi
BLOOD_SRC="$(cd "$BLOOD_SRC" && pwd)"
export BLOOD_PKG_OFFICIAL_REPO="$BLOOD_SRC"
export BLOOD_PKG_ALLOW_LOCAL=1

# 3. Stage workspace (keep .blood/store across incremental rebuilds).
mkdir -p "$STAGE_DIR"
STAGE_DIR="$(cd "$STAGE_DIR" && pwd)"
rm -rf "${STAGE_DIR}/pkg" "${STAGE_DIR}/apps" "${STAGE_DIR}/tools" "${STAGE_DIR}/workspace.blood" "${STAGE_DIR}/package.lock"
mkdir -p "${STAGE_DIR}/apps/desktop/bleed" "${STAGE_DIR}/tools"

cp "${ROOT}/apps/desktop/bleed/stage/workspace.blood" "${STAGE_DIR}/workspace.blood"
cp "${ROOT}/package.lock" "${STAGE_DIR}/package.lock"
cp -R "${ROOT}/pkg" "${STAGE_DIR}/pkg"

for app in editor server site_build; do
    mkdir -p "${STAGE_DIR}/apps/${app}"
    cp "${ROOT}/apps/${app}"/*.blood "${STAGE_DIR}/apps/${app}/"
done
cp -R "${ROOT}/apps/workers" "${STAGE_DIR}/apps/workers"
cp -R "${ROOT}/tools/camdb_build" "${STAGE_DIR}/tools/camdb_build"
# Swap editor's manifest for the native desktop variant and add the desktop bridge API.
cp "${ROOT}/apps/desktop/bleed/stage/editor.package.blood" "${STAGE_DIR}/apps/editor/package.blood"
cp "${ROOT}/apps/desktop/bleed/stage/editor_desktop_api.blood" "${STAGE_DIR}/apps/editor/editor_desktop_api.blood"

# Copy apps/desktop/bleed (excluding stage/ so Blood does not compile stage/*.blood into bleed_desktop).
cp "${ROOT}/apps/desktop/bleed"/*.blood "${STAGE_DIR}/apps/desktop/bleed/"
# Stamp release version and channel into the staged build_info.blood (never the repo copy).
if [[ -n "${BLEED_VERSION:-}" || -n "${BLEED_BUILD_CHANNEL:-}" ]]; then
    b_ver="${BLEED_VERSION:-0.1.0-dev.0}"
    b_ch="${BLEED_BUILD_CHANNEL:-local}"
    semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(((0|[1-9][0-9]*)|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.((0|[1-9][0-9]*)|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?$'
    [[ "$b_ver" =~ $semver_re ]] || { echo "error: invalid BLEED_VERSION '$b_ver' (expected SemVer 2.0.0 without v prefix or build metadata)" >&2; exit 2; }
    case "$b_ch" in
        stable|dev|local) ;;
        *) echo "error: invalid BLEED_BUILD_CHANNEL '$b_ch' (expected stable, dev, or local)" >&2; exit 2 ;;
    esac
    python3 - "${STAGE_DIR}/apps/desktop/bleed/build_info.blood" "$b_ver" "$b_ch" <<'PY'
import sys
p, ver, ch = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p, "r", encoding="utf-8").read()
s = s.replace('pub const BLEED_VERSION: str = "0.1.0-dev.0"', f'pub const BLEED_VERSION: str = "{ver}"', 1)
s = s.replace('pub const BLEED_BUILD_CHANNEL: str = "local"', f'pub const BLEED_BUILD_CHANNEL: str = "{ch}"', 1)
assert f'"{ver}"' in s and f'"{ch}"' in s
open(p, "w", encoding="utf-8").write(s)
PY
    echo "stamped build_info.blood: version=${b_ver} channel=${b_ch}"
fi
cp "${ROOT}/apps/desktop/packaging/windows/Bleed.ico" "${STAGE_DIR}/apps/desktop/bleed/"
cp -R "${ROOT}/apps/desktop/bleed/c" "${STAGE_DIR}/apps/desktop/bleed/c"
mkdir -p "${STAGE_DIR}/apps/desktop/bleed/third_party"
cp -RL "$DAWN_DIR" "${STAGE_DIR}/apps/desktop/bleed/third_party/dawn"

# Extract upstream Blood v0.0.25 packages and apply the zero-copy external texture patch.
STAGE_ABS="$(cd "$STAGE_DIR" && pwd)"
# BSD tar can finish before git writes the final padding and raise SIGPIPE under pipefail.
archive="$(mktemp "${STAGE_ABS}/.blood-pkgs.XXXXXX")"
trap 'rm -f "$archive"' EXIT
git -C "$BLOOD_SRC" archive --format=tar --output="$archive" "$BLOOD_COMMIT" pkg/abi pkg/verify pkg/gpu pkg/svg pkg/walk pkg/watch pkg/ui
tar -xf "$archive" -C "$STAGE_DIR"
rm -f "$archive"
trap - EXIT
# Prevent git from walking up into the enclosing repo (which causes git apply to
# skip paths that do not start with the stage subdirectory prefix).
for patch_name in pkg-ui-external-tex.patch pkg-ui-magnify.patch pkg-ui-hscroll.patch pkg-ui-clipboard.patch pkg-ui-cursor.patch pkg-ui-open-urls.patch pkg-ui-dawn-cache.patch pkg-ui-xlib-surface.patch pkg-ui-startup.patch pkg-ui-linux-trackpad.patch pkg-ui-a11y-roles.patch pkg-ui-pen.patch pkg-ui-max-images.patch pkg-ui-file-drop.patch pkg-ui-win-touch.patch; do
    GIT_CEILING_DIRECTORIES="$(dirname "$STAGE_ABS")" git -C "$STAGE_ABS" apply --unsafe-paths "${ROOT}/apps/desktop/patches/${patch_name}"
done
grep -q "note_external_bound" "${STAGE_ABS}/pkg/ui/window/shell.blood" || {
    echo "error: pkg-ui-external-tex.patch did not apply cleanly" >&2
    exit 1
}
grep -q "EV_MAGNIFY" "${STAGE_ABS}/pkg/ui/host/abi.blood" || {
    echo "error: pkg-ui-magnify.patch did not apply cleanly" >&2
    exit 1
}
grep -q "WL_POINTER_AXIS_HORIZONTAL_SCROLL" "${STAGE_ABS}/pkg/ui/linux/wayland_linux.c" || {
    echo "error: pkg-ui-hscroll.patch did not apply cleanly" >&2
    exit 1
}
grep -q "blood_linux_clipboard_write_rich" "${STAGE_ABS}/pkg/ui/linux/shell_linux.c" || {
    echo "error: pkg-ui-clipboard.patch did not apply cleanly" >&2
    exit 1
}
grep -q "UI_CURSOR_COMMENT" "${STAGE_ABS}/pkg/ui/ui_host_abi.h" || {
    echo "error: pkg-ui-cursor.patch did not apply cleanly" >&2
    exit 1
}
grep -q "blood_mac_next_open_path" "${STAGE_ABS}/pkg/ui/mac/shell_mac.m" || {
    echo "error: pkg-ui-open-urls.patch did not apply cleanly" >&2
    exit 1
}
grep -q "bd_dawn_fill_cache_desc" "${STAGE_ABS}/pkg/ui/linux/wgpu_linux.c" || {
    echo "error: pkg-ui-dawn-cache.patch did not apply cleanly" >&2
    exit 1
}
grep -q "xlib_display_for_dawn" "${STAGE_ABS}/pkg/ui/linux/wgpu_linux.c" || {
    echo "error: pkg-ui-xlib-surface.patch did not apply cleanly" >&2
    exit 1
}
grep -q "flush_pending_uploads" "${STAGE_ABS}/pkg/ui/win/d3d12_win.c" || {
    echo "error: pkg-ui-startup.patch did not apply cleanly" >&2
    exit 1
}
grep -q "zwp_pointer_gesture_pinch_v1" "${STAGE_ABS}/pkg/ui/linux/wayland_linux.c" && grep -q "key_up_sym" "${STAGE_ABS}/pkg/ui/linux/shell_linux.c" || {
    echo "error: pkg-ui-linux-trackpad.patch did not apply cleanly" >&2
    exit 1
}
grep -q "UI_A11Y_ROLE_RADIO_GROUP" "${STAGE_ABS}/pkg/ui/ui_host_abi.h" || {
    echo "error: pkg-ui-a11y-roles.patch did not apply cleanly" >&2
    exit 1
}
grep -q "UI_EV_PEN" "${STAGE_ABS}/pkg/ui/ui_host_abi.h" || {
    echo "error: pkg-ui-pen.patch did not apply cleanly" >&2
    exit 1
}
grep -q "MAX_IMAGES       1024" "${STAGE_ABS}/pkg/ui/mac/metal_mac.m" || {
    echo "error: pkg-ui-max-images.patch did not apply cleanly" >&2
    exit 1
}
grep -q "registerForDraggedTypes" "${STAGE_ABS}/pkg/ui/mac/shell_mac.m" || {
    echo "error: pkg-ui-file-drop.patch did not apply cleanly" >&2
    exit 1
}
grep -q "win_touch_message" "${STAGE_ABS}/pkg/ui/win/shell_win.c" || {
    echo "error: pkg-ui-win-touch.patch did not apply cleanly" >&2
    exit 1
}

# Point staged pkg/ui and pkg/svg at the already-locked .Blood deps (color, motion, xml)
# and drop pkg/ui's test-only verify dep so package.lock stays exact.
python3 - "$STAGE_DIR" "$OS" <<'PY'
import os, sys
stage, host_os = sys.argv[1], sys.argv[2]

ui_pkg = os.path.join(stage, "pkg/ui/package.blood")
s = open(ui_pkg, "r", encoding="utf-8").read()
s = s.replace('Dep { name: "color" },', 'Dep { name: "color", source: .Blood },')
s = s.replace('Dep { name: "motion" },', 'Dep { name: "motion", source: .Blood },')
if host_os == "Linux":
    # Ubuntu 24.04's Clang 18 accepts -std=c23 but predates #embed. Materialize
    # the same bytes from the patched shader in the staged header.
    linux_dir = os.path.join(stage, "pkg/ui/linux")
    shader = open(os.path.join(linux_dir, "shaders.wgsl.inc"), "rb").read()
    header = os.path.join(linux_dir, "shaders_wgsl.h")
    src = open(header, encoding="utf-8").read()
    rows = [",".join(map(str, shader[i:i+32])) + "," for i in range(0, len(shader), 32)]
    src = src.replace('#embed "shaders.wgsl.inc" suffix(,)', "\n".join(rows))
    open(header, "w", encoding="utf-8").write(src)
    s = s.replace(
        'include_dirs: ["linux", "linux/third_party", "mac"]',
        'include_dirs: ["linux", "linux/third_party", "mac", "third_party/dawn/include"]',
    )
    dbus_flags = []
    import shutil, subprocess
    if shutil.which("pkg-config"):
        pc = subprocess.run(
            ["pkg-config", "--cflags-only-I", "dbus-1"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, check=False,
        )
        if pc.returncode == 0:
            for tok in pc.stdout.split():
                if tok.startswith("-I") and len(tok) > 2 and '"' not in tok and "\\" not in tok and os.path.isdir(tok[2:]):
                    if tok not in dbus_flags:
                        dbus_flags.append(tok)
    extra_c = "".join(f', "{f}"' for f in dbus_flags)
    s = s.replace(
        'c_flags: ["-std=c23", "-I/usr/include/freetype2"',
        f'c_flags: ["-std=c23", "-DUI_LINUX_USE_DAWN=1", "-I/usr/include/freetype2"{extra_c}',
    )
    s = s.replace('                "optional=wgpu_native",\n', '')
open(ui_pkg, "w", encoding="utf-8").write(s)

svg_pkg = os.path.join(stage, "pkg/svg/package.blood")
s = open(svg_pkg, "r", encoding="utf-8").read()
s = s.replace('Dep { name: "color" }', 'Dep { name: "color", source: .Blood }')
s = s.replace('Dep { name: "xml" }', 'Dep { name: "xml", source: .Blood }')
open(svg_pkg, "w", encoding="utf-8").write(s)

# Expose editor.BdHost and turn staged apps/editor/main.blood @export entry points
# into plain Blood functions (needs { BdHost } where they previously called
# provide { BdHost }) so bleed_desktop calls them directly with zero duplication.
ed_main = os.path.join(stage, "apps/editor/main.blood")
lines = open(ed_main, "r", encoding="utf-8").read().splitlines(True)
out = []
i = 0
while i < len(lines):
    ln = lines[i]
    if ln.startswith("extern service BdHost {"):
        out.append("pub " + ln)
        i += 1
        continue
    if ln.startswith("@export("):
        is_root = ln.startswith('@export("bw_root")')
        i += 1
        # Collect the full fn signature through its opening '{' and brace-balanced body.
        sig_start = i
        while i < len(lines) and not lines[i].rstrip().endswith("{"):
            i += 1
        sig_end = i
        depth = 0
        body_end = i
        for j in range(sig_end, len(lines)):
            depth += lines[j].count("{") - lines[j].count("}")
            if depth == 0:
                body_end = j
                break
        fn_sig = "".join(lines[sig_start:sig_end + 1])
        fn_body = "".join(lines[sig_end + 1:body_end + 1])
        if is_root:
            # Drop the WASM-only linker-root export (and its doc comment) in the native desktop build.
            while out and out[-1].lstrip().startswith("///"):
                out.pop()
            i = body_end + 1
            continue
        if "provide { BdHost }" in fn_body:
            fn_body = fn_body.replace("provide { BdHost } {", "{")
            if "needs {" not in fn_sig:
                idx = fn_sig.rfind("{")
                fn_sig = fn_sig[:idx] + "needs { BdHost } " + fn_sig[idx:]
        out.append(fn_sig)
        out.append(fn_body)
        i = body_end + 1
        continue
    out.append(ln)
    i += 1
open(ed_main, "w", encoding="utf-8").write("".join(out))
PY

if [[ "$OS" == "Linux" ]]; then
    mkdir -p "${STAGE_DIR}/pkg/ui/third_party/dawn"
    cp -RL "${DAWN_DIR}/include" "${STAGE_DIR}/pkg/ui/third_party/dawn/include"
fi

# 4. Build (or type-check) bleed_desktop.
STORE_DIR="${STAGE_DIR}/.blood/store"
mkdir -p "$STORE_DIR" "$(dirname "$OUT_PATH")"
[[ "$OUT_PATH" == /* ]] || OUT_PATH="${PWD}/${OUT_PATH}"

cd "$STAGE_DIR"
"$BLOOD" pkg fetch
if (( CHECK_ONLY )); then
    nice -n 19 "$BLOOD" --db "$STORE_DIR" check bleed_desktop
    echo "checked bleed_desktop (stage: $STAGE_DIR)"
    exit 0
fi

nice -n 19 "$BLOOD" --db "$STORE_DIR" build bleed_desktop.main "${PROFILE[@]}" -o "$OUT_PATH"
if [[ "${BLEED_DESKTOP_RTC:-0}" == 1 ]]; then
    rtc_lib=libdatachannel.so
    [[ "$OS" != Darwin ]] || rtc_lib=libdatachannel.dylib
    mkdir -p "$(dirname "$OUT_PATH")/third_party"
    cp -fL "${DAWN_DIR%/*}/$rtc_lib" "$(dirname "$OUT_PATH")/third_party/$rtc_lib"
fi
echo "built $OUT_PATH ($(wc -c < "$OUT_PATH" | tr -d ' ') bytes)"
if (( WITH_CLI )); then
    CLI="$(dirname "$OUT_PATH")/bleed"
    nice -n 19 "$BLOOD" --db "$STORE_DIR" build server.main "${PROFILE[@]}" -o "$CLI"
    echo "built $CLI ($(wc -c < "$CLI" | tr -d ' ') bytes)"
fi
