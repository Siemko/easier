$ErrorActionPreference = "Stop"

$Repo = "Siemko/easier"
$InstallDir = if ($env:EASIER_INSTALL_DIR) { $env:EASIER_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "easier\bin" }
$ExePath = Join-Path $InstallDir "easier.exe"
$Url = "https://github.com/$Repo/releases/latest/download/easier-windows-x64.exe"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Write-Host "Installing easier (windows/x64) to $ExePath ..."
Invoke-WebRequest -Uri $Url -OutFile $ExePath

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($UserPath -split ";" | Where-Object { $_ -eq $InstallDir })) {
  [Environment]::SetEnvironmentVariable("Path", "$UserPath;$InstallDir", "User")
  Write-Host "Added $InstallDir to your User PATH (restart terminal to pick it up)."
}

Write-Host ""
Write-Host "Installed easier to $ExePath"
Write-Host "Get started: easier login --email you@company.com"
