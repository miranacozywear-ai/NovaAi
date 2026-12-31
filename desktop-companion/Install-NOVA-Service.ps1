# NOVA AI — One-Time Windows Background Auto-Start Service & Desktop App Installer
# Adapted from OpenUltron `ultron/launcher.py` & `Start Ultron.cmd` (Apache License 2.0).
# Installs:
#   1. Silent Windows Startup auto-launch (no terminal window on boot!) for Ollama + NOVA Desktop Companion
#   2. Desktop & Start Menu "NOVA AI" standalone app shortcut (Chrome --app mode, <65MB Companion RAM vs 500MB Electron)

param(
  [switch]$Uninstall,
  [string]$NovaUrl = 'https://novaai-web-omega.vercel.app'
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

if ($Uninstall) {
  foreach ($p in @($vbsPath, $desktopLnk, $startMenuLnk)) {
    if (Test-Path $p) { Remove-Item -Force $p; Write-Host "[OK] Dihapus: $p" }
  }
  Write-Host "[OK] Auto-start NOVA AI & shortcut telah dihapus."
  exit 0
}

$nodeExe = (Get-Command node -ErrorAction Stop).Source
$serverJs = Join-Path $companionDir 'server.js'

# 1. Silent VBS auto-start runner (starts Ollama if installed + NOVA Desktop Companion hidden at Windows login)
$vbs = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$companionDir"
On Error Resume Next
WshShell.Run "cmd /c where ollama >nul 2>&1 && start """" /B ollama serve", 0, False
WshShell.Run """$nodeExe"" ""$serverJs""", 0, False
"@
Set-Content -Path $vbsPath -Value $vbs -Encoding ASCII
Write-Host "[OK] Background Service Auto-Start terpasang (tanpa terminal saat boot): $vbsPath"

# 2. Desktop & Start Menu shortcuts (Chrome App Window Mode -> zero terminal, ringan untuk i5-6300U)
$shell = New-Object -ComObject WScript.Shell
foreach ($lnkPath in @($desktopLnk, $startMenuLnk)) {
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $appCmdPath
  $sc.WorkingDirectory = $companionDir
  $sc.WindowStyle = 7
  $sc.Description = 'NOVA AI — Personal Autonomous Agent (Auto-Connect Desktop App)'
  $sc.Save()
  Write-Host "[OK] Shortcut dibuat: $lnkPath"
}

Write-Host ""
Write-Host "Instalasi selesai! Mulai sekarang:"
Write-Host "  - NOVA Desktop Companion otomatis menyala di latar belakang saat Windows boot (tanpa terminal)."
Write-Host "  - Buka ikon 'NOVA AI' di Desktop untuk masuk langsung sebagai aplikasi mandiri."
Write-Host "  - Cukup pairing token 1x di tab 'Perangkat & PC', selanjutnya NOVA selalu terhubung otomatis."
