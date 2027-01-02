#requires -Version 5.1
# Builds the native pure-Blood Bleed desktop binary (Windows x86_64 -> Bleed.exe)
# inside a staged workspace so apps/editor, workspace.blood, and package.lock
# remain untouched for the WASM web build.
[CmdletBinding()]
param(
    [Alias('-dev')][switch]$Dev,
    [Alias('-release')][switch]$Release,
    [int]$Opt = 2,
    [string]$StageDir = '',
    [string]$BloodSrc = $env:BLOOD_SRC,
    [string]$BloodBin = $env:BLOOD_BIN,
    [string]$OutPath = '',
    [switch]$SkipDeps,
    [Alias('-with-cli')][switch]$WithCli,
    [Alias('-check')][switch]$Check
)

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$Root = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$BloodTag = 'v0.0.25'
$BloodCommit = '427981f4d5a53da52eaa1f70b75170bd23c2de46'
$BloodRepoUrl = 'https://github.com/anomalyco/blood.git'

if ([string]::IsNullOrWhiteSpace($StageDir)) { $StageDir = Join-Path $Root '.blood\desktop-ws' }
if ([string]::IsNullOrWhiteSpace($OutPath)) { $OutPath = Join-Path $Root 'target\desktop\Bleed.exe' }
$OutPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutPath)
$StageDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StageDir)

if ([string]::IsNullOrWhiteSpace($BloodBin)) {
    $cand = Join-Path $Root '.toolchain\blood-0.0.25\bin\blood.exe'
    $BloodBin = if (Test-Path -LiteralPath $cand -PathType Leaf) { $cand } else { (Get-Command blood.exe).Source }
}
$env:BLOOD_TOOLCHAIN = 'local'
$BloodBin = (Get-Command $BloodBin -CommandType Application).Source
$ver = (& $BloodBin --version)
if ($ver -notlike 'blood 0.0.25 *') {
    throw "build-desktop: expected Blood 0.0.25, got: $ver"
}

$DawnDir = Join-Path $Root 'apps\desktop\bleed\third_party\dawn'
if (-not $SkipDeps) {
    & (Join-Path $Root 'scripts\fetch-desktop-deps.ps1')
} elseif (-not (Test-Path -LiteralPath (Join-Path $DawnDir 'lib\webgpu_dawn.lib') -PathType Leaf)) {
    throw "build-desktop: missing webgpu_dawn.lib; run scripts\fetch-desktop-deps.ps1"
}

# Resolve LLVM (clang, clang++, llvm-ar) for Blood and the two small C++20 Windows shims.
$clang = if ($env:BLOOD_CC) { $env:BLOOD_CC } else { (Get-Command clang.exe).Source }
$clang = (Get-Command $clang -CommandType Application).Source
$llvmDir = Split-Path -Parent $clang
$clangPp = Join-Path $llvmDir 'clang++.exe'
$llvmAr = Join-Path $llvmDir 'llvm-ar.exe'
if (-not (Test-Path -LiteralPath $clangPp -PathType Leaf) -or -not (Test-Path -LiteralPath $llvmAr -PathType Leaf)) {
    throw "build-desktop: clang++.exe and llvm-ar.exe required next to $clang"
}
$env:Path = "$llvmDir;$env:Path"
$env:BLOOD_CC = $clang

# Build bd_dawn_win.lib (dawn_win.cpp) and bd_c2d_win.lib (c2d_win.c as C++20 for D2D1/DWrite headers).
$cDir = Join-Path $Root 'apps\desktop\bleed\c'
$dawnInc = Join-Path $DawnDir 'include'
$dawnLib = Join-Path $DawnDir 'lib'
$objTmp = Join-Path $env:TEMP ('bleed-win-obj-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $objTmp | Out-Null
try {
    $dwObj = Join-Path $objTmp 'dawn_win.obj'
    & $clangPp -std=c++20 -O2 -fms-runtime-lib=dll -Wall -Wextra "-I$dawnInc" -c (Join-Path $cDir 'dawn_win.cpp') -o $dwObj
    if ($LASTEXITCODE -ne 0) { throw "build-desktop: dawn_win.cpp failed ($LASTEXITCODE)" }
    $dwLib = Join-Path $dawnLib 'bd_dawn_win.lib'
    if (Test-Path -LiteralPath $dwLib) { Remove-Item -LiteralPath $dwLib -Force }
    & $llvmAr rcs $dwLib $dwObj
    if ($LASTEXITCODE -ne 0) { throw "build-desktop: llvm-ar bd_dawn_win.lib failed" }

    $c2Obj = Join-Path $objTmp 'c2d_win.obj'
    & $clangPp -x c++ -std=c++20 -O2 -fms-runtime-lib=dll -Wall -Wextra "-I$cDir" -c (Join-Path $cDir 'c2d_win.c') -o $c2Obj
    if ($LASTEXITCODE -ne 0) { throw "build-desktop: c2d_win.c failed ($LASTEXITCODE)" }
    $c2Lib = Join-Path $dawnLib 'bd_c2d_win.lib'
    if (Test-Path -LiteralPath $c2Lib) { Remove-Item -LiteralPath $c2Lib -Force }
    & $llvmAr rcs $c2Lib $c2Obj
    if ($LASTEXITCODE -ne 0) { throw "build-desktop: llvm-ar bd_c2d_win.lib failed" }
} finally {
    Remove-Item -LiteralPath $objTmp -Recurse -Force -ErrorAction SilentlyContinue
}

# Locate or shallow-clone Blood v0.0.25.
if ([string]::IsNullOrWhiteSpace($BloodSrc)) {
    $BloodSrc = Join-Path $Root ".blood\deps-cache\blood-$BloodTag"
    if (-not (Test-Path -LiteralPath (Join-Path $BloodSrc '.git') -PathType Container)) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $BloodSrc) | Out-Null
        & git -c core.autocrlf=false clone --quiet --depth 1 --branch $BloodTag $BloodRepoUrl $BloodSrc
        if ($LASTEXITCODE -ne 0) { throw "build-desktop: git clone blood failed" }
    }
}
& git -C $BloodSrc cat-file -e "$BloodCommit^{commit}"
if ($LASTEXITCODE) { throw "build-desktop: Blood source missing $BloodCommit" }
$env:BLOOD_PKG_OFFICIAL_REPO = (Resolve-Path -LiteralPath $BloodSrc).Path
$env:BLOOD_PKG_ALLOW_LOCAL = '1'

# Stage workspace.
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
foreach ($sub in @('pkg', 'apps', 'tools', 'workspace.blood', 'package.lock')) {
    $p = Join-Path $StageDir $sub
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
}
Copy-Item -LiteralPath (Join-Path $Root 'apps\desktop\bleed\stage\workspace.blood') -Destination (Join-Path $StageDir 'workspace.blood')
Copy-Item -LiteralPath (Join-Path $Root 'package.lock') -Destination (Join-Path $StageDir 'package.lock')
Copy-Item -LiteralPath (Join-Path $Root 'pkg') -Destination (Join-Path $StageDir 'pkg') -Recurse

foreach ($app in @('editor', 'server', 'site_build')) {
    $dst = Join-Path $StageDir "apps\$app"
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    Copy-Item -Path (Join-Path $Root "apps\$app\*.blood") -Destination $dst
}
Copy-Item -LiteralPath (Join-Path $Root 'apps\workers') -Destination (Join-Path $StageDir 'apps\workers') -Recurse
New-Item -ItemType Directory -Force -Path (Join-Path $StageDir 'tools') | Out-Null
Copy-Item -LiteralPath (Join-Path $Root 'tools\camdb_build') -Destination (Join-Path $StageDir 'tools\camdb_build') -Recurse
Copy-Item -LiteralPath (Join-Path $Root 'apps\desktop\bleed\stage\editor.package.blood') -Destination (Join-Path $StageDir 'apps\editor\package.blood') -Force
Copy-Item -LiteralPath (Join-Path $Root 'apps\desktop\bleed\stage\editor_desktop_api.blood') -Destination (Join-Path $StageDir 'apps\editor\editor_desktop_api.blood') -Force

$bleedDst = Join-Path $StageDir 'apps\desktop\bleed'
New-Item -ItemType Directory -Force -Path (Join-Path $bleedDst 'third_party') | Out-Null
Copy-Item -Path (Join-Path $Root 'apps\desktop\bleed\*.blood') -Destination $bleedDst
# Stamp release version and channel into the staged build_info.blood (never the repo copy).
if ($env:BLEED_VERSION -or $env:BLEED_BUILD_CHANNEL) {
    $bVer = if ($env:BLEED_VERSION) { $env:BLEED_VERSION } else { '0.1.0-dev.0' }
    $bCh = if ($env:BLEED_BUILD_CHANNEL) { $env:BLEED_BUILD_CHANNEL } else { 'local' }
    $semverRe = '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(((0|[1-9][0-9]*)|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.((0|[1-9][0-9]*)|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?$'
    if ($bVer -notmatch $semverRe) { throw "build-desktop: invalid BLEED_VERSION '$bVer'" }
    if ($bCh -cnotin @('stable', 'dev', 'local')) { throw "build-desktop: invalid BLEED_BUILD_CHANNEL '$bCh'" }
    $biPath = Join-Path $bleedDst 'build_info.blood'
    $biTxt = [System.IO.File]::ReadAllText($biPath, $Utf8NoBom)
    $biTxt = $biTxt.Replace('pub const BLEED_VERSION: str = "0.1.0-dev.0"', "pub const BLEED_VERSION: str = `"$bVer`"")
    $biTxt = $biTxt.Replace('pub const BLEED_BUILD_CHANNEL: str = "local"', "pub const BLEED_BUILD_CHANNEL: str = `"$bCh`"")
    [System.IO.File]::WriteAllText($biPath, $biTxt, $Utf8NoBom)
    Write-Host "stamped build_info.blood: version=$bVer channel=$bCh"
}
Copy-Item -LiteralPath (Join-Path $Root 'apps\desktop\packaging\windows\Bleed.ico') -Destination $bleedDst
Copy-Item -LiteralPath $cDir -Destination (Join-Path $bleedDst 'c') -Recurse
Copy-Item -LiteralPath $DawnDir -Destination (Join-Path $bleedDst 'third_party\dawn') -Recurse

$archTar = Join-Path $StageDir '.blood-pkgs.tar'
& git -C $BloodSrc archive --output $archTar $BloodCommit pkg/abi pkg/verify pkg/gpu pkg/svg pkg/walk pkg/watch pkg/ui
if ($LASTEXITCODE -ne 0) { throw "build-desktop: git archive failed" }
& (Join-Path $env:WINDIR 'System32\tar.exe') -xf $archTar -C $StageDir
if ($LASTEXITCODE) { throw "build-desktop: cannot unpack UI packages" }
Remove-Item -LiteralPath $archTar -Force

$patches = @(
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-external-tex.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-magnify.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-hscroll.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-clipboard.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-cursor.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-open-urls.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-dawn-cache.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-xlib-surface.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-startup.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-linux-trackpad.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-a11y-roles.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-pen.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-max-images.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-file-drop.patch'),
    (Join-Path $Root 'apps\desktop\patches\pkg-ui-win-touch.patch')
)
$stageAbs = [System.IO.Path]::GetFullPath($StageDir)
$prevCeil = $env:GIT_CEILING_DIRECTORIES
$env:GIT_CEILING_DIRECTORIES = (Split-Path -Parent $stageAbs)
try {
    foreach ($patch in $patches) {
        & git -C $stageAbs apply --unsafe-paths $patch
        if ($LASTEXITCODE -ne 0) { throw "build-desktop: failed to apply $patch" }
    }
} finally {
    $env:GIT_CEILING_DIRECTORIES = $prevCeil
}

if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\window\shell.blood') -SimpleMatch 'note_external_bound')) {
    throw 'build-desktop: UI external-tex patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\host\abi.blood') -SimpleMatch 'EV_MAGNIFY')) {
    throw 'build-desktop: UI magnify patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\linux\wayland_linux.c') -SimpleMatch 'WL_POINTER_AXIS_HORIZONTAL_SCROLL')) {
    throw 'build-desktop: UI hscroll patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\linux\shell_linux.c') -SimpleMatch 'blood_linux_clipboard_write_rich')) {
    throw 'build-desktop: UI clipboard patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\ui_host_abi.h') -SimpleMatch 'UI_CURSOR_COMMENT')) {
    throw 'build-desktop: UI cursor patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\mac\shell_mac.m') -SimpleMatch 'blood_mac_next_open_path')) {
    throw 'build-desktop: UI open-urls patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\linux\wgpu_linux.c') -SimpleMatch 'bd_dawn_fill_cache_desc')) {
    throw 'build-desktop: UI dawn-cache patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\linux\wgpu_linux.c') -SimpleMatch 'xlib_display_for_dawn')) {
    throw 'build-desktop: UI xlib-surface patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\win\d3d12_win.c') -SimpleMatch 'flush_pending_uploads')) {
    throw 'build-desktop: UI startup patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\linux\wayland_linux.c') -SimpleMatch 'zwp_pointer_gesture_pinch_v1') -or
    !(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\linux\shell_linux.c') -SimpleMatch 'key_up_sym')) {
    throw 'build-desktop: UI linux-trackpad patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\ui_host_abi.h') -SimpleMatch 'UI_A11Y_ROLE_RADIO_GROUP')) {
    throw 'build-desktop: UI a11y-roles patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\ui_host_abi.h') -SimpleMatch 'UI_EV_PEN')) {
    throw 'build-desktop: UI pen patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\win\d3d12_win.c') -SimpleMatch 'MAX_IMAGES         1024u')) {
    throw 'build-desktop: UI max-images patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\mac\shell_mac.m') -SimpleMatch 'registerForDraggedTypes')) {
    throw 'build-desktop: UI file-drop patch was skipped'
}
if (!(Select-String -Quiet -LiteralPath (Join-Path $stageAbs 'pkg\ui\win\shell_win.c') -SimpleMatch 'win_touch_message')) {
    throw 'build-desktop: UI win-touch patch was skipped'
}
$uiPkg = Join-Path $StageDir 'pkg\ui\package.blood'
$uiTxt = [System.IO.File]::ReadAllText($uiPkg, $Utf8NoBom)
$uiTxt = $uiTxt.Replace('Dep { name: "color" },', 'Dep { name: "color", source: .Blood },')
$uiTxt = $uiTxt.Replace('Dep { name: "motion" },', 'Dep { name: "motion", source: .Blood },')
[System.IO.File]::WriteAllText($uiPkg, $uiTxt, $Utf8NoBom)

$svgPkg = Join-Path $StageDir 'pkg\svg\package.blood'
$svgTxt = [System.IO.File]::ReadAllText($svgPkg, $Utf8NoBom)
$svgTxt = $svgTxt.Replace('Dep { name: "color" }', 'Dep { name: "color", source: .Blood }')
$svgTxt = $svgTxt.Replace('Dep { name: "xml" }', 'Dep { name: "xml", source: .Blood }')
[System.IO.File]::WriteAllText($svgPkg, $svgTxt, $Utf8NoBom)

# Expose editor.BdHost and convert staged apps/editor/main.blood @export functions
# into plain Blood functions (matching scripts/build-desktop.sh).
$edMain = Join-Path $StageDir 'apps\editor\main.blood'
$edLines = [System.IO.File]::ReadAllLines($edMain, $Utf8NoBom)
$edOut = New-Object System.Collections.Generic.List[string]
for ($i = 0; $i -lt $edLines.Length; $i++) {
    $ln = $edLines[$i]
    if ($ln.StartsWith('extern service BdHost {')) {
        $edOut.Add('pub ' + $ln)
        continue
    }
    if ($ln.StartsWith('@export(')) {
        $isRoot = $ln.StartsWith('@export("bw_root")')
        $i++
        $sigStart = $i
        while ($i -lt $edLines.Length -and -not $edLines[$i].TrimEnd().EndsWith('{')) { $i++ }
        $sigEnd = $i
        $depth = 0
        $bodyEnd = $i
        for ($j = $sigEnd; $j -lt $edLines.Length; $j++) {
            $depth += ($edLines[$j].Split('{').Length - 1) - ($edLines[$j].Split('}').Length - 1)
            if ($depth -eq 0) { $bodyEnd = $j; break }
        }
        if ($isRoot) {
            while ($edOut.Count -gt 0 -and $edOut[$edOut.Count - 1].TrimStart().StartsWith('///')) {
                $edOut.RemoveAt($edOut.Count - 1)
            }
        } else {
            $fnSig = ($edLines[$sigStart..$sigEnd] -join "`n")
            $fnBody = if ($bodyEnd -gt $sigEnd) { ($edLines[($sigEnd + 1)..$bodyEnd] -join "`n") } else { '' }
            if ($fnBody.Contains('provide { BdHost }')) {
                $fnBody = $fnBody.Replace('provide { BdHost } {', '{')
                if (-not $fnSig.Contains('needs {')) {
                    $idx = $fnSig.LastIndexOf('{')
                    $fnSig = $fnSig.Substring(0, $idx) + 'needs { BdHost } ' + $fnSig.Substring($idx)
                }
            }
            $edOut.Add($fnSig)
            if ($fnBody.Length -gt 0) { $edOut.Add($fnBody) }
        }
        $i = $bodyEnd
        continue
    }
    $edOut.Add($ln)
}
[System.IO.File]::WriteAllText($edMain, ($edOut -join "`n") + "`n", $Utf8NoBom)

$storeDir = Join-Path $StageDir '.blood\store'
New-Item -ItemType Directory -Force -Path $storeDir | Out-Null
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutPath) | Out-Null

$profile = if ($Dev -and -not $Release) { @('--dev', '--opt', '1', '--lto', 'off') } else { @('--release', '--opt', "$Opt") }
Push-Location -LiteralPath $StageDir
try {
    & $BloodBin pkg fetch
    if ($LASTEXITCODE -ne 0) { throw "build-desktop: blood pkg fetch failed ($LASTEXITCODE)" }
    if ($Check) {
        & $BloodBin --db $storeDir check bleed_desktop
        if ($LASTEXITCODE -ne 0) { throw "build-desktop: check failed ($LASTEXITCODE)" }
    } else {
        & $BloodBin --db $storeDir build bleed_desktop.main @profile -o $OutPath
        if ($LASTEXITCODE -ne 0) { throw "build-desktop: build failed ($LASTEXITCODE)" }
        if ($env:BLEED_DESKTOP_RTC -eq '1') {
            $rtcDir = Join-Path (Split-Path -Parent $OutPath) 'third_party'
            New-Item -ItemType Directory -Force -Path $rtcDir | Out-Null
            Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $DawnDir) 'datachannel.dll') -Destination $rtcDir -Force
        }
        Write-Host "built $OutPath ($((Get-Item -LiteralPath $OutPath).Length) bytes)"
        if ($WithCli) {
            # Keep the command distinct on case-insensitive filesystems.
            $cliDir = Join-Path (Split-Path -Parent $OutPath) 'cli'
            New-Item -ItemType Directory -Force -Path $cliDir | Out-Null
            $cli = Join-Path $cliDir 'bleed.exe'
            & $BloodBin --db $storeDir build server.main @profile -o $cli
            if ($LASTEXITCODE) { throw "build-desktop: CLI build failed ($LASTEXITCODE)" }
            Write-Host "built $cli ($((Get-Item -LiteralPath $cli).Length) bytes)"
        }
    }
} finally {
    Pop-Location
}
