$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$distDir = Join-Path $root 'dist'
$stageDir = Join-Path $env:TEMP ('ts-stage-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
$payloadZip = Join-Path $distDir 'payload.zip'
$outExe = if ($env:TELESTORE_OUT_EXE) { Join-Path $distDir $env:TELESTORE_OUT_EXE } else { Join-Path $distDir 'TeleStore.exe' }

Write-Host '[1/4] Staging application files...'
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

# Use robocopy for fast copying of directories
robocopy (Join-Path $root 'src') (Join-Path $stageDir 'src') /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
robocopy (Join-Path $root 'public') (Join-Path $stageDir 'public') /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
robocopy (Join-Path $root 'vendor') (Join-Path $stageDir 'vendor') /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
robocopy (Join-Path $root 'node_modules') (Join-Path $stageDir 'node_modules') /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
Copy-Item (Join-Path $root 'server.js') -Destination $stageDir
Copy-Item (Join-Path $root 'package.json') -Destination $stageDir
Copy-Item (Get-Command node).Source -Destination (Join-Path $stageDir 'node.exe')

Write-Host '[2/4] Creating payload.zip (native tar)...'
if (Test-Path $payloadZip) { Remove-Item -Force $payloadZip }
$tarExe = Get-Command tar.exe -ErrorAction SilentlyContinue
if ($tarExe) {
  Push-Location $stageDir
  try {
    & tar.exe -a -cf $payloadZip .
    if ($LASTEXITCODE -ne 0) { throw "tar.exe failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
} else {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::CreateFromDirectory($stageDir, $payloadZip, [System.IO.Compression.CompressionLevel]::Fastest, $false)
}

Write-Host '[3/4] Compiling standalone dist\TeleStore.exe...'
$csc = "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }

$csFile = Join-Path $PSScriptRoot 'TeleStoreLauncher.cs'
$pngFile = Join-Path $root 'public\icon.png'
$icoFile = Join-Path $root 'public\icon.ico'
if ((Test-Path $pngFile) -and -not (Test-Path $icoFile)) {
  $pngBytes = [System.IO.File]::ReadAllBytes($pngFile)
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]1)
  $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0)
  $bw.Write([uint16]1); $bw.Write([uint16]32)
  $bw.Write([uint32]$pngBytes.Length); $bw.Write([uint32]22)
  $bw.Write($pngBytes)
  [System.IO.File]::WriteAllBytes($icoFile, $ms.ToArray())
  $bw.Dispose(); $ms.Dispose()
  Write-Host 'Generated public\icon.ico from icon.png'
}
$icoArg = if (Test-Path $icoFile) { "/win32icon:$icoFile" } else { "" }
& $csc /nologo /target:winexe /optimize+ `
  $icoArg `
  "/out:$outExe" `
  "/resource:$payloadZip,payload.zip" `
  /r:System.dll `
  /r:System.Drawing.dll `
  /r:System.Windows.Forms.dll `
  /r:System.IO.Compression.dll `
  /r:System.IO.Compression.FileSystem.dll `
  "$csFile"

if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE" }

Write-Host '[4/4] Cleaning up...'
Remove-Item -Force $payloadZip -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force $stageDir -ErrorAction SilentlyContinue

$sizeMB = [Math]::Round((Get-Item $outExe).Length / 1MB, 1)
Write-Host "SUCCESS: Built $outExe ($sizeMB MB)"
