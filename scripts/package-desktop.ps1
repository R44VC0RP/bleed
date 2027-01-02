#requires -Version 5.1
# Package the editor and CLI as a portable x64 ZIP. No installer or registration runs.
[CmdletBinding()]
param(
    [Alias('-skip-build')][switch]$SkipBuild,
    [string]$OutDir = '',
    [string]$CrtDir = '',
    [string]$DxcDir = '',
    [string]$DistDir = ''
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess) { throw 'Expected 64-bit Windows' }
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\desktop'
$meta = Join-Path $root 'apps\desktop\packaging'
if (!$OutDir) { $OutDir = $bin }
if (!$SkipBuild) { & (Join-Path $PSScriptRoot 'build-desktop.ps1') -Release -WithCli }

# Use redistributable files from the x64 C++ toolchain and SDK only.
if (!$CrtDir -and $env:VCToolsRedistDir) {
    $CrtDir = Get-ChildItem "$env:VCToolsRedistDir\x64\Microsoft.VC*.CRT" -Directory |
        Select-Object -First 1 -ExpandProperty FullName
}
if (!$CrtDir) {
    $vswhere = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft*\Installer\vswhere.exe" |
        Select-Object -First 1 -ExpandProperty FullName
    if ($vswhere) {
        $CrtDir = & $vswhere -products '*' -find 'VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT\vcruntime140.dll' |
            Sort-Object { [version]($_.Split('\')[-4]) } -Descending | Select-Object -First 1 | Split-Path -Parent
    }
}
if (!$CrtDir) { throw 'Specify -CrtDir with the x64 Microsoft.VC*.CRT redistributable directory.' }
# Use the pinned, SHA-256-verified DXC pair staged by fetch-desktop-deps.ps1 rather
# than Windows Kits\10\Redist\D3D\x64 (which can retain an older 101.6.x dxil.dll
# beside a newer 1.8.x dxcompiler.dll and fail SM 6.7+ compilation on Windows 11).
if (!$DxcDir) {
    $DxcDir = Join-Path $root 'apps\desktop\bleed\third_party\dxc'
}
$dxcPath = Join-Path $DxcDir 'dxcompiler.dll'
$dxilPath = Join-Path $DxcDir 'dxil.dll'
if (!(Test-Path -LiteralPath $dxcPath -PathType Leaf) -or !(Test-Path -LiteralPath $dxilPath -PathType Leaf)) {
    throw "Missing dxcompiler.dll or dxil.dll in '$DxcDir'. Run scripts\fetch-desktop-deps.ps1 or pass -DxcDir."
}
$DxcDir = (Resolve-Path -LiteralPath $DxcDir).Path

# Verify IDxcVersionInfo in a child process so neither DLL stays locked in this shell.
# FileVersion is intentionally NOT used because older dxil.dll reports major 101 (e.g. 101.6.2112.13).
$dxcProbe = @'
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public static class BleedDxcVer {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
    static extern IntPtr GetProcAddress(IntPtr mod, string name);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int CreateFn(ref Guid clsid, ref Guid iid, out IntPtr obj);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int QiFn(IntPtr self, ref Guid iid, out IntPtr obj);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate uint RelFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetVerFn(IntPtr self, out uint major, out uint minor);
    static T Slot<T>(IntPtr obj, int idx) where T : class {
        IntPtr vt = Marshal.ReadIntPtr(obj);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vt, idx * IntPtr.Size), typeof(T));
    }
    public static string Query(string path, string clsidStr) {
        // LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR (0x100) | LOAD_LIBRARY_SEARCH_SYSTEM32 (0x800)
        IntPtr mod = LoadLibraryExW(path, IntPtr.Zero, 0x900u);
        if (mod == IntPtr.Zero) throw new InvalidOperationException("LoadLibraryExW failed for " + path + ": " + Marshal.GetLastWin32Error());
        IntPtr proc = GetProcAddress(mod, "DxcCreateInstance");
        if (proc == IntPtr.Zero) throw new InvalidOperationException("DxcCreateInstance missing in " + path);
        var create = (CreateFn)Marshal.GetDelegateForFunctionPointer(proc, typeof(CreateFn));
        Guid clsid = new Guid(clsidStr);
        Guid iidUnk = new Guid("00000000-0000-0000-c000-000000000046");
        Guid iidVer = new Guid("b04f5b50-2059-4f12-a8ff-a1e0cde1cc7e");
        IntPtr unk;
        int hr = create(ref clsid, ref iidUnk, out unk);
        if (hr < 0 || unk == IntPtr.Zero) throw new InvalidOperationException("DxcCreateInstance failed: 0x" + hr.ToString("X8"));
        IntPtr ver;
        try {
            hr = Slot<QiFn>(unk, 0)(unk, ref iidVer, out ver);
            if (hr < 0 || ver == IntPtr.Zero) throw new InvalidOperationException("IDxcVersionInfo QI failed: 0x" + hr.ToString("X8"));
        } finally {
            Slot<RelFn>(unk, 2)(unk);
        }
        try {
            uint maj, min;
            hr = Slot<GetVerFn>(ver, 3)(ver, out maj, out min);
            if (hr < 0) throw new InvalidOperationException("GetVersion failed: 0x" + hr.ToString("X8"));
            return maj + "." + min;
        } finally {
            Slot<RelFn>(ver, 2)(ver);
        }
    }
}
"@
$d = $env:BLEED_DXC_CHECK_DIR
$v = [BleedDxcVer]::Query((Join-Path $d 'dxil.dll'), '8ca3e215-f728-4cf3-8cdd-88af917587a1')
$c = [BleedDxcVer]::Query((Join-Path $d 'dxcompiler.dll'), '73e22d93-e6ce-47f3-b5bf-f0664f39c1b0')
Write-Output "$c $v"
'@
$prevDxcEnv = $env:BLEED_DXC_CHECK_DIR
$env:BLEED_DXC_CHECK_DIR = $DxcDir
try {
    $psExe = (Get-Process -Id $PID).Path
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($dxcProbe))
    $verOut = (& $psExe -NoProfile -NonInteractive -EncodedCommand $enc | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $verOut -notmatch '^(\d+)\.(\d+)\s+(\d+)\.(\d+)$') {
        throw "Failed to inspect IDxcVersionInfo in '$DxcDir': $verOut"
    }
    $cMaj = [uint64]$Matches[1]; $cMin = [uint64]$Matches[2]
    $vMaj = [uint64]$Matches[3]; $vMin = [uint64]$Matches[4]
} finally {
    $env:BLEED_DXC_CHECK_DIR = $prevDxcEnv
}
$cKey = ($cMaj -shl 32) -bor $cMin
$vKey = ($vMaj -shl 32) -bor $vMin
# Pinned Dawn v20261208.191541 (without Agility SDK) targets up to Shader Model 6.9 (DXC/DXIL 1.9).
$minKey = ([uint64]1 -shl 32) -bor [uint64]9
if ($vKey -lt $cKey) {
    throw "Mismatched DXC pair in '$DxcDir': dxil.dll validator $vMaj.$vMin is older than dxcompiler.dll $cMaj.$cMin."
}
if ($cKey -lt $minKey) {
    throw "DXC pair in '$DxcDir' is too old: dxcompiler.dll $cMaj.$cMin (need >= 1.9 for Shader Model 6.9)."
}
$cFv = (Get-Item -LiteralPath $dxcPath).VersionInfo.FileVersion
$vFv = (Get-Item -LiteralPath $dxilPath).VersionInfo.FileVersion
Write-Host "dxc verified: dxcompiler.dll $cMaj.$cMin ($cFv), dxil.dll $vMaj.$vMin ($vFv)"

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$work = Join-Path $OutDir ('.bleed-package-' + [Guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'Bleed'
$cli = Join-Path $stage 'cli'
New-Item -ItemType Directory -Path $cli -Force | Out-Null
try {
    Copy-Item -LiteralPath (Join-Path $bin 'Bleed.exe') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $bin 'cli\bleed.exe') -Destination $cli
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE'), (Join-Path $root 'THIRD-PARTY-NOTICES.md'), (Join-Path $meta 'windows\register-bleed.ps1') -Destination $stage
    foreach ($rel in Get-Content -LiteralPath (Join-Path $meta 'public-assets.txt')) {
        $dest = Join-Path $stage "public\$rel"
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        Copy-Item -LiteralPath (Join-Path $root "web\public\$rel") -Destination $dest
    }
    # Stage slim web dist/ into cli\dist when supplied (or already built in dist\).
    # Note: Windows browser-mode rendering remains unavailable until spawn_io inherits CRT fds 3/4.
    $distSrc = if ($DistDir) { $DistDir } else { Join-Path $root 'dist' }
    $hasDist = (Test-Path -LiteralPath (Join-Path $distSrc 'app.html')) -and (Test-Path -LiteralPath (Join-Path $distSrc 'editor.wasm'))
    if ($DistDir -and !$hasDist) { throw "Missing app.html or editor.wasm in -DistDir '$DistDir'" }
    if ($hasDist) {
        $cliDist = Join-Path $cli 'dist'
        foreach ($sub in 'css','host','wasm','fonts') { New-Item -ItemType Directory -Force -Path (Join-Path $cliDist $sub) | Out-Null }
        $reqDist = @(
            'css\tokens.css', 'css\app.css', 'css\photo.css', 'css\vector.css', 'css\develop.css', 'css\library.css', 'host\bd-boot.js',
            'wasm\manifest.json', 'wasm\photo-worker.wasm', 'wasm\raw.wasm',
            'wasm\codecs.wasm', 'wasm\catalog.wasm', 'wasm\vector-worker.wasm', 'wasm\ml.wasm'
        )
        foreach ($req in $reqDist) {
            $rp = Join-Path $distSrc $req
            if (!(Test-Path -LiteralPath $rp -PathType Leaf)) { throw "Missing required dist asset '$rp'" }
        }
        Copy-Item -LiteralPath (Join-Path $distSrc 'app.html'), (Join-Path $distSrc 'editor.wasm') -Destination $cliDist
        Get-ChildItem -LiteralPath (Join-Path $distSrc 'css') -Filter '*.css' -File |
            Where-Object { $_.Name -ne 'landing.css' } |
            ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $cliDist 'css') }
        Get-ChildItem -LiteralPath (Join-Path $distSrc 'host') -Filter '*.js' -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $cliDist 'host') }
        Get-ChildItem -LiteralPath (Join-Path $distSrc 'wasm') -Filter '*.wasm' -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $cliDist 'wasm') }
        Copy-Item -LiteralPath (Join-Path $distSrc 'wasm\manifest.json') -Destination (Join-Path $cliDist 'wasm')
        $mlJs = Join-Path $distSrc 'js\bd-ml.js'
        if (Test-Path -LiteralPath $mlJs) { New-Item -ItemType Directory -Force -Path (Join-Path $cliDist 'js') | Out-Null; Copy-Item -LiteralPath $mlJs -Destination (Join-Path $cliDist 'js') }
        foreach ($wf in 'InterVariable.woff2','InterVariable-Italic.woff2') {
            $wp = Join-Path $distSrc "fonts\$wf"
            if (Test-Path -LiteralPath $wp) { Copy-Item -LiteralPath $wp -Destination (Join-Path $cliDist 'fonts') }
        }
    }
    foreach ($dll in 'vcruntime140.dll','vcruntime140_1.dll','msvcp140.dll','msvcp140_atomic_wait.dll') {
        Copy-Item -LiteralPath (Join-Path $CrtDir $dll) -Destination $stage
    }
    Copy-Item -LiteralPath (Join-Path $CrtDir 'vcruntime140.dll') -Destination $cli
    foreach ($dll in 'dxcompiler.dll','dxil.dll') {
        Copy-Item -LiteralPath (Join-Path $DxcDir $dll) -Destination $stage
    }
    foreach ($lic in 'LICENSE-LLVM.txt','LICENSE-MS.txt') {
        $lp = Join-Path $DxcDir $lic
        if (Test-Path -LiteralPath $lp -PathType Leaf) {
            $licDir = Join-Path $stage 'licenses'
            New-Item -ItemType Directory -Force -Path $licDir | Out-Null
            Copy-Item -LiteralPath $lp -Destination (Join-Path $licDir "DXC-$lic")
        }
    }

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $name = 'Bleed-windows-x86_64.zip'
    $zip = Join-Path $work $name
    # Write forward-slash entry names (PowerShell 5.1 CreateFromDirectory emits backslashes).
    $prefix = $stage.TrimEnd('\', '/') + '\'
    $archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($item in Get-ChildItem -LiteralPath $stage -Recurse -File) {
            $entry = $item.FullName.Substring($prefix.Length).Replace('\', '/')
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $item.FullName, $entry, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally {
        $archive.Dispose()
    }
    Move-Item -LiteralPath $zip -Destination (Join-Path $OutDir $name) -Force
    Write-Host "packaged $OutDir\$name"
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
