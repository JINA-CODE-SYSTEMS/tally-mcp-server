@echo off
rem Installs the Claudally Store build for screenshots and leaves it installed.
rem Keep this file next to claudally-store-test.zip and double-click it.
setlocal
set "DEST=%USERPROFILE%\ClaudallyStoreBuild"
if not exist "%~dp0claudally-store-test.zip" (echo claudally-store-test.zip must be in the same folder as this file. & pause & exit /b 1)
echo Unpacking to %DEST% (5 to 10 minutes; do not click inside this window)...
if exist "%DEST%" rmdir /s /q "%DEST%"
mkdir "%DEST%"
tar -xf "%~dp0claudally-store-test.zip" -C "%DEST%"
if errorlevel 1 (echo Unpacking failed. & pause & exit /b 1)
powershell -NoProfile -ExecutionPolicy Bypass -File "%DEST%\_test\screenshots-build.ps1"
echo.
pause
