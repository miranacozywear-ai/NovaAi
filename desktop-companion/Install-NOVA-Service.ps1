# NOVA AI — One-Time Windows Background Auto-Start Service & Desktop App Installer
# Adapted from OpenUltron `ultron/launcher.py` & `Start Ultron.cmd` (Apache License 2.0).
# Installs:
#   1. Silent Windows Startup auto-launch (zero terminal window on boot!) for:
#      - Ollama Local AI (127.0.0.1:11434)
#      - NOVA Desktop Companion (127.0.0.1:47821)
#      - NOVA Local Full-Stack Web + API Server (127.0.0.1:3000)
#   2. Desktop & Start Menu "NOVA AI" standalone app shortcut (Chrome --app=http://127.0.0.1:3000)

param(
  [switch]$Uninstall,
  [string]$NovaUrl = 'http://127.0.0.1:3000'
)

$ErrorActionPreference = 'Stop'
$companionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$startupDir = [Environment]::GetFolderPath('Startup')
$desktopDir = [Environment]::GetFolderPath('Desktop')
$programsDir = [Environment]::GetFolderPath('Programs')
$vbsPath = Join-Path $startupDir 'NOVA-Desktop-Companion.vbs'
$desktopLnk = Join-Path $desktopDir 'NOVA AI.lnk'
$startMenuLnk = Join-Path $programsDir 'NOVA AI.lnk'
$appCmdPath = Join-Path $companionDir 'Start-NOVA-App.cmd'
$localPs1 = Join-Path $companionDir 'Start-NOVA-Local.ps1'

if ($Uninstall) {
  foreach ($p in @($vbsPath, $desktopLnk, $startMenuLnk)) {
    if (Test-Path $p) { Remove-Item -Force $p; Write-Host "[OK] Dihapus: $p" }
  }
  Write-Host "[OK] Auto-start NOVA AI & shortcut telah dihapus."
  exit 0
}

$null = Get-Command node -ErrorAction Stop

# 1. Silent VBS auto-start runner (starts Ollama + Desktop Companion + Local Web/API Server hidden at Windows login)
$vbs = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$companionDir"
On Error Resume Next
WshShell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$localPs1"" -NoBrowser", 0, False
"@
Set-Content -Path $vbsPath -Value $vbs -Encoding ASCII
Write-Host "[OK] Background Service Auto-Start terpasang (Ollama + Companion + Web/API Lokal): $vbsPath"

# 2. Desktop & Start Menu shortcuts (Chrome App Window Mode -> zero terminal, ringan untuk i5-6300U)
$shell = New-Object -ComObject WScript.Shell
$chromeExe = @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
foreach ($lnkPath in @($desktopLnk, $startMenuLnk)) {
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $appCmdPath
  $sc.Arguments = $NovaUrl
  $sc.WorkingDirectory = $companionDir
  $sc.WindowStyle = 7
  $sc.Description = 'NOVA AI — Local-First Personal Autonomous Agent (http://127.0.0.1:3000)'
  if ($chromeExe) { $sc.IconLocation = "$chromeExe,0" }
  $sc.Save()
  Write-Host "[OK] Shortcut dibuat: $lnkPath"
}

Write-Host ""
Write-Host "Instalasi Local-First selesai!"
Write-Host "  - Alamat Aplikasi Lokal : $NovaUrl"
Write-Host "  - Desktop Companion     : http://127.0.0.1:47821"
Write-Host "  - Ollama AI Lokal       : http://127.0.0.1:11434"
Write-Host "  - Auto-Start Windows    : $vbsPath"
Write-Host "  - Shortcut Desktop      : $desktopLnk"
