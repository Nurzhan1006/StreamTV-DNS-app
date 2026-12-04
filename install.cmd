@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Создаю ярлыки DNS StreamTV (рабочий стол + автозагрузка)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=New-Object -ComObject WScript.Shell; foreach($p in @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Startup'))){ $l=$s.CreateShortcut((Join-Path $p 'DNS StreamTV.lnk')); $l.TargetPath='%~dp0StreamTV_DNS.exe'; $l.WorkingDirectory='%~dp0'; $l.Save() }"
echo Запускаю программу...
start "" "%~dp0StreamTV_DNS.exe"
echo.
echo Готово. Если Windows спросит про брандмауэр - нажмите "Разрешить доступ".
timeout /t 5 >nul
