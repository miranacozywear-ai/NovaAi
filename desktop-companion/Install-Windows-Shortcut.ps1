param(
  [switch]$AddStartup
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BatPath = Join-Path $ScriptDir 'Start-NOVA-Companion.bat'
$LauncherJs = Join-Path $ScriptDir 'nova-launcher.js'

if (-not (Test-Path $BatPath)) {
  throw "Start-NOVA-Companion.bat tidak ditemukan di $ScriptDir"
}

$Wsh = New-Object -ComObject WScript.Shell
$DesktopDir = [Environment]::GetFolderPath('Desktop')
$DesktopLnk = Join-Path $DesktopDir 'NOVA AI Companion.lnk'

$sc = $Wsh.CreateShortcut($DesktopLnk)
$sc.TargetPath = $BatPath
$sc.WorkingDirectory = $ScriptDir
$sc.Description = 'Jalankan NOVA AI Desktop Companion (127.0.0.1:47821)'
$sc.IconLocation = 'shell32.dll,21'
$sc.Save()
Write-Host "[OK] Shortcut Desktop dibuat: $DesktopLnk"

if ($AddStartup) {
  $StartupDir = [Environment]::GetFolderPath('Startup')
  $StartupLnk = Join-Path $StartupDir 'NOVA AI Companion (Background).lnk'
  $nodePath = (Get-Command node -ErrorAction Stop).Source
  $st = $Wsh.CreateShortcut($StartupLnk)
  $st.TargetPath = $nodePath
  $st.Arguments = "`"$LauncherJs`" start"
  $st.WorkingDirectory = $ScriptDir
  $st.WindowStyle = 7
  $st.Description = 'Auto-start NOVA AI Desktop Companion di latar belakang'
  $st.Save()
  Write-Host "[OK] Auto-start Windows Startup dibuat: $StartupLnk"
} else {
  Write-Host "[INFO] Untuk auto-start saat login Windows, jalankan:"
  Write-Host "       powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -AddStartup"
}
