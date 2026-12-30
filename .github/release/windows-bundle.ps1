# Unpacks, allowlist-checks, and repacks the portable Bleed Windows x64 ZIP.
# Treats every archive entry strictly as data (never executes bundled files).
#
#   Stage:  unpacks -ZipPath into -StageDir (rejecting traversal & symlinks),
#           enforces the strict PE/script allowlist and Microsoft Authenticode
#           signatures on bundled CRT/DXC DLLs, and copies Bleed.exe and
#           cli/bleed.exe into separate subdirectories of -WorkDir (app\ and
#           cli\) so they do not collide on case-insensitive filesystems.
#   Pack:   copies signed app\Bleed.exe and cli\bleed.exe from -WorkDir back
#           into -StageDir and writes -OutZip (forward-slash entries) plus its
#           .sha256 sidecar.
#   Verify: verifies -ZipPath against its .sha256 sidecar, unpacks into
#           -StageDir, and checks the PE/script allowlist and Microsoft
#           signatures on all bundled DLLs (caller checks first-party .exe
#           files with verify-authenticode.ps1).
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidateSet('Stage', 'Pack', 'Verify')] [string]$Mode,
    [string]$ZipPath = '',
    [Parameter(Mandatory)] [string]$StageDir,
    [string]$WorkDir = '',
    [string]$OutZip = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$FirstParty = @('Bleed.exe', 'cli/bleed.exe')
$AllowedMsDlls = @(
    'dxcompiler.dll',
    'dxil.dll',
    'msvcp140.dll',
    'msvcp140_atomic_wait.dll',
    'vcruntime140.dll',
    'vcruntime140_1.dll',
    'cli/vcruntime140.dll'
)
$AllowedScripts = @('register-bleed.ps1')
$PeExts = @('.exe', '.com', '.dll', '.sys', '.ocx', '.scr', '.cpl', '.drv', '.efi', '.msi', '.msix', '.cab', '.cat')
$ScriptExts = @('.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.vbs', '.vbe', '.wsf', '.wsh', '.hta', '.lnk')

function Expand-SafeZip([string]$zip, [string]$dest) {
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    $destFull = [System.IO.Path]::GetFullPath($dest).TrimEnd('\', '/') + '\'
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($entry in $archive.Entries) {
            $raw = $entry.FullName
            if ([string]::IsNullOrEmpty($raw) -or $raw.Contains('\') -or $raw.StartsWith('/') -or $raw.Contains(':')) {
                throw "Disallowed ZIP entry path: '$raw'"
            }
            foreach ($seg in $raw.Split('/')) {
                if ($seg -eq '..' -or $seg -eq '.') { throw "Disallowed ZIP traversal entry: '$raw'" }
            }
            # Reject POSIX symlink entries (S_IFLNK = 0120000 in upper 16 bits of ExternalAttributes).
            $unixMode = ($entry.ExternalAttributes -shr 16) -band 0xF000
            if ($unixMode -eq 0xA000) { throw "Disallowed symlink ZIP entry: '$raw'" }
            $target = [System.IO.Path]::GetFullPath((Join-Path $destFull $raw.Replace('/', '\')))
            if (-not $target.StartsWith($destFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "ZIP entry escapes destination: '$raw'"
            }
            if ($raw.EndsWith('/')) {
                New-Item -ItemType Directory -Force -Path $target | Out-Null
            } else {
                New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
            }
        }
    } finally {
        $archive.Dispose()
    }
}

function Assert-BundleAllowlist([string]$dir) {
    $dirFull = [System.IO.Path]::GetFullPath($dir).TrimEnd('\', '/') + '\'
    foreach ($item in (Get-ChildItem -LiteralPath $dir -Recurse -Force)) {
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Disallowed reparse point in Windows bundle: $($item.FullName)"
        }
        if ($item.PSIsContainer) { continue }
        $rel = $item.FullName.Substring($dirFull.Length).Replace('\', '/')
        $ext = $item.Extension.ToLowerInvariant()
        $isMz = $false
        if ($item.Length -ge 2) {
            $fs = [System.IO.File]::OpenRead($item.FullName)
            try {
                $b0 = $fs.ReadByte()
                $b1 = $fs.ReadByte()
                $isMz = ($b0 -eq 0x4D -and $b1 -eq 0x5A)
            } finally {
                $fs.Dispose()
            }
        }
        if ($isMz -or ($ext -in $PeExts)) {
            if (($rel -cnotin $FirstParty) -and ($rel -cnotin $AllowedMsDlls)) {
                throw "Disallowed PE or executable file in Windows bundle: $rel"
            }
        }
        if ($ext -in $ScriptExts -and ($rel -cnotin $AllowedScripts)) {
            throw "Disallowed script file in Windows bundle: $rel"
        }
    }
    foreach ($rel in $FirstParty) {
        $p = Join-Path $dir $rel.Replace('/', '\')
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
            throw "Missing required first-party executable: $rel"
        }
    }
    foreach ($rel in $AllowedMsDlls) {
        $p = Join-Path $dir $rel.Replace('/', '\')
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
            throw "Missing expected bundled DLL: $rel"
        }
        $sig = Get-AuthenticodeSignature -LiteralPath $p
        if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation\b') {
            throw "Bundled $rel lacks a valid Microsoft Authenticode signature: $($sig.Status) ($($sig.SignerCertificate.Subject))"
        }
        Write-Output "ok - bundled $rel signed by $($sig.SignerCertificate.Subject)"
    }
}

if ($Mode -eq 'Stage') {
    if (-not $ZipPath -or -not $WorkDir) { throw 'Stage requires -ZipPath and -WorkDir.' }
    Expand-SafeZip $ZipPath $StageDir
    Assert-BundleAllowlist $StageDir
    if (Test-Path -LiteralPath $WorkDir) { Remove-Item -LiteralPath $WorkDir -Recurse -Force }
    $appWork = Join-Path $WorkDir 'app'
    $cliWork = Join-Path $WorkDir 'cli'
    New-Item -ItemType Directory -Force -Path $appWork, $cliWork | Out-Null
    Copy-Item -LiteralPath (Join-Path $StageDir 'Bleed.exe') -Destination (Join-Path $appWork 'Bleed.exe')
    Copy-Item -LiteralPath (Join-Path $StageDir 'cli\bleed.exe') -Destination (Join-Path $cliWork 'bleed.exe')
    $staged = @(Get-ChildItem -LiteralPath $WorkDir -Recurse -File -Force)
    if ($staged.Count -ne 2) { throw "Expected exactly 2 staged executables, got $($staged.Count)." }
    Write-Output "Staged app\Bleed.exe and cli\bleed.exe for signing."
} elseif ($Mode -eq 'Pack') {
    if (-not $WorkDir -or -not $OutZip) { throw 'Pack requires -WorkDir and -OutZip.' }
    Copy-Item -LiteralPath (Join-Path $WorkDir 'app\Bleed.exe') -Destination (Join-Path $StageDir 'Bleed.exe') -Force
    Copy-Item -LiteralPath (Join-Path $WorkDir 'cli\bleed.exe') -Destination (Join-Path $StageDir 'cli\bleed.exe') -Force
    $outDir = Split-Path -Parent ([System.IO.Path]::GetFullPath($OutZip))
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    if (Test-Path -LiteralPath $OutZip) { Remove-Item -LiteralPath $OutZip -Force }
    $prefix = [System.IO.Path]::GetFullPath($StageDir).TrimEnd('\', '/') + '\'
    $archive = [System.IO.Compression.ZipFile]::Open($OutZip, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($item in (Get-ChildItem -LiteralPath $StageDir -Recurse -File | Sort-Object FullName)) {
            $entry = $item.FullName.Substring($prefix.Length).Replace('\', '/')
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $item.FullName, $entry, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally {
        $archive.Dispose()
    }
    $hash = (Get-FileHash -LiteralPath $OutZip -Algorithm SHA256).Hash.ToLowerInvariant()
    $leaf = Split-Path -Leaf $OutZip
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText("$OutZip.sha256", "$hash  $leaf`n", $utf8)
    Write-Output "Packed $OutZip ($hash)."
} else {
    if (-not $ZipPath) { throw 'Verify requires -ZipPath.' }
    $sidecar = "$ZipPath.sha256"
    $leaf = Split-Path -Leaf $ZipPath
    $line = [System.IO.File]::ReadAllText($sidecar)
    $hash = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($line -cne "$hash  $leaf`n") { throw "Checksum sidecar mismatch for $leaf." }
    Write-Output "ok - $leaf ($hash)"
    Expand-SafeZip $ZipPath $StageDir
    Assert-BundleAllowlist $StageDir
}
