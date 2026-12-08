@echo off
setlocal
title Evolve Miku Bot
call "%~dp0start-controller.cmd" %*
exit /b %errorlevel%
