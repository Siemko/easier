$ErrorActionPreference = "Stop"

$Repo = "Siemko/easier"
$InstallDir = if ($env:EASIER_INSTALL_DIR) { $env:EASIER_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "easier\bin" }
$ExePath = Join-Path $InstallDir "easier.exe"
$Asset = "easier-windows-x64.exe"
$BaseUrl = "https://github.com/$Repo/releases/latest/download"
$TmpFile = Join-Path ([System.IO.Path]::GetTempPath()) ("easier-" + [guid]::NewGuid().ToString() + ".exe")

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Write-Host "Installing easier (windows/x64) to $ExePath ..."

try {
  Invoke-WebRequest -Uri "$BaseUrl/$Asset" -OutFile $TmpFile -UseBasicParsing

  $Sums = $null
  try {
    $Sums = (Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS" -UseBasicParsing).Content
  } catch {
    Write-Warning "SHA256SUMS not found for this release; skipping checksum verification."
  }

  if ($null -ne $Sums) {
    if ($Sums -is [byte[]]) { $Sums = [System.Text.Encoding]::UTF8.GetString($Sums) }
    $Pattern = "^\s*([0-9a-fA-F]{64})\s+\*?" + [regex]::Escape($Asset) + "\s*$"
    $SumMatch = ($Sums -split "`n") | ForEach-Object { [regex]::Match($_, $Pattern) } | Where-Object { $_.Success } | Select-Object -First 1
    if (-not $SumMatch) {
      throw "No checksum for $Asset in SHA256SUMS; refusing to install."
    }
    $Expected = $SumMatch.Groups[1].Value.ToLowerInvariant()
    $Actual = (Get-FileHash -Algorithm SHA256 -Path $TmpFile).Hash.ToLowerInvariant()
    if ($Expected -ne $Actual) {
      throw "Checksum mismatch for $Asset (expected $Expected, got $Actual); refusing to install."
    }
    Write-Host "Verified SHA-256 checksum"
  }

  Move-Item -Force -Path $TmpFile -Destination $ExePath
} finally {
  if (Test-Path $TmpFile) { Remove-Item -Force $TmpFile }
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($UserPath -split ";" | Where-Object { $_ -eq $InstallDir })) {
  [Environment]::SetEnvironmentVariable("Path", "$UserPath;$InstallDir", "User")
  Write-Host "Added $InstallDir to your User PATH (restart terminal to pick it up)."
}

Write-Host ""
Write-Host "Installed easier to $ExePath"
Write-Host "Get started: create a CLI token at https://www.easier.sh, then run: easier login --token <token>"
