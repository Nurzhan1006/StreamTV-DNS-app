@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "REPO=https://github.com/Nurzhan1006/StreamTV-DNS-app.git"
set "ZIPURL=https://github.com/Nurzhan1006/StreamTV-DNS-app/archive/refs/heads/main.zip"

echo Останавливаю DNS StreamTV...
taskkill /IM StreamTV_DNS.exe /F >nul 2>&1
timeout /t 2 >nul

rem --- Git есть и программа ставилась через него: обновляемся через Git ---
set "GIT="
where git >nul 2>&1 && set "GIT=git"
if not defined GIT if exist "%ProgramFiles%\Git\cmd\git.exe" set "GIT=%ProgramFiles%\Git\cmd\git.exe"
if defined GIT if exist ".git" (
  echo Скачиваю обновление через Git...
  "%GIT%" fetch --depth 1 origin main && "%GIT%" reset -q --hard FETCH_HEAD && goto done
  echo Git не сработал — скачиваю архивом...
)

rem --- Без Git: скачиваем архив с GitHub и копируем файлы программы поверх ---
echo Скачиваю обновление архивом с GitHub...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $z=Join-Path $env:TEMP 'stv_update.zip'; $d=Join-Path $env:TEMP 'stv_update'; if(Test-Path $d){Remove-Item $d -Recurse -Force}; Invoke-WebRequest '%ZIPURL%' -OutFile $z -UseBasicParsing; Expand-Archive $z $d -Force; Copy-Item (Join-Path $d 'StreamTV-DNS-app-main\*') '%~dp0' -Recurse -Force; Remove-Item $z,$d -Recurse -Force"
if errorlevel 1 goto fail

:done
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
