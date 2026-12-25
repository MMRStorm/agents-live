@echo off
title Agents en direct
node "%~dp0scripts\server.mjs"
if errorlevel 1 pause
