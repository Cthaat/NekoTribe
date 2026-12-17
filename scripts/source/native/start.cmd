@echo off
rem 原生后端源码工作树 Windows 启动入口
rem 直接调用本仓库内的 scripts\start-native.mjs 并透传全部参数，无参双击出错时暂停保留日志
setlocal
node "%~dp0scripts\start-native.mjs" %*
set "NEKO_EXIT=%ERRORLEVEL%"
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
