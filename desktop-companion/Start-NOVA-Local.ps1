# NOVA AI — Unified Local-First Launcher (All-in-One)
# Starts and verifies:
#   1. Ollama Local AI daemon          (http://127.0.0.1:11434)
#   2. NOVA Desktop Companion          (http://127.0.0.1:47821)
#   3. NOVA Local Web + Backend API    (http://127.0.0.1:3000)
# Then opens NOVA AI as a lightweight standalone Desktop App window (unless -NoBrowser is passed).

param(
  [switch]$NoBrowser,
  [switch]$Status,
  [switch]$Stop,
  [switch]$Restart,
  [string]$NovaUrl = 'http://127.0.0.1:3000'
)

$ErrorActionPreference = 'SilentlyContinue'
$companionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoDir = Split-Path -Parent $companionDir
$webDir = Join-Path $repoDir 'web'
$stateDir = Join-Path $env:USERPROFILE '.nova-companion'
if (-not (Test-Path $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }

$companionLog = Join-Path $stateDir 'companion.log'
$webLog = Join-Path $stateDir 'web-local.log'
$companionPidFile = Join-Path $stateDir 'companion.pid'
$webPidFile = Join-Path $stateDir 'web-local.pid'

function Test-HttpOk([string]$Url) {
  try {
    $u = [Uri]$Url
    $tcp = New-Object System.Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect($u.Host, $u.Port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(350, $false)) {
      $tcp.Close()
      return $false
    }
    $tcp.EndConnect($iar)
    $tcp.Close()
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300)
  } catch {
    return $false
  }
}

function Stop-PidFile([string]$PidPath) {
  if (Test-Path $PidPath) {
    $pidVal = (Get-Content $PidPath -Raw).Trim()
    if ($pidVal -match '^\d+$') {
      Stop-Process -Id ([int]$pidVal) -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -Force $PidPath -ErrorAction SilentlyContinue
  }
}

function Stop-NovaServices {
  Stop-PidFile $webPidFile
  Stop-PidFile $companionPidFile
  # Also clean up any orphaned node listeners specifically running our scripts
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object {
    $cmd = [string]$_.CommandLine
    if ($cmd -like '*NovaAi*desktop-companion*server.js*' -or $cmd -like '*NovaAi*web*local-server.js*') {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
}

if ($Stop) {
  Stop-NovaServices
  Write-Host '[OK] NOVA Desktop Companion & Local Web Server dihentikan.'
  exit 0
}

if ($Restart) {
  Stop-NovaServices
  Start-Sleep -Milliseconds 700
}

if ($Status) {
  $ollamaUp = Test-HttpOk 'http://127.0.0.1:11434/api/tags'
  $compUp = Test-HttpOk 'http://127.0.0.1:47821/health'
  $webUp = Test-HttpOk 'http://127.0.0.1:3000/api/local-status'
  Write-Host ("Ollama (127.0.0.1:11434)          : " + ($(if ($ollamaUp) { 'AKTIF' } else { 'MATI' })))
  Write-Host ("Desktop Companion (127.0.0.1:47821): " + ($(if ($compUp) { 'AKTIF' } else { 'MATI' })))
  Write-Host ("NOVA Local Web+API (127.0.0.1:3000): " + ($(if ($webUp) { 'AKTIF' } else { 'MATI' })))
  exit 0
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error 'Node.js tidak ditemukan di PATH.'
  exit 1
}
$nodeExe = $nodeCmd.Source

# 1. Start Ollama daemon silently if installed and not running
$ollamaCmd = Get-Command ollama -ErrorAction SilentlyContinue
if ($ollamaCmd -and -not (Test-HttpOk 'http://127.0.0.1:11434/api/tags')) {
  Start-Process -FilePath $ollamaCmd.Source -ArgumentList 'serve' -WindowStyle Hidden
}

# 2. Start NOVA Desktop Companion silently on 127.0.0.1:47821
if (-not (Test-HttpOk 'http://127.0.0.1:47821/health')) {
  $compJs = Join-Path $companionDir 'server.js'
  $pComp = Start-Process -FilePath $nodeExe -ArgumentList "`"$compJs`"" -WorkingDirectory $companionDir -WindowStyle Hidden -RedirectStandardOutput $companionLog -RedirectStandardError (Join-Path $stateDir 'companion.err.log') -PassThru
  if ($pComp -and $pComp.Id) {
    Set-Content -Path $companionPidFile -Value $pComp.Id -Encoding ASCII
  }
}

# 3. Start NOVA Local Full-Stack Web + API Server silently on 127.0.0.1:3000
if (-not (Test-HttpOk 'http://127.0.0.1:3000/api/local-status')) {
  $webJs = Join-Path $webDir 'local-server.js'
  $pWeb = Start-Process -FilePath $nodeExe -ArgumentList "`"$webJs`"" -WorkingDirectory $webDir -WindowStyle Hidden -RedirectStandardOutput $webLog -RedirectStandardError (Join-Path $stateDir 'web-local.err.log') -PassThru
  if ($pWeb -and $pWeb.Id) {
    Set-Content -Path $webPidFile -Value $pWeb.Id -Encoding ASCII
  }
}

# Wait up to 8s for both local services to become ready
for ($i = 0; $i -lt 16; $i++) {
  $cOk = Test-HttpOk 'http://127.0.0.1:47821/health'
  $wOk = Test-HttpOk 'http://127.0.0.1:3000/api/local-status'
  if ($cOk -and $wOk) { break }
  Start-Sleep -Milliseconds 500
}

if (-not $NoBrowser) {
  $chromePaths = @(
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
  )
  $browser = $chromePaths | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--app=$NovaUrl"
  } else {
    Start-Process $NovaUrl
  }
}
