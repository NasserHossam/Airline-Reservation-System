# Starts MySQL (if it is not running), the API and the website, then opens the site.
#   .\start.ps1              or double-click start.bat
#   .\start.ps1 -NoBrowser   don't open the browser
#
# If MySQL is not installed as a Windows service, put the command that starts it in a file
# called start-mysql.local.ps1 next to this script (it is ignored by git).
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

function Test-Port($port) {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('127.0.0.1', $port); return $true } catch { return $false } finally { $client.Close() }
}

function Wait-Port($port, $name) {
    for ($i = 0; $i -lt 60; $i++) {
        if (Test-Port $port) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "$name did not start on port $port."
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is not installed (or not on the PATH).' }
if (-not (Test-Path "$root\Backend\.env")) { throw 'Backend\.env is missing. Copy Backend\.env.example and fill it in.' }
if (-not (Test-Path "$root\Backend\node_modules")) { throw 'Run "npm install" in the Backend folder first.' }

# 1. MySQL
if (Test-Port 3306) {
    Write-Host 'MySQL    already running'
} else {
    $local = "$root\start-mysql.local.ps1"
    if (Test-Path $local) {
        & $local
    } else {
        $service = Get-Service -Name 'MySQL*', 'MariaDB*' -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $service) { throw 'MySQL is not running and no MySQL service was found. See start-mysql.local.ps1 at the top of this script.' }
        Start-Service $service.Name
    }
    Wait-Port 3306 'MySQL'
    Write-Host 'MySQL    started'
}

# 2. API and website, each in its own minimised window (close the window to stop it)
if (Test-Port 3000) {
    Write-Host 'API      already running'
} else {
    $api = Start-Process node -ArgumentList 'server.js' -WorkingDirectory "$root\Backend" -WindowStyle Minimized -PassThru
    Wait-Port 3000 'The API'
    Write-Host "API      started (process $($api.Id))"
}
if (Test-Port 5500) {
    Write-Host 'Website  already running'
} else {
    $web = Start-Process node -ArgumentList 'dev-server.js' -WorkingDirectory $root -WindowStyle Minimized -PassThru
    Wait-Port 5500 'The website'
    Write-Host "Website  started (process $($web.Id))"
}

Write-Host 'Open http://127.0.0.1:5500'
if (-not $NoBrowser) { Start-Process 'http://127.0.0.1:5500' }
