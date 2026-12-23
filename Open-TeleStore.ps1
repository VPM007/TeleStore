<#
.SYNOPSIS
  Opens TeleStore in a sleek chromeless app window (Edge/Chrome) with zero Electron RAM overhead.
#>
$ErrorActionPreference = 'SilentlyContinue'
$appData = if ($env:TELESTORE_DATA_DIR) { $env:TELESTORE_DATA_DIR } else { Join-Path $env:APPDATA 'TeleStore\data' }
$runtimeFile = Join-Path $appData 'runtime.json'

# Start daemon silently if not running yet
if (-not (Test-Path $runtimeFile)) {
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$(Join-Path $PSScriptRoot 'Start-TeleStore.vbs')`""
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-Path $runtimeFile) { break }
  }
}

$rt = Get-Content $runtimeFile -Raw | ConvertFrom-Json
$url = $rt.launchUrl
if (-not $url) {
  Write-Host 'TeleStore daemon is not running yet. Run Start-TeleStore.vbs first.'
  exit 1
}

# Verify daemon responds; if stale runtime.json, restart silently
try {
  $null = Invoke-RestMethod -Uri "http://127.0.0.1:$($rt.port)/api/health" -TimeoutSec 2
} catch {
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$(Join-Path $PSScriptRoot 'Start-TeleStore.vbs')`""
  Start-Sleep -Seconds 2
  $rt = Get-Content $runtimeFile -Raw | ConvertFrom-Json
  $url = $rt.launchUrl
}

# Prefer Edge or Chrome --app mode for a clean native-like window
$candidates = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "${env:ProgramFiles}\Microsoft\Edge\Application\msedge.exe",
  "${env:ProgramFiles}\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe"
)
$browser = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($browser) {
  Start-Process -FilePath $browser -ArgumentList "--app=$url"
} else {
  Start-Process $url
}
