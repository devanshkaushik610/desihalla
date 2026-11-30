@echo off
title BrawlForge Arena
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found in PATH. Please install Node.js 18+ from https://nodejs.org/
  pause
  exit /b 1
)

echo Starting BrawlForge Arena at http://localhost:3000 ...
echo Keep this window open while playing. Close it or press Ctrl+C to stop the server.
echo.

start /b "" cmd /c timeout /t 1 /nobreak ^>nul ^& start http://localhost:3000
node server.js
if errorlevel 1 (
  echo.
  echo Server stopped unexpectedly.
  pause
)
