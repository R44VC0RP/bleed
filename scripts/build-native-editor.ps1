# Windows x64. Requires Blood 0.0.25, clang, lld-link and the x64 C++ build tools.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$smoke = $false
$profileArgs = @('--release', '--opt', '2')
foreach ($arg in $args) {
    switch ($arg) {
        { $_ -in '--smoke', '-Smoke' } { $smoke = $true }
        { $_ -in '--dev', '-Dev' } { $profileArgs = @('--dev', '--opt', '1', '--lto', 'off') }
        { $_ -in '--release', '-Release' } { $profileArgs = @('--release', '--opt', '2') }
        { $_ -in '--help', '-Help' } { Write-Output 'build-native-editor.ps1 [--dev|--release] [--smoke]'; return }
        default { throw "Unknown argument: $arg" }
    }
}
if (-not [Environment]::Is64BitProcess -or $env:OS -ne 'Windows_NT') { throw 'Expected 64-bit Windows' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$native = Join-Path $root 'apps\desktop\native'
$out = Join-Path $root 'target\native'
$blood = $env:BLOOD_BIN
if (!$blood) {
    $blood = Join-Path $root '.toolchain\blood-0.0.25\bin\blood.exe'
    if (!(Test-Path $blood)) { $blood = 'blood.exe' }
}
$blood = (Get-Command $blood -CommandType Application).Source
$env:BLOOD_TOOLCHAIN = 'local'
if ("$(& $blood --version)" -notlike 'blood 0.0.25 *') { throw 'Expected Blood 0.0.25' }
$cc = if ($env:BLOOD_CC) { $env:BLOOD_CC } else { 'clang.exe' }
$cc = (Get-Command $cc -CommandType Application).Source
$env:BLOOD_CC = $cc
$dumpbin = Get-Command dumpbin.exe -ErrorAction SilentlyContinue
if (!$dumpbin) {
    $vswhere = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft*\Installer\vswhere.exe" |
        Select-Object -First 1 -ExpandProperty FullName
    if (!$vswhere) { throw 'Run from an x64 Native Tools prompt with dumpbin.exe' }
    $dumpbin = & $vswhere -products '*' -find 'VC\Tools\MSVC\*\bin\Hostx64\x64\dumpbin.exe' |
        Sort-Object -Descending | Select-Object -First 1
    if (!$dumpbin) { throw 'Run from an x64 Native Tools prompt with dumpbin.exe' }
} else {
    $dumpbin = $dumpbin.Source
}

$stage = Join-Path $out ('.build.' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $stage | Out-Null
Push-Location $stage
try {
    Copy-Item "$root\workspace.blood", "$root\package.lock" .
    Copy-Item "$root\pkg" . -Recurse
    # The lock also validates the other members' dependency grants.
    foreach ($app in 'editor', 'server', 'site_build') {
        New-Item -ItemType Directory -Path "apps\$app" | Out-Null
        Copy-Item "$root\apps\$app\*.blood" "apps\$app"
    }
    Copy-Item "$root\apps\workers" "apps\workers" -Recurse
    New-Item -ItemType Directory -Path "tools" | Out-Null
    Copy-Item "$root\tools\camdb_build" "tools\camdb_build" -Recurse
    Copy-Item "$native\bd_host.blood", "$native\bd_host_shim.c", "$native\bd_host_shim.h" apps\editor
    Copy-Item "$native\editor.package.blood" apps\editor\package.blood -Force
    & $blood pkg fetch | ForEach-Object { [Console]::Error.WriteLine($_) }
    if ($LASTEXITCODE) { throw "Locked dependency fetch failed ($LASTEXITCODE)" }
    & $blood --db "$stage\.blood\store" build editor --emit cdylib --emit-header bleed_editor.h @profileArgs -o bleed_editor.dll |
        ForEach-Object { [Console]::Error.WriteLine($_) }
    if ($LASTEXITCODE) { throw "Blood build failed ($LASTEXITCODE)" }

    # Blood sees two opaque pointers. Publish the C callback type for the first.
    $header = Join-Path $stage 'bleed_editor.h'
    $api = [IO.File]::ReadAllText($header) -replace '(?m)^extern void bd_host_set_callbacks\(.*$', '#include "bd_host_shim.h"'
    [IO.File]::WriteAllText($header, $api, [Text.UTF8Encoding]::new($false))
    Copy-Item "$native\bd_host_shim.h", "$native\bleed_editor_api.h" .
    $symbols = & $dumpbin /nologo /exports bleed_editor.dll
    if ($LASTEXITCODE) { throw 'Cannot inspect DLL exports' }
    $required = @('blood_last_trap_code') + @(Select-String -Path 'apps\editor\*.blood' -Pattern '^@export\("([^"]+)"' |
        ForEach-Object { $_.Matches[0].Groups[1].Value })
    foreach ($symbol in $required) {
        if (!($symbols -cmatch "\s$symbol\s*$")) { throw "Missing export: $symbol" }
    }
    if ($smoke) {
        & $cc -std=c11 -O2 -Wall -Wextra -I. "$native\smoke_bench.c" bleed_editor.lib -o smoke_bench.exe
        if ($LASTEXITCODE) { throw 'Cannot link smoke_bench' }
        & .\smoke_bench.exe
        if ($LASTEXITCODE) { throw "Smoke failed ($LASTEXITCODE)" }
        Move-Item smoke_bench.exe $out -Force
    }
    Move-Item bleed_editor.dll, bleed_editor.lib, bleed_editor.h, bd_host_shim.h, bleed_editor_api.h $out -Force
    [Console]::Error.WriteLine("Built $out\bleed_editor.dll")
} finally {
    Pop-Location
    Remove-Item -LiteralPath $stage -Recurse -Force
}
