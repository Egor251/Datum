@echo off
setlocal
set "ROOT=%~dp0.."
set "ELECTRON=%ROOT%\node_modules\electron\dist\electron.exe"
set "MAIN=%ROOT%\apps\shell\dist\main\main.js"
if not exist "%ELECTRON%" (
  echo Electron not found. Run: npm install ^&^& node node_modules\electron\install.js
  exit /b 1
)
if not exist "%MAIN%" (
  echo Build not found. Run: npm run build
  exit /b 1
)
start "" "%ELECTRON%" "%MAIN%" %*
