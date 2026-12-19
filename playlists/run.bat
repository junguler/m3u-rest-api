@echo off
if "%1"=="" (
  echo No file provided. Drag a JavaScript file onto this batch file.
  pause
  exit /b 1
)

if not exist "%1" (
  echo File not found: %1
  pause
  exit /b 1
)

echo Running: %1
node "%1"
exit /b %ERRORLEVEL%
