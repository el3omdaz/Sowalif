@echo off
title Nawa AI
cd /d "%~dp0"
node -v
node server/local-agent/start.mjs
echo Exit code: %errorlevel%
pause