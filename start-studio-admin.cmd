@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; Start-Process -FilePath '%~dp0release\Kord-win32-x64\Kord.exe' -Verb RunAs"
