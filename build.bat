@echo off
rem Valu Dash for Windows - build and sign. Connect SimplySign Desktop first.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-win.ps1" -Sign
if errorlevel 1 pause
