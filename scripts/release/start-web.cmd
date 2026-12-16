@echo off
rem Flutter Web 发布包内置的 Windows 本地预览启动入口（打包后重命名为 start.cmd）。
rem 切换到发布目录后调用同级 serve-web.mjs 并透传全部命令行参数，便于双击或命令行启动。
setlocal
rem 将当前工作目录压栈切换至脚本所在目录，确保 serve-web.mjs 能定位到同级 site 目录。
pushd "%~dp0" || exit /b 1
node serve-web.mjs %*
set "NEKO_EXIT=%ERRORLEVEL%"
popd
rem 仅在运行失败且无命令行参数（典型为资源管理器双击启动）时暂停窗口，便于用户查看报错信息。
if not "%NEKO_EXIT%"=="0" if "%~1"=="" pause
exit /b %NEKO_EXIT%
