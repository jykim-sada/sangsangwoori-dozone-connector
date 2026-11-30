@echo off
cd /d "%~dp0"
rem The whole body is one block so it keeps working even if git pull replaces this file.
rem Inside the block never use ( or ) in echo text: an unescaped ) ends the block and the window closes at once.
(
  if exist ".git" (
    echo Updating the program from GitHub first...
    git pull --ff-only
    call npm install --no-audit --no-fund
    node register-tasks.js
  )
  echo.
  echo A browser window will open. Log in to the groupware there within 3 minutes, including the 2nd authentication.
  node dozone-sync.js --headed --dry-run
  pause
  exit /b
)
