# Valu Dash for Windows - build (and sign) the installer on this PC.
# Normally run through build.bat, which signs: connect SimplySign Desktop first.
#   .\build.bat                                              signed
#   powershell -ExecutionPolicy Bypass -File .\build-win.ps1  unsigned test build
# Makes  dist\Valu-Dash-Setup-<version>.exe   (installer)
#   and  dist\Valu-Dash-<version>-portable.exe  (runs without installing)
param([switch]$Sign)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js is not installed - installing Node.js LTS with winget...' -ForegroundColor Yellow
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  $env:Path = [System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path','User')
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js was installed but this window can''t see it yet. Close PowerShell, open a new one and run this again.' }
}
Write-Host ('Node ' + (node -v))

# Build in its own folder so the hub's server packages never end up in the app
$stage = Join-Path $root 'desktop-build'
if (Test-Path $stage) { Get-ChildItem $stage -Exclude node_modules | Remove-Item -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage, "$stage\build" | Out-Null
Copy-Item "$root\desktop\package.json", "$root\desktop\sign.js" $stage -Force
Copy-Item "$root\electron" $stage -Recurse -Force
Copy-Item "$root\public" $stage -Recurse -Force
Copy-Item "$root\build\icon-app.png" "$stage\build\icon.png" -Force
Copy-Item "$root\build\icon.ico" "$stage\build\icon.ico" -Force
Copy-Item "$root\build\tray-app.png" "$stage\build\tray.png" -Force
Copy-Item "$root\build\tray16-app.png" "$stage\build\tray16.png" -Force

Set-Location $stage
Write-Host 'Installing build tools (first time takes a few minutes)...'
npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm install failed - see the lines above.' }

if ($Sign) { $env:VALU_SIGN = '1'; Write-Host 'Signing with your Certum certificate (SimplySign must be connected)...' -ForegroundColor Cyan }
else { $env:VALU_SIGN = ''; Write-Host 'Unsigned test build (use build.bat to sign).' -ForegroundColor Yellow }
Write-Host 'Building the Windows app...'
npx electron-builder --win --x64 --publish never
if ($LASTEXITCODE -ne 0) { throw 'The build failed - see the lines above.' }

$out = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $out | Out-Null
Get-ChildItem "$stage\dist\*.exe" | Copy-Item -Destination $out -Force
if ($Sign) {
  $st = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe'
  if (-not (Test-Path $st)) { $st = 'signtool.exe' }
  Get-ChildItem "$out\*.exe" | ForEach-Object { & $st verify /pa $_.FullName | Out-Null; if ($LASTEXITCODE -eq 0) { Write-Host ('  signed OK  ' + $_.Name) -ForegroundColor Green } else { Write-Host ('  NOT signed ' + $_.Name) -ForegroundColor Red } }
}
Set-Location $root
Write-Host ''
Write-Host 'Done. Your Windows app is in:' -ForegroundColor Green
Get-ChildItem "$out\*.exe" | ForEach-Object { Write-Host ('  ' + $_.FullName) }
Start-Process explorer.exe $out
