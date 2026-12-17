@echo off
chcp 65001 >nul
cd /d "%~dp0.."
node cli.js login --platform bili
echo.
pause
