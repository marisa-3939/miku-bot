@echo off
setlocal
cd /d "%~dp0"
if exist "%~dp0.miku-local.cmd" call "%~dp0.miku-local.cmd"
if not "%~1"=="" if /i not "%~1"=="--check" exit /b 2
if not "%~2"=="" exit /b 2
if not defined MIKU_NODE set "MIKU_NODE=%EVOLVE_NODE%"
if not defined MIKU_NODE set "MIKU_NODE=node"
if not defined MIKU_CONFIG_FILE set "MIKU_CONFIG_FILE=%EVOLVE_CONFIG_FILE%"
if not defined MIKU_CONFIG_FILE set "MIKU_CONFIG_FILE=%~dp0runtime\config\controller.json"
if not defined MIKU_ENTRY set "MIKU_ENTRY=%EVOLVE_NATIVE_ENTRY%"
if not defined MIKU_ENTRY set "MIKU_ENTRY=%~dp0runtime\app\main.mjs"
"%MIKU_NODE%" -e "if(Number(process.versions.node.split('.')[0])<24)process.exit(1)"
if errorlevel 1 (
  echo Node 24 or newer is required. Set MIKU_NODE to its executable.
  exit /b 1
)
if not exist "%MIKU_CONFIG_FILE%" (
  echo Configuration is missing. Set MIKU_CONFIG_FILE.
  exit /b 1
)
if not exist "%MIKU_ENTRY%" (
  echo Built application is missing. Install it or set MIKU_ENTRY.
  exit /b 1
)
if /i "%~1"=="--check" (
  echo Native startup files passed. No application or model request was started.
  exit /b 0
)
"%MIKU_NODE%" "%MIKU_ENTRY%"
exit /b %errorlevel%
