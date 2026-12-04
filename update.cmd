@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "REPO=https://github.com/Nurzhan1006/StreamTV-DNS-app.git"
set "GIT=git"
where git >nul 2>&1 || set "GIT=%ProgramFiles%\Git\cmd\git.exe"
if not exist "%GIT%" if "%GIT%" neq "git" (
  echo Устанавливаю Git...
  winget install -e --id Git.Git --accept-source-agreements --accept-package-agreements
)

echo Останавливаю DNS StreamTV...
taskkill /IM StreamTV_DNS.exe /F >nul 2>&1
timeout /t 2 >nul

echo Скачиваю обновление с GitHub...
if not exist ".git" (
  "%GIT%" init -q
  "%GIT%" remote add origin "%REPO%"
)
"%GIT%" fetch --depth 1 origin main
if errorlevel 1 goto fail
"%GIT%" reset -q --hard FETCH_HEAD
if errorlevel 1 goto fail

echo Запускаю программу...
start "" "%~dp0StreamTV_DNS.exe"
echo Готово, программа обновлена.
timeout /t 3 >nul
exit /b 0

:fail
echo.
echo Не удалось обновить. Проверьте интернет и попробуйте ещё раз.
start "" "%~dp0StreamTV_DNS.exe"
pause
exit /b 1
