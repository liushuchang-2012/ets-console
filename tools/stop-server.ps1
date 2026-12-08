# stop-server.ps1 — kill this workbench (node server.js) and whoever still listens on the port.
# ASCII only.
param(
    [int]$Port = 8901
)

$ErrorActionPreference = 'SilentlyContinue'

$killed = 0

# 1) node.exe running server.js
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and ($_.CommandLine -match 'server\.js') }
foreach ($p in $procs) {
    try {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
        Write-Host ("killed node pid " + $p.ProcessId)
        $killed++
    } catch {
        Write-Host ("cannot kill pid " + $p.ProcessId)
    }
}

# 2) whoever still owns the listening socket
try {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
    foreach ($c in $conns) {
        $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -ne 'node') {
            Write-Host ("port $Port is held by " + $proc.ProcessName + " (pid " + $proc.Id + "), not touched")
        }
    }
} catch { }

# 3) report
$alive = $false
try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$Port/api/ping") -TimeoutSec 2
    if ($r.Content -match 'ets-workbench') { $alive = $true }
} catch { }

if ($alive) {
    Write-Host "still answering on /api/ping"
    exit 1
}
Write-Host ("stopped, killed=" + $killed)
exit 0
