@echo off
rem 源码工作树根目录 Windows 快捷启动脚本。
rem 透传全部命令行参数调用 scripts\start-native.mjs，自动识别当前原生后端工作树并启动服务。
setlocal
rem 基于脚本所在根目录定位 start-native.mjs，不受调用时当前工作目录影响。
node "%~dp0scripts\start-native.mjs" %*
rem 捕获启动器退出码；当异常退出且无命令行参数（如资源管理器双击打开）时暂停以便查看报错信息。
set "NEKO_EXIT=%ERRORLEVEL%"
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
