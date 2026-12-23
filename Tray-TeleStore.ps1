<#
.SYNOPSIS
  Ultra-lightweight native Windows System Tray icon for TeleStore.
  Keeps TeleStore accessible in the background even when the UI window is closed.
#>
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$appDir = $PSScriptRoot
$appData = if ($env:TELESTORE_DATA_DIR) { $env:TELESTORE_DATA_DIR } else { Join-Path $env:APPDATA 'TeleStore\data' }
$runtimeFile = Join-Path $appData 'runtime.json'

# Single-instance mutex for tray icon
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\TeleStoreTrayMutex', [ref]$created)
if (-not $created) { exit 0 }

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = 'TeleStore — Telegram Cloud Drive (Running)'
$tray.Visible = $true

function Open-UI {
  Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $appDir 'Open-TeleStore.ps1')`""
}

function Stop-Daemon {
  if (Test-Path $runtimeFile) {
    try {
      $rt = Get-Content $runtimeFile -Raw | ConvertFrom-Json
      if ($rt.pid) { Stop-Process -Id $rt.pid -Force -ErrorAction SilentlyContinue }
    } catch {}
    Remove-Item $runtimeFile -Force -ErrorAction SilentlyContinue
  }
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemOpen = $menu.Items.Add('Open TeleStore')
$itemOpen.Add_Click({ Open-UI })

$itemRestart = $menu.Items.Add('Restart Background Engine')
$itemRestart.Add_Click({
  Stop-Daemon
  Start-Sleep -Milliseconds 500
  Start-Process -FilePath 'node' -ArgumentList "`"$(Join-Path $appDir 'server.js')`"" -WorkingDirectory $appDir -WindowStyle Hidden
})

$null = $menu.Items.Add('-')

$itemQuit = $menu.Items.Add('Quit TeleStore Completely')
$itemQuit.Add_Click({
  $tray.Visible = $false
  $tray.Dispose()
  Stop-Daemon
  $mutex.ReleaseMutex()
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Open-UI })

[System.Windows.Forms.Application]::Run()
