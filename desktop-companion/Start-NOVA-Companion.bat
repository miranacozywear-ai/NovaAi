@echo off
setlocal enabledelayedexpansion
title NOVA AI — Desktop Companion Launcher
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js tidak ditemukan. Instal Node.js LTS dari https://nodejs.org/
  pause
  exit /b 1
)

echo ==============================================================
echo   NOVA AI — Personal Agent Desktop Companion
echo ==============================================================
node nova-launcher.js start --copy-token

:MENU
echo.
echo Pilih aksi cepat:
echo   [1] Buka NOVA AI Web + Salin Pairing Token lagi
echo   [2] Cek Status ^& Doctor Perangkat
echo   [3] Setup Ollama Otomatis (sesuai RAM ^& CPU laptop)
echo   [4] Buat Shortcut di Desktop Windows
echo   [5] Hentikan NOVA Desktop Companion
echo   [6] Tutup jendela ini (biarkan NOVA tetap aktif di latar belakang)
echo.
set /p CHOICE="Masukkan pilihan (1-6): "

if "%CHOICE%"=="1" (
  node nova-launcher.js token --copy
  start "" "https://novaai-web-omega.vercel.app"
  goto MENU
)
if "%CHOICE%"=="2" (
  node nova-launcher.js doctor
  goto MENU
)
if "%CHOICE%"=="3" (
  node nova-launcher.js setup-ollama
  goto MENU
)
if "%CHOICE%"=="4" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Windows-Shortcut.ps1"
  goto MENU
)
if "%CHOICE%"=="5" (
  node nova-launcher.js stop
  pause
  exit /b 0
)
if "%CHOICE%"=="6" (
  exit /b 0
)
echo Pilihan tidak dikenali.
goto MENU
