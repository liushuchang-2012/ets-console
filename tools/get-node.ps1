# get-node.ps1 — download a portable Node.js (LTS) into <Dest>\node
# ASCII only, so any PowerShell 5.1 / 7.x code page can run it.
param(
    [Parameter(Mandatory = $true)][string]$Dest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Say($m) { Write-Host $m }

$arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    'ARM64' { 'win-arm64' }
    'x86'   { 'win-x86' }
    default { 'win-x64' }
}

Say "arch: $arch"
Say "querying version list ..."

$version = $null
foreach ($src in @('https://nodejs.org/dist/index.json', 'https://registry.npmmirror.com/-/binary/node/index.json')) {
    try {
        $list = Invoke-RestMethod -Uri $src -TimeoutSec 30
        $hit = $list | Where-Object {
            $_.lts -and ([int](($_.version).TrimStart('v').Split('.')[0]) -ge 18)
        } | Select-Object -First 1
        if ($hit) { $version = $hit.version; Say "index: $src -> $version"; break }
    } catch {
        Say "index failed: $src"
    }
}
if (-not $version) { throw 'cannot resolve a Node.js LTS version' }

$name = "node-$version-$arch"
$zip  = Join-Path $env:TEMP "$name.zip"
$tmp  = Join-Path $env:TEMP $name

Say "downloading $name ..."
$ok = $false
foreach ($url in @("https://nodejs.org/dist/$version/$name.zip",
                   "https://registry.npmmirror.com/-/binary/node/$version/$name.zip")) {
    try {
        Invoke-WebRequest -Uri $url -OutFile $zip -TimeoutSec 600
        Say "downloaded: $url"
        $ok = $true
        break
    } catch {
        Say "download failed: $url"
    }
}
if (-not $ok) { throw 'download failed on every mirror' }

Say "extracting ..."
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $env:TEMP -Force
Remove-Item $zip -Force -ErrorAction SilentlyContinue

$target = Join-Path $Dest 'node'
if (Test-Path $target) { Remove-Item $target -Recurse -Force }
Move-Item $tmp $target

$exe = Join-Path $target 'node.exe'
if (-not (Test-Path $exe)) { throw "node.exe missing after extract: $exe" }
Say "done: $exe"
Say ("version: " + (& $exe -v))
