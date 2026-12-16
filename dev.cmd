@echo off
rem NekoTribe Nuxt Windows 本地开发一键启动脚本。
rem 使用 setlocal 隔离环境变量变更，调用 scripts\startup.mjs dev 启动开发服务并透传退出码。
setlocal
rem 基于脚本自身目录（%~dp0）启动统一引导脚本，避免受当前工作目录影响。
node "%~dp0scripts\startup.mjs" dev
rem 暂存启动脚本退出码，非 0 时输出失败提示并在 pause 后原样返回给调用方。
set "NEKO_EXIT=%ERRORLEVEL%"
if not "%NEKO_EXIT%"=="0" echo Startup failed. See the error above.
pause
exit /b %NEKO_EXIT%
