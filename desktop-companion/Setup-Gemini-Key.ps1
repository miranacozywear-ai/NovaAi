# NOVA AI — Secure Local GEMINI_API_KEY Installer (Never prints or commits key to Git)
# Writes GEMINI_API_KEY exclusively into gitignored `web/.env.local` and restarts NOVA Local Server.

$ErrorActionPreference = 'Stop'
$companionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoDir = Split-Path -Parent $companionDir
$envFile = Join-Path $repoDir 'web\.env.local'

Write-Host '=================================================='
Write-Host ' NOVA AI — Atur GEMINI_API_KEY Lokal (Aman)'
Write-Host '=================================================='
Write-Host 'Key hanya disimpan di web/.env.local (di-gitignore) dan tidak pernah tampil di layar.'
$sec = Read-Host -Prompt 'Tempel GEMINI_API_KEY Anda lalu tekan Enter' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

if (-not $plain -or $plain.Length -lt 20) {
  Write-Error 'GEMINI_API_KEY tampak tidak valid (terlalu pendek). Tidak ada perubahan.'
  exit 1
}

$lines = if (Test-Path $envFile) { @(Get-Content $envFile) } else { @() }
$updated = $false
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i] -match '^GEMINI_API_KEY=') {
    $lines[$i] = "GEMINI_API_KEY=`"$plain`""
    $updated = $true
  }
}
if (-not $updated) {
  $lines += "GEMINI_API_KEY=`"$plain`""
}
Set-Content -Path $envFile -Value $lines -Encoding UTF8
Write-Host '[OK] GEMINI_API_KEY berhasil disimpan secara lokal di web/.env.local.'

# Restart local services so new key takes effect immediately
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $companionDir 'Start-NOVA-Local.ps1') -Restart -NoBrowser
Write-Host '[OK] NOVA Local Server di-restart. Gemini Cloud API siap digunakan di http://127.0.0.1:3000!'
