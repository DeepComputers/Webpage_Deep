@echo off
setlocal EnableDelayedExpansion
title Deep Computers - Local Laptop Server (Cloudflare Worker + D1)
color 0B

cd /d "%~dp0"

echo ============================================================================
echo   DEEP COMPUTERS ^& TELECOM - LOCAL LAPTOP DEV SERVER
echo ============================================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo Install Node.js 22+ from https://nodejs.org/ and try again.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [1/3] Installing npm dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
) else (
    echo [1/3] Dependencies ready.
)

if not exist ".dev.vars" (
    echo [2/3] Creating default .dev.vars for local admin access...
    (
        echo ADMIN_MASTER_KEY=local-dev-key
    ) > .dev.vars
) else (
    echo [2/3] Local .dev.vars found.
)

echo [3/3] Applying local D1 database migrations...
call npm run db:migrate:local
if errorlevel 1 (
    echo [WARNING] Could not apply local D1 migrations automatically. Continuing...
)

echo.
echo ============================================================================
echo   Local URL   : http://localhost:8787/
echo   Catalog     : http://localhost:8787/catalog
echo   On-Order    : http://localhost:8787/onorder
echo   Services    : http://localhost:8787/services
echo   Admin Panel : http://localhost:8787/admin
echo   Press Ctrl+C to stop the local server.
echo ============================================================================
echo.

call npm run dev
if errorlevel 1 (
    echo.
    echo [ERROR] Local server exited with code %errorlevel%.
    pause
)

endlocal
