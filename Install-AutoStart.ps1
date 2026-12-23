<#
.SYNOPSIS
  Enables or disables silent background auto-start for TeleStore on Windows login.
.EXAMPLE
  .\Install-AutoStart.ps1
  .\Install-AutoStart.ps1 -Uninstall
#>
param([switch]$Uninstall)

$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$vbsPath = Join-Path $PSScriptRoot 'Start-TeleStore.vbs'

if ($Uninstall) {
  Remove-ItemProperty -Path $regPath -Name 'TeleStore' -ErrorAction SilentlyContinue
  Write-Host 'TeleStore auto-start removed.'
} else {
  if (-not (Test-Path $vbsPath)) {
    Write-Error "Missing launcher: $vbsPath"
    exit 1
  }
  $cmd = "wscript.exe `"$vbsPath`""
  Set-ItemProperty -Path $regPath -Name 'TeleStore' -Value $cmd
  Write-Host "TeleStore auto-start enabled: $cmd"
}
