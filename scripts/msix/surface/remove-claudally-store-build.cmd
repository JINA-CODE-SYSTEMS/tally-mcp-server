@echo off
rem Removes the Claudally Store build installed for screenshots and puts the installer version back.
setlocal
set "DEST=%USERPROFILE%\ClaudallyStoreBuild"
if not exist "%DEST%\_test\screenshots-build.ps1" (echo %DEST% was not found. Nothing to remove. & pause & exit /b 1)
powershell -NoProfile -ExecutionPolicy Bypass -File "%DEST%\_test\screenshots-build.ps1" -Remove
echo.
pause
