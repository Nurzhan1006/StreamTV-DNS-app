@echo off
chcp 65001 >nul
echo ============================================
echo   Установка DNS StreamTV в C:\StreamTV-DNS
echo ============================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $z=Join-Path $env:TEMP 'stv.zip'; $d=Join-Path $env:TEMP 'stv'; if(Test-Path $d){Remove-Item $d -Recurse -Force}; Write-Host 'Скачиваю программу с GitHub...'; Invoke-WebRequest 'https://github.com/Nurzhan1006/StreamTV-DNS-app/archive/refs/heads/main.zip' -OutFile $z -UseBasicParsing; Write-Host 'Распаковываю...'; Expand-Archive $z $d -Force; New-Item 'C:\StreamTV-DNS' -ItemType Directory -Force | Out-Null; Copy-Item (Join-Path $d 'StreamTV-DNS-app-main\*') 'C:\StreamTV-DNS' -Recurse -Force; Remove-Item $z,$d -Recurse -Force"
if errorlevel 1 (
  echo.
  echo Не удалось скачать программу. Проверьте интернет.
  echo Запасной вариант: откройте https://github.com/Nurzhan1006/StreamTV-DNS-app
  echo нажмите Code - Download ZIP, распакуйте в C:\StreamTV-DNS и запустите install.cmd
  pause
  exit /b 1
)
call "C:\StreamTV-DNS\install.cmd"
