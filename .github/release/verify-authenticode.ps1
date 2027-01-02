# Checks the Authenticode signatures and RFC 3161 timestamps applied by Azure
# Artifact Signing to every matching executable in the given folders.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string[]]$Folders,
    [string[]]$Extensions = @('.exe'),
    [string]$ExpectedPublisher = 'Anomaly Innovations, Inc https://anoma.ly/'
)
$ErrorActionPreference = 'Stop'

$Extensions = @($Extensions | ForEach-Object { if ($_ -like '.*') { $_ } else { ".$_" } })
$files = @($Folders | ForEach-Object { Get-ChildItem -LiteralPath $_ -File | Where-Object Extension -in $Extensions })
if ($files.Count -eq 0) { throw "No $(($Extensions -join ', ')) files in $($Folders -join ', ')." }
foreach ($file in $files) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
    if ($signature.Status -ne 'Valid') {
        throw "$($file.FullName) is not validly signed: $($signature.Status) $($signature.StatusMessage)"
    }
    if (-not $signature.SignerCertificate) { throw "$($file.FullName) has no signer certificate." }
    $publisher = $signature.SignerCertificate.GetNameInfo('SimpleName', $false)
    if ($publisher -cne $ExpectedPublisher) {
        throw "$($file.FullName) is signed by '$publisher', expected '$ExpectedPublisher'."
    }
    # Artifact Signing certificates are short-lived; only the RFC 3161 timestamp
    # keeps the signature valid after the leaf certificate expires.
    if (-not $signature.TimeStamperCertificate) { throw "$($file.FullName) has no RFC 3161 timestamp." }
    Write-Output "ok - $($file.FullName) signed by $($signature.SignerCertificate.Subject)"
}
