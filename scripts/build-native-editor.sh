#!/usr/bin/env bash
# Build the 64-bit editor from a disposable copy of the locked workspace.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
native="$root/apps/desktop/native"
out="$root/target/native"
smoke=0
profile=(--release --opt 2)
while (($#)); do
    case "$1" in
        --smoke) smoke=1 ;;
        --dev) profile=(--dev --opt 1 --lto off) ;;
        --release) profile=(--release --opt 2) ;;
        --opt) profile=(--release --opt "${2:?expected optimization level}"); shift ;;
        -h|--help) echo "usage: scripts/build-native-editor.sh [--dev|--release|--opt N] [--smoke]"; exit 0 ;;
        *) echo "Unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

case $(uname -s) in
    Darwin)
        lib=libbleed_editor.dylib
        if [[ -x /opt/homebrew/opt/llvm@22/bin/clang ]]; then
            export PATH="/opt/homebrew/opt/llvm@22/bin:$PATH"
        fi
        ;;
    Linux) lib=libbleed_editor.so ;;
    *) echo "Expected macOS or Linux" >&2; exit 1 ;;
esac
blood=${BLOOD_BIN:-"$root/.toolchain/blood-0.0.25/blood"}
if [[ ! -x $blood && -z ${BLOOD_BIN:-} ]]; then blood=blood; fi
blood=$(command -v "$blood") || { echo "Set BLOOD_BIN to Blood 0.0.25" >&2; exit 1; }
if [[ $blood != /* ]]; then blood="$root/$blood"; fi
export BLOOD_TOOLCHAIN=local
export BLOOD_CC="${BLOOD_CC:-$(command -v clang)}"
[[ $("$blood" --version) == 'blood 0.0.25 '* ]] || { echo "Expected Blood 0.0.25" >&2; exit 1; }

mkdir -p "$out"
stage=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
# The lock also validates the other members' dependency grants.
cp workspace.blood package.lock "$stage/"
cp -R pkg "$stage/"
for app in editor server site_build; do
    mkdir -p "$stage/apps/$app"
    cp apps/"$app"/*.blood "$stage/apps/$app/"
done
cp -R apps/workers "$stage/apps/workers"
mkdir -p "$stage/tools"
cp -R tools/camdb_build "$stage/tools/camdb_build"
cp "$native"/bd_host{.blood,_shim.c,_shim.h} "$stage/apps/editor/"
cp "$native/editor.package.blood" "$stage/apps/editor/package.blood"
cd "$stage"
nice -n 19 "$blood" pkg fetch >&2
nice -n 19 "$blood" --db "$stage/.blood/store" build editor --emit cdylib \
    --emit-header bleed_editor.h "${profile[@]}" -o "$lib" >&2

# Blood sees two opaque pointers. Publish the C callback type for the first.
sed '/^extern void bd_host_set_callbacks(/c\
#include "bd_host_shim.h"
' bleed_editor.h > api.h
mv api.h bleed_editor.h
cp "$native"/{bd_host_shim,bleed_editor_api}.h .
if [[ $lib == *.dylib ]]; then
    /usr/bin/nm -gUj "$lib" | sed 's/^_//' > symbols
else
    nm -D --defined-only -P "$lib" | awk '{print $1}' > symbols
fi
sed -n 's/^@export("\([^"]*\)").*/\1/p' apps/editor/*.blood > required
echo blood_last_trap_code >> required
while read -r symbol; do
    grep -Fxq "$symbol" symbols || { echo "Missing export: $symbol" >&2; exit 1; }
done < required

if ((smoke)); then
    flags=()
    if [[ $lib == *.dylib ]]; then flags+=('-Wl,-rpath,@loader_path'); fi
    "$BLOOD_CC" -std=c11 -O2 -Wall -Wextra -I. "$native/smoke_bench.c" \
        -L. -lbleed_editor ${flags[@]+"${flags[@]}"} -o smoke_bench
    LD_LIBRARY_PATH="$stage${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ./smoke_bench
    mv smoke_bench "$out/"
fi
mv "$lib" bleed_editor.h bd_host_shim.h bleed_editor_api.h "$out/"
echo "Built $out/$lib" >&2
