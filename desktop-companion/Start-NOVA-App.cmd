@echo off
setlocal
rem NOVA AI — Zero-Terminal Desktop App Launcher
rem Adapted from OpenUltron `Start Ultron.cmd` (Apache License 2.0)
rem Ensures local Ollama + NOVA Desktop Companion run silently in background,
rem then opens NOVA AI as a lightweight standalone Desktop App window.

cd /d "%~dp0"
set "NOVA_URL=https://novaai-web-omega.vercel.app"
if not "%~1"=="" set "NOVA_URL=%~1"

rem 1. Ensure Ollama background daemon is running (if installed)
where ollama >nul 2>&1
if %errorlevel%==0 (
  curl -s --max-time 1 http://127.0.0.1:11434/api/tags >nul 2>&1
  if errorlevel 1 (
    start "" /B ollama serve >nul 2>&1
  )
)

rem 2. Ensure NOVA Desktop Companion is running silently on 127.0.0.1:47821
curl -s --max-time 1 http://127.0.0.1:47821/health >nul 2>&1
if errorlevel 1 (
  wscript.exe //B //Nologo "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\NOVA-Desktop-Companion.vbs" 2>nul
  if errorlevel 1 (
    start "" /B node "%~dp0server.js" >nul 2>&1
  )
  timeout /t 2 /nobreak >nul
)

rem 3. Launch lightweight standalone Desktop App window (Chrome/Edge --app mode)
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" (
  start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --app=%NOVA_URL%
  exit /b 0
)
if exist "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" (
  start "" "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app=%NOVA_URL%
  exit /b 0
)
start "" "%NOVA_URL%"
exit /b 0
