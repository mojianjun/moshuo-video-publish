@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo 即将依次打开抖音 / 视频号 / B站的登录窗口，请分别用对应 App 扫码。
echo 单平台登录：扫码登录-抖音.bat / 扫码登录-视频号.bat / 扫码登录-B站.bat
node cli.js login --platform all
echo.
pause
