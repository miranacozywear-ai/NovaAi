@echo off
setlocal
rem NOVA AI — Unified Zero-Terminal Local-First Desktop App Launcher
rem Starts Ollama + NOVA Desktop Companion (127.0.0.1:47821) + NOVA Local Full-Stack Server (127.0.0.1:3000)
rem and opens NOVA AI as a lightweight standalone Desktop App window.

set "NOVA_URL=http://127.0.0.1:3000"
if not "%~1"=="" set "NOVA_URL=%~1"

powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0Start-NOVA-Local.ps1" -NovaUrl "%NOVA_URL%"
exit /b 0
